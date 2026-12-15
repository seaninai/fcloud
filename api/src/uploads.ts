// 上传（CONTRACTS §7 / §8）：浏览器预签名直传对象存储，api 只签名，不搬文件。
//
// 为什么不走「浏览器 → api → S3」：
//   api 的容器限额是 256Mi（k8s/21-api.yaml），50MB × 8 的请求会把 api 打爆；
//   宿主 nginx 也把 `client_max_body_size` 限在 1m（nginx/fcloud.conf 的注释明确写了
//   「文件上传走预签名直传对象存储，不经过 api」）。所以这里只做两件事：
//     1. 校验参数、落一行元数据、签一个 PUT URL；
//     2. 之后按 uploadId 批量签 GET URL，让消息气泡能显示 / 打开附件。
//
// 端点：
//   POST /api/uploads            `{ filename, size, contentType }`
//                                → 201 `{ uploadId, putUrl, expiresIn, name, size, contentType }`
//   GET  /api/uploads?ids=a,b,c  → `{ uploads: [{ uploadId, name, size, contentType, url, downloadUrl }] }`
//                                （只返回当前用户自己的；url / downloadUrl 都是预签名 GET）
//
// 对象 key 规则（CONTRACTS §8）：uploads 桶里 `<uploadId>/<filename>`。
// 元数据同时落 MySQL `uploads` 表，worker / 后续任务按 uploadId 查表即可拿到 object_key，
// 用 `get({ bucket: BUCKETS.uploads, objectKey })` 下载附件（桶私有，必须带签名）。
//
// 安全：
//   - 文件名清洗：去掉路径、控制字符与引号类字符，避免 key / Content-Disposition 头注入；
//   - 类型白名单：只收图片与常见文档（未知扩展名 + 未知 MIME 直接 400）；
//   - 大小上限 `LIMITS.uploadMaxBytes`（50MB），只信任客户端声明值；
//   - 预签名 URL 不带 api 的 Cookie（浏览器直连对象存储），有效期短（PUT 15 分钟 / GET 1 小时）。
//
// 已知限制（写在这里，免得以后当成 bug 查）：
//   - 大小是**客户端声明**的，预签名 PUT 本身不强制 Content-Length（SigV4 默认只签 host/路径）；
//     真实字节数由对象存储自己的配额兜底。要做硬限制得在 nginx / 存储层配请求体上限；
//   - 没有清理孤儿上传（签了 URL 但没 PUT）。定时清理需要另开任务，这一版不做；
//   - 时区偏差（worker 里 issue #24 遇到过 RustFS 403 RequestTimeTooSkewed）：预签名 URL
//     的 X-Amz-Date 用 api 进程时钟生成，浏览器 PUT 时由存储校验。时钟偏差大时会在前端
//     看到 403，重试无效。worker 那边靠 SDK 自动校正时钟；api 这里没有等价的自愈路径，
//     部署时保证容器与存储时钟同步（chrony / NTP）即可。
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BUCKETS, LIMITS } from '@fcloud/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { ulid } from 'ulid';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';

/** PUT 签名有效期（秒）：和 CONTRACTS 的 `expiresIn` 一起返回给前端。 */
export const UPLOAD_PUT_EXPIRES_SECONDS = 15 * 60;
/** GET 签名有效期（秒）：消息气泡里的缩略图 / 原图用。 */
export const UPLOAD_GET_EXPIRES_SECONDS = 60 * 60;
/** 一次查询最多要多少个 uploadId（一条消息最多 8 个，这里留足合并历史消息的余量）。 */
export const UPLOAD_LOOKUP_MAX = 50;

/**
 * 允许上传的 MIME 白名单（「图片 + 常见文件」）。
 *
 * 不收 text/html / image/svg+xml：它们能在对象存储域名下执行脚本，虽然桶是私有的、
 * 也只通过预签名地址访问，但没必要把 XSS 面扩大。要放开先想清楚 Content-Disposition。
 */
export const UPLOAD_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/zip',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/wav',
] as const;

/** 扩展名 → MIME（浏览器给的 File.type 常常是空串 / octet-stream，需要按文件名补齐）。 */
const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

const isAllowedType = (type: string): boolean =>
  (UPLOAD_CONTENT_TYPES as readonly string[]).includes(type);

/**
 * 归一化文件名：只保留最后一段（防 `../`）、去掉控制字符与会破坏 key / 响应头的字符。
 * 返回 null 表示没有可用文件名。保留中文等 Unicode 字符（浏览器、S3 都支持）。
 */
export function normalizeFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    // 控制字符 + 引号/尖括号/竖线/问号/星号/冒号（Windows 非法文件名 + 头注入字符）
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    // bidi / 零宽控制符：避免文件名显示顺序被伪造
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  // 留出 `<uploadId>/` 前缀，key 总长也远小于 S3 的 1024 上限。
  // 按 code point 截断，不能用 slice：会在代理对中间切开 emoji，MySQL/SDK 编码报错。
  const chars = Array.from(cleaned);
  return chars.length > 200 ? chars.slice(0, 200).join('') : cleaned;
}

/** 按文件名后缀推断 MIME；未知返回 null。 */
export function contentTypeFromName(name: string): string | null {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return EXTENSION_TYPES[ext] ?? null;
}

/**
 * 归一化 Content-Type：
 *   1. 客户端给的且在白名单 → 用它；
 *   2. 否则按扩展名推断（浏览器对 .md / .docx 经常给空串）；
 *   3. 都不行 → null（拒收）。
 * 去掉 `; charset=` 之类的参数，签名 / 对象元数据只认标准 MIME。
 */
export function normalizeContentType(name: string, declared: unknown): string | null {
  const given = typeof declared === 'string' ? declared.split(';')[0]!.trim().toLowerCase() : '';
  if (given && isAllowedType(given)) return given;
  return contentTypeFromName(name);
}

/** 对象 key：`<uploadId>/<filename>`（CONTRACTS §8）。 */
export const uploadObjectKey = (uploadId: string, name: string): string => `${uploadId}/${name}`;

/** 预签名上传目标。抽成接口是为了路由单测可以注入假的、不连对象存储。 */
export interface UploadSigner {
  /** size 会签进 Content-Length，对象存储按真实字节数校验（不能只信客户端声明）。 */
  putUrl(objectKey: string, contentType: string, size: number): Promise<string>;
  getUrl(objectKey: string, disposition: 'inline' | 'attachment', name: string, contentType: string): Promise<string>;
}

export interface UploadS3Config {
  /** api 进程访问对象存储的地址（下载 / 校验用；当前签名只需要公网地址，保留以便后续). */
  endpoint: string;
  /** 浏览器访问对象存储的地址（预签名 URL 的 host）。 */
  publicEndpoint: string;
  accessKey: string;
  secretKey: string;
  region: string;
}

/** Content-Disposition：ASCII 兜底 + RFC 5987 的 UTF-8 文件名（中文名不乱码）。 */
export function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * 用**公网地址**建 client：预签名 URL 里的 host 就是浏览器要连的 host。
 * 签名本身是纯计算，不发网络请求，所以 api 不需要能连对象存储也能签出 URL。
 */
export function createUploadSigner(config: UploadS3Config): UploadSigner {
  const client = new S3Client({
    endpoint: config.publicEndpoint,
    region: config.region,
    forcePathStyle: true, // CONTRACTS §8：RustFS / MinIO 都要求
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
    maxAttempts: 1,
    // 浏览器 PUT 的 body 不在签名时可见，SDK 默认会给「空 body」算一个 CRC32 放进 URL
    // （x-amz-checksum-crc32=AAAAAA==）。S3 实现严格时会按真实字节校验 → 浏览器上传必失败。
    // 只在服务端明确要求时才加校验和。
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return {
    putUrl: (objectKey, contentType, size) => getSignedUrl(
      client,
      // ContentLength 会进入 X-Amz-SignedHeaders，S3/RustFS 会按真实字节数校验；
      // 只校验请求体里声明的 size 挡不住「声明 1B、实际传 50GB」。
      new PutObjectCommand({ Bucket: BUCKETS.uploads, Key: objectKey, ContentType: contentType, ContentLength: size }),
      { expiresIn: UPLOAD_PUT_EXPIRES_SECONDS },
    ),
    getUrl: (objectKey, disposition, name, contentType) => getSignedUrl(
      client,
      new GetObjectCommand({
        Bucket: BUCKETS.uploads,
        Key: objectKey,
        ResponseContentDisposition: contentDisposition(disposition, name),
        // 强制覆盖响应类型：浏览器 PUT 可以带任意 Content-Type，不能让它用 text/html / svg
        // 在 files 域名下渲染。图片内联时用登记的白名单类型，其余一律 octet-stream。
        ResponseContentType: disposition === 'inline' ? contentType : 'application/octet-stream',
      }),
      { expiresIn: UPLOAD_GET_EXPIRES_SECONDS },
    ),
  };
}

/**
 * 3.7.0：api 进程读附件字节（聊天里把文档转成文字）。走**集群内地址**（S3_ENDPOINT），
 * 不经过公网。先 HEAD 拿真实大小，超过 maxBytes 就不下载（声明的 size 不可信）。
 */
export function createUploadReader(config: UploadS3Config): { read(objectKey: string, maxBytes: number): Promise<Uint8Array | null> } {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
    maxAttempts: 2,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  return {
    async read(objectKey, maxBytes) {
      const head = await client.send(new HeadObjectCommand({ Bucket: BUCKETS.uploads, Key: objectKey }));
      if ((head.ContentLength ?? 0) > maxBytes) return null;
      const res = await client.send(new GetObjectCommand({ Bucket: BUCKETS.uploads, Key: objectKey }));
      if (!res.Body) return null;
      const bytes = await res.Body.transformToByteArray();
      return bytes.byteLength > maxBytes ? null : bytes;
    },
  };
}

/** 一条上传记录（uploads 表的一行）。 */
export interface UploadRecord {
  id: string;
  userId: number;
  name: string;
  size: number;
  contentType: string;
  objectKey: string;
}

/** 元数据存取。路由只看这个接口，单测不需要真 MySQL。 */
export interface UploadStore {
  create(record: UploadRecord): Promise<void>;
  /** 只返回属于 userId 的记录；别人 / 不存在的 id 一律不返回（不泄露存在性）。 */
  list(userId: number, ids: string[]): Promise<UploadRecord[]>;
}

interface UploadRow extends RowDataPacket {
  id: string;
  name: string;
  size: number | string;
  content_type: string;
  object_key: string;
}

/**
 * 发消息时校验 uploadIds 确实属于当前用户。
 * 只在查询 metadata 时按 user_id 过滤不够：消息会先落库，worker 以后按 uploadId 下载，
 * 别人 id 一旦能写进消息就会变成跨用户读取。这里在同一个事务里挡住。
 */
export async function assertUploadsOwned(
  mysql: Pick<Pool, 'execute'>,
  userId: number,
  ids: string[],
): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const placeholders = unique.map(() => '?').join(', ');
  const [rows] = await mysql.execute<RowDataPacket[]>(`
    SELECT id, size FROM uploads WHERE user_id = ? AND id IN (${placeholders})
  `, [userId, ...unique]);
  if (rows.length !== unique.length) {
    throw new HttpError(400, 'BAD_REQUEST', '附件不存在或不属于当前用户');
  }
  // 3.14.2：一条消息的附件加起来不超过 uploadsTotalMaxBytes（web 端也先拦一次，这里是兜底）。
  const total = rows.reduce((sum, row) => sum + Number(row.size ?? 0), 0);
  if (total > LIMITS.uploadsTotalMaxBytes) {
    throw new HttpError(400, 'UPLOADS_TOO_LARGE', `附件加起来太大，一次最多 ${LIMITS.uploadsTotalMaxBytes / 1024 / 1024}MB`);
  }
}

export function createMysqlUploadStore(mysql: Pool): UploadStore {
  return {
    async create(record) {
      await mysql.execute(`
        INSERT INTO uploads (id, user_id, name, size, content_type, object_key)
        VALUES (?, ?, ?, ?, ?, ?)
      `, [record.id, record.userId, record.name, record.size, record.contentType, record.objectKey]);
    },
    async list(userId, ids) {
      if (!ids.length) return [];
      const placeholders = ids.map(() => '?').join(', ');
      const [rows] = await mysql.execute<UploadRow[]>(`
        SELECT id, name, size, content_type, object_key
        FROM uploads
        WHERE user_id = ? AND id IN (${placeholders})
      `, [userId, ...ids]);
      return rows.map((row) => ({
        id: row.id,
        userId,
        name: row.name,
        size: Number(row.size),
        contentType: row.content_type,
        objectKey: row.object_key,
      }));
    },
  };
}

interface UploadInput {
  name: string;
  size: number;
  contentType: string;
}

function readBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'BAD_REQUEST', '请输入有效的上传参数');
  }
  return value as Record<string, unknown>;
}

/** 校验 `{ filename, size, contentType }`（导出给单测直接断言）。 */
export function readUploadInput(body: unknown): UploadInput {
  const { filename, size, contentType } = readBody(body);
  const name = normalizeFilename(filename);
  if (!name) throw new HttpError(400, 'BAD_REQUEST', '文件名无效');
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) {
    throw new HttpError(400, 'BAD_REQUEST', '文件大小无效');
  }
  if (size > LIMITS.uploadMaxBytes) {
    throw new HttpError(400, 'FILE_TOO_LARGE', `文件太大，单个文件最多 ${LIMITS.uploadMaxBytes / 1024 / 1024}MB`);
  }
  const type = normalizeContentType(name, contentType);
  if (!type) throw new HttpError(400, 'UNSUPPORTED_FILE_TYPE', '不支持的文件类型');
  return { name, size, contentType: type };
}

/** `?ids=a,b,c` → 去重后的 id 数组；格式 / 数量不对直接 400。 */
export function readUploadIds(query: unknown): string[] {
  const raw = query && typeof query === 'object' ? (query as Record<string, unknown>).ids : undefined;
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  const ids = [...new Set(raw.split(',').map((id) => id.trim()).filter(Boolean))];
  if (ids.length > UPLOAD_LOOKUP_MAX) throw new HttpError(400, 'BAD_REQUEST', '一次最多查 50 个附件');
  if (!ids.every((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id))) {
    throw new HttpError(400, 'BAD_REQUEST', '附件 ID 无效');
  }
  return ids;
}

export interface UploadRoutesOptions {
  mysql: Pool;
  redis: Redis;
  store: UploadStore;
  /** null = 没配 S3（上传端点返回 503，不伪造成功）。 */
  signer: UploadSigner | null;
  /** 测试注入鉴权（默认走 createAuthHooks 的 requireUser）。 */
  authorize?: (request: FastifyRequest) => Promise<void>;
}

/** 路由挂载。所有端点都要求登录；查询只返回自己的附件。 */
export function registerUploadRoutes(app: FastifyInstance, options: UploadRoutesOptions): void {
  const { mysql, redis, store, signer } = options;
  const { requireUser } = createAuthHooks({ mysql, redis });
  const auth = { preHandler: options.authorize ?? requireUser };

  const requireSigner = (): UploadSigner => {
    if (!signer) throw new HttpError(503, 'UPLOADS_DISABLED', '上传功能暂不可用');
    return signer;
  };

  app.post('/api/uploads', auth, async (request, reply) => {
    const user = authenticatedUser(request);
    const signerReady = requireSigner();
    const input = readUploadInput(request.body);
    const uploadId = ulid().toLowerCase();
    const objectKey = uploadObjectKey(uploadId, input.name);
    // 先落元数据再签 URL：URL 签出来就要能用，不能让前端拿到一个查不到的 id。
    await store.create({
      id: uploadId, userId: user.id, name: input.name, size: input.size,
      contentType: input.contentType, objectKey,
    });
    const putUrl = await signerReady.putUrl(objectKey, input.contentType, input.size);
    return reply.code(201).send({
      uploadId,
      putUrl,
      expiresIn: UPLOAD_PUT_EXPIRES_SECONDS,
      name: input.name,
      size: input.size,
      contentType: input.contentType,
    });
  });

  app.get('/api/uploads', auth, async (request) => {
    const user = authenticatedUser(request);
    const signerReady = requireSigner();
    const ids = readUploadIds(request.query);
    if (!ids.length) return { uploads: [] };
    const records = await store.list(user.id, ids);
    const uploads = await Promise.all(records.map(async (record) => ({
      uploadId: record.id,
      name: record.name,
      size: record.size,
      contentType: record.contentType,
      // url 用于图片缩略图 / 大图；downloadUrl 带 attachment，点文件直接下载
      url: await signerReady.getUrl(record.objectKey, 'inline', record.name, record.contentType),
      downloadUrl: await signerReady.getUrl(record.objectKey, 'attachment', record.name, record.contentType),
    })));
    return { uploads };
  });
}
