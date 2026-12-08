// 聊天视觉输入（2026-12）：把当前用户**这一条消息**的 uploadIds 换成模型能看的图片。
//
// 数据链路（消息库里只存 id，不存图片内容）：
//   submitChatMessage 把 uploadIds 放进 TurnJob
//   → 回合开始时按 uploadIds + userId 查 uploads 表（只取本人的）
//   → 图片用 UploadSigner 签短有效期 GET（1 小时，inline），作为 OpenAI 兼容的 `image_url`
//   → 非图片 / 不支持的图片格式不传内容，但写一句说明（**不静默丢**）
//
// 安全 / 边界：
//   - 别人的 id、不存在的 id：直接跳过（不泄露存在性；提交时 assertUploadsOwned 已挡第一道）；
//   - 签名 URL **不进日志**（这里只记张数 / 跳过数）；消息库也只存 uploadIds；
//   - 最多 8 张（与 `LIMITS.maxUploadsPerMessage` 一致）；超出时给模型一句说明，不静默裁掉；
//   - 没配 S3（signer = null）时不崩：只走文字，并告诉模型附件没提供；
//   - PDF / Word / 视频等聊天侧暂不解析：只把文件名告诉模型，不假装读到了内容。
import { LIMITS } from '@fcloud/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { UploadRecord, UploadSigner, UploadStore } from './uploads.js';

/** 一条消息最多给模型看几张图（产品上限，与附件数上限同一个值）。 */
export const CHAT_MAX_IMAGES = LIMITS.maxUploadsPerMessage;

/**
 * 能直接作为 OpenAI `image_url` 的 MIME 白名单。
 * 与上传白名单的差集（avif / bmp）不传内容：这些格式 provider 不一定认，
 * 整轮请求因一张图 400 反而更糟，所以按「暂不支持」写说明。
 */
export const CHAT_IMAGE_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

const isChatImage = (contentType: string): boolean =>
  (CHAT_IMAGE_CONTENT_TYPES as readonly string[]).includes(contentType);

/**
 * 一张图的概念性 token 估算（只用于日志 / 文档说明，**不参与历史裁剪**）。
 * OpenAI 高清图约 1k–1.6k token；8 张最多约 8k，远小于默认 100k 的历史预算。
 */
export const CHAT_IMAGE_TOKEN_ESTIMATE = 1024;

/** 聊天回合需要的附件依赖。signer=null 表示没配对象存储（只走文字）。 */
export interface ChatUploadsDeps {
  /** 只返回属于 userId 的记录（uploads.ts 的 createMysqlUploadStore 已按 user_id 过滤）。 */
  store: Pick<UploadStore, 'list'>;
  signer: UploadSigner | null;
}

export interface ResolveChatAttachmentsInput {
  /** 不传 / null（旧调用）→ 不处理附件。 */
  uploads?: ChatUploadsDeps | null;
  userId: number;
  uploadIds: string[];
  /** 只用来记「解析了几张」的统计，不记 URL / 文件名。 */
  log?: Pick<FastifyBaseLogger, 'info'>;
}

export interface ChatAttachments {
  /** 预签名 GET URL（顺序与 uploadIds 一致）。只在本次回合使用，1 小时有效。 */
  images: string[];
  /** 给模型的说明（非图片 / 格式不支持 / 读取失败 / 没有 S3）；没有就不加。 */
  note: string | null;
  /** 实际提供的图片张数。 */
  imageCount: number;
  /** 没提供内容的附件数（非图片 / 格式不支持 / 签名失败 / 无对象存储）。 */
  skippedCount: number;
}

const EMPTY: ChatAttachments = { images: [], note: null, imageCount: 0, skippedCount: 0 };

const shortName = (name: string): string => {
  const chars = Array.from(name);
  return chars.length > 60 ? `${chars.slice(0, 59).join('')}…` : name;
};

/**
 * 解析当前回合的附件。
 *
 * 失败策略：
 *   - 查表失败（DB）→ 交给调用方：回合本来就读不了历史，没有降级意义；
 *   - 签名失败（单张）→ 跳过错过的图并写说明，不让整轮因一张图失败；
 *   - 没配 S3 / 没有依赖 → 不崩，只走文字 + 说明。
 */
export async function resolveChatAttachments(input: ResolveChatAttachmentsInput): Promise<ChatAttachments> {
  const ids = [...new Set(input.uploadIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) return EMPTY;

  const { uploads } = input;
  const notes: string[] = [];

  // 没配 S3 / 旧路径没注入依赖：不能假装看到了附件。
  if (!uploads || uploads.signer === null) {
    input.log?.info({ userId: input.userId, requested: ids.length, images: 0, skipped: ids.length }, 'Chat attachments unavailable');
    return {
      images: [],
      note: `（这条消息附带了 ${ids.length} 个附件，但图片内容暂时无法读取；请只根据文字回答，**不要**声称看到了图片或文件内容。）`,
      imageCount: 0,
      skippedCount: ids.length,
    };
  }

  const records = await uploads.store.list(input.userId, ids);
  // 按用户原始顺序取回；别人的 / 不存在的 id 不在 records 里 → 静默跳过（不泄露存在性）。
  const byId = new Map(records.map((record) => [record.id, record]));
  const owned = ids.map((id) => byId.get(id)).filter((record): record is UploadRecord => record !== undefined);

  const images: string[] = [];
  const nonImages: string[] = [];
  const unsupportedImages: string[] = [];
  let signFailed = 0;
  let truncated = 0;

  for (const record of owned) {
    if (!isChatImage(record.contentType)) {
      if (record.contentType.startsWith('image/')) unsupportedImages.push(record.name);
      else nonImages.push(record.name);
      continue;
    }
    if (images.length >= CHAT_MAX_IMAGES) {
      // 产品上限 8 个附件，正常走不到这里；留作防御，且明确告诉模型有图没提供。
      truncated += 1;
      continue;
    }
    try {
      // 与消息气泡一样用 inline + 登记的类型；1 小时有效期足够一个回合。
      // 【重要】URL 不能进日志、不能进消息库。
      images.push(await uploads.signer.getUrl(record.objectKey, 'inline', record.name, record.contentType));
    } catch {
      signFailed += 1;
    }
  }

  if (nonImages.length > 0) {
    notes.push(
      `（用户这条消息还附带了文件：${nonImages.slice(0, 8).map(shortName).join('、')}。` +
        '聊天侧目前只能读取图片，这些文件的内容没有提供给你；需要时请让用户描述，或提示他改成任务来做。）',
    );
  }
  if (unsupportedImages.length > 0) {
    notes.push(
      `（这些附件没有提供图片内容：${unsupportedImages.slice(0, 8).map(shortName).join('、')}。` +
        `聊天侧目前只支持 ${CHAT_IMAGE_CONTENT_TYPES.map((type) => type.replace('image/', '')).join(' / ')}。）`,
    );
  }
  if (signFailed > 0) notes.push(`（有 ${signFailed} 张图片读取失败，没有提供给你；请按现有信息回答，不要编造图里的内容。）`);
  if (truncated > 0) notes.push(`（图片超过单条消息上限 ${CHAT_MAX_IMAGES} 张，这次只提供了前 ${images.length} 张。）`);

  const skippedCount = owned.length - images.length + (ids.length - owned.length);
  input.log?.info(
    {
      userId: input.userId,
      requested: ids.length,
      images: images.length,
      skipped: skippedCount,
      // 概念性估算（不参与历史裁剪）：让运维能看出「这轮大概多花多少图 token」
      estimatedImageTokens: images.length * CHAT_IMAGE_TOKEN_ESTIMATE,
    },
    'Resolved chat attachments',
  );

  return {
    images,
    note: notes.length > 0 ? notes.join('\n') : null,
    imageCount: images.length,
    skippedCount,
  };
}
