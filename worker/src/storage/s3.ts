// S3（RustFS 兼容）访问层（CONTRACTS §8）。
// 只做 worker 需要的事：上传 dist/ 下的文件到 sites/<taskId>/、搬 src/<conversationId>.tar.gz。
// 沙箱里没有任何密钥，文件由 worker 进程搬运。
import { Readable } from 'node:stream';
import { S3Client, GetObjectCommand, PutObjectCommand, NoSuchKey } from '@aws-sdk/client-s3';
import { BUCKETS } from '@fcloud/shared';
import type { Sandbox } from '@fcloud/shared';
import { resolveWorkspacePath } from '../sandbox/paths.js';

/** 扩展名 → Content-Type。上传到 sites 必须设对，否则浏览器渲染不对（CONTRACTS §8）。 */
export const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  wasm: 'application/wasm',
  xml: 'application/xml; charset=utf-8',
  // Office 文档（issue #44）：必须是标准 MIME，否则浏览器会当成二进制流、
  // 点「打开」时下载而不是用 Office / 预览器打开。
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** 按文件名取 Content-Type；未知扩展名退回 octet-stream（宁可下载也不猜错）。 */
export function contentTypeFor(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = filename.slice(dot + 1).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/** 打包命令的排除项：`--exclude=node_modules`（不能带 `./`，见 uploadSourceArchive 的注释）。 */
export function sourceArchiveExcludes(): string {
  return SOURCE_EXCLUDES.map((d) => `--exclude=${d}`).join(' ');
}

/**
 * 打包工作区源码的 shell 命令（不导出给业务用，但单测要能直接断言这条命令）。
 *
 * 用 `find -printf '%P\0' | tar --null -T -` 而不是 shell 通配：
 *   - `*` 不匹配 dotfile；`.[!.]*` 之类在没有隐藏文件时会按字面传给 tar → `Cannot stat` → exit 2
 *   - 不用 `2>/dev/null`、不用 `|| true`：那会把 tar 的真实失败（磁盘满 / 读不了 / 归档截断）
 *     吞成 exit 0，坏归档被当正常源码上传，下一轮解压才炸（PR #35 审查意见）
 *   - `-mindepth 1 -maxdepth 1` 只列第一层、不含 `.` 自身：把 `.` 打进归档会让非 root 解压
 *     还原目录元数据失败（`tar: .: Cannot utime` → exit 2），即 issue #32 的根因
 */
export function sourceArchiveCommand(tmp: string, excludes: string): string {
  return `find . -mindepth 1 -maxdepth 1 -printf '%P\\0' | tar czf ${tmp} ${excludes} --null -T -`;
}

/**
 * 不该出现在**产物**里的路径（issue #81）。
 *
 * `.fcloud/` 是 agent 的工程笔记，只在沙箱和私有 src 桶里；它随源码归档进
 * `src/<会话ID>.tar.gz`，但**绝不能**被上传到 sites（对外发布的产物桶）。
 *
 * 为什么要在上传这一层挡：agent 可能把笔记写在 `/workspace/dist/.fcloud/` 下
 * （提示词让它写 `/workspace/.fcloud/`，但模型会犯错）。一旦漏进 sites，
 * 任何人访问 `<FILES_BASE_URL>/<taskId>/.fcloud/NOTES.md` 就能看到内部设计笔记。
 * 所以这里是**双保险**：路径过滤 + 前端路径本来就不在 dist 里。
 */
export const ARTIFACT_EXCLUDED_PREFIXES = ['.fcloud/'] as const;

/** 这条路是否属于「不该上传到产物桶」的内容。 */
export function isExcludedArtifact(rel: string): boolean {
  const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  return ARTIFACT_EXCLUDED_PREFIXES.some((p) => normalized === p.slice(0, -1) || normalized.startsWith(p));
}

/** 从一份相对路径清单里剔掉不该发布的条目（导出给单测直接断言）。 */
export function filterArtifactFiles(files: string[]): string[] {
  return files.filter((rel) => !isExcludedArtifact(rel));
}

export interface UploadedFile {
  key: string;
  size: number;
  contentType: string;
}

export interface ObjectStore {
  /** 上传沙箱目录下的所有文件到 bucket 的 prefix 下；返回上传清单。 */
  uploadDir(sandbox: Sandbox, opts: { dir: string; bucket: string; prefix: string }): Promise<UploadedFile[]>;
  /** 读对象；不存在返回 null。 */
  get(key: { bucket: string; objectKey: string }): Promise<Uint8Array | null>;
  /** 写对象。 */
  put(key: { bucket: string; objectKey: string; body: Uint8Array; contentType?: string; contentDisposition?: string }): Promise<void>;
  /** 把沙箱目录打成 tar.gz（排除 node_modules / .git / 缓存 / 大媒体文件）后上传到 src。 */
  uploadSourceArchive(sandbox: Sandbox, opts: { conversationId: string }): Promise<{ key: string; size: number }>;
  /** 恢复源码到沙箱（对象不存在时返回 false）。 */
  restoreSourceArchive(sandbox: Sandbox, opts: { conversationId: string }): Promise<boolean>;
  close(): void;
}

// dist **要**进归档：网页 / 演示类任务的提示词要求 agent 直接在 dist/ 里写文件，
// 排除 dist 等于下一轮「改一下」拿到的是空工作区，只能整站重写（线上实测）。
// 只排除可重建的依赖、缓存，以及渲染出来的大视频（视频工程在 /workspace/video，重渲即可）。
// .fcloud/uploads：用户上传的附件（3.7.0），每轮任务从 uploads 桶重新放进沙箱，不进源码归档
// .fcloud/logs（2026-12）：exec 超长输出的完整日志（可能几十 MB），重试时重跑命令就能再生成，
//   跨轮带上它只会让 src 归档变肥、恢复变慢；工程笔记（.fcloud/ 下其他文件）仍然进归档。
const SOURCE_EXCLUDES = ['node_modules', '.git', '.cache', '*.mp4', '*.webm', '*.mov', '.fcloud/uploads', '.fcloud/logs', '.fcloud/ref-videos'];

/** 时钟偏差错误（issue #24）：RustFS / MinIO 在客户端时钟偏差过大时回这个，带服务器时间，校正后即可通过。 */
export function isClockSkewError(e: unknown): boolean {
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return err?.name === 'RequestTimeTooSkewed' || err?.name === 'RequestInTheFuture';
}

/**
 * 时钟偏差重试（issue #24 的根因）。
 *
 * RustFS 对偏差过大的请求回 403 RequestTimeTooSkewed，响应里带服务器时间；
 * SDK 据此校正后，**同一个 client 的后续请求正常**。实测（本地 Docker Desktop，
 * 容器时钟比宿主快 460 分钟）：每个新 S3Client 的**首次**请求 100% 403，第二次起正常。
 * SDK 自带的重试（maxAttempts）没有把这个错误稳定吃掉，于是一次 403 就让 lifecycle
 * 把整条任务判成「普通失败 → 重试」，表现为集成测试偶发 `expected retry to be aborted/done`。
 *
 * 所以在这里显式兜一层：只对这个错误码重试（退避递增），别的错误立刻抛。
 * 每次重试复用同一个 client，第二次就能拿到已校正的时钟。
 */
export async function retryOnClockSkew<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 6;
  const baseDelay = opts.delayMs ?? 100;
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!isClockSkewError(e)) throw e;
      lastError = e;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, baseDelay + i * baseDelay));
    }
  }
  throw lastError;
}

export function createObjectStore(opts: {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  region: string;
}): ObjectStore {
  const client = new S3Client({
    endpoint: opts.endpoint,
    region: opts.region,
    forcePathStyle: true, // CONTRACTS §8：RustFS / MinIO 都要求
    credentials: { accessKeyId: opts.accessKey, secretAccessKey: opts.secretKey },
    maxAttempts: 5, // 见 retryOnClockSkew 的说明
  });

  const putBytes = async (
    bucket: string,
    objectKey: string,
    body: Uint8Array,
    contentType?: string,
    contentDisposition?: string,
  ): Promise<void> => {
    await retryOnClockSkew(() =>
      client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: objectKey,
          Body: body,
          ...(contentType ? { ContentType: contentType } : {}),
          ...(contentDisposition ? { ContentDisposition: contentDisposition } : {}),
        }),
      ),
    );
  };

  return {
    async uploadDir(sandbox, { dir, bucket, prefix }) {
      const abs = resolveWorkspacePath(dir);
      // 用沙箱里的 find 列文件（不读目录树到 worker 内存），逐个读字节再上传。
      const list = await sandbox.exec(`cd ${JSON.stringify(abs)} && find . -type f | sed 's|^\\./||' | sort`, {
        timeoutMs: 60_000,
      });
      if (list.exitCode !== 0) throw new Error(`列出产物目录失败：${list.stderr.slice(0, 300)}`);
      const files = list.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '');

      // issue #81：.fcloud/（工程笔记）不进产物桶。
      // 过滤放在上传循环之前，连读文件都省掉；命中时打一行 warn 留痕，
      // 便于发现「模型把笔记写进了 dist」这种偏离提示词的行为。
      const publishable = filterArtifactFiles(files);
      if (publishable.length !== files.length) {
        const skipped = files.filter((f) => !publishable.includes(f));
        console.warn(`[worker] 产物目录里有不发布的文件，已跳过：${skipped.slice(0, 10).join(', ')}`);
      }

      const uploaded: UploadedFile[] = [];
      for (const rel of publishable) {
        const data = await sandbox.readFile(`${abs}/${rel}`);
        const body = new Uint8Array(data);
        const key = `${prefix.replace(/\/+$/, '')}/${rel}`;
        const contentType = contentTypeFor(rel);
        // 下载类文件带 attachment：跨源时浏览器会忽略 <a download>，PDF 否则会内嵌打开。
        const contentDisposition = /\.(pptx|pdf)$/i.test(rel) ? 'attachment' : undefined;
        await putBytes(bucket, key, body, contentType, contentDisposition);
        uploaded.push({ key, size: body.byteLength, contentType });
      }
      return uploaded;
    },

    async get({ bucket, objectKey }) {
      try {
        const res = await retryOnClockSkew(() => client.send(new GetObjectCommand({ Bucket: bucket, Key: objectKey })));
        if (!res.Body) return null;
        const bytes = await res.Body.transformToByteArray();
        return new Uint8Array(bytes);
      } catch (e) {
        if (e instanceof NoSuchKey || (e as { name?: string }).name === 'NoSuchKey') return null;
        if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
        throw e;
      }
    },

    async put({ bucket, objectKey, body, contentType, contentDisposition }) {
      await putBytes(bucket, objectKey, body, contentType, contentDisposition);
    },

    async uploadSourceArchive(sandbox, { conversationId }) {
      // 排除 node_modules / dist / .git。归档写 /tmp 而不是 /workspace：
      // 写在被打包的目录里时 tar 会把自己也遍历到，报 "file changed as we read it" 并非零退出。
      // 注意 exclude 模式**不能带 `./`**：`-T` 里列出的是 `node_modules` 这种相对路径，
      // `--exclude='./node_modules'` 一条都匹配不上（实测归档里仍有 node_modules），
      // 必须是 `--exclude=node_modules`。
      const excludes = sourceArchiveExcludes();
      const tmp = '/tmp/.fcloud-src.tar.gz';
      // 先在沙箱里打包成文件，再用 readFile（Uint8Array，二进制安全）读出来。
      // 不能走 exec 的 stdout：ExecResult.stdout 是 string，tar 的二进制会被破坏；
      // 也不能用 getArchive：它不接受 exclude 参数（Sandbox 接口由 CONTRACTS 固定）。
      // 打包命令用 `find -printf '%P\0' | tar --null -T -`（审查意见，PR #35）：
      //   - 让 tar 自己按列表打，不用 shell 通配：`*` 不匹配 dotfile、`.[!.]*` 之类的通配
      //     在没有隐藏文件时会按字面传给 tar → `Cannot stat` → exit 2，正常路径反而要靠 `|| true` 才过。
      //   - `-mindepth 1 -maxdepth 1` 只列工作区**第一层**，且不含 `.` 自身：
      //     打 `.` 会把「工作区目录自己的属主/权限/时间戳」写进归档（属主是 root），
      //     非 root 解压时还原这些必然失败（`tar: .: Cannot utime` → exit 2），
      //     直接把同会话第二轮打成 retry（issue #32 的根因）。
      //   - **不要 `2>/dev/null`、不要 `|| true`**：那会把 tar 的真实失败（磁盘满、文件读不了、
      //     归档截断）吞成 exit 0，坏归档被当正常源码上传，下一轮解压才炸。
      //     find 列不出东西时就是空工作区，这时打一个空归档是正确结果（tar 只有 -T 空输入，不报错）。
      //   - `--exclude=node_modules` 这些对 `-T` 列出的路径同样生效。
      const res = await sandbox.exec(sourceArchiveCommand(tmp, excludes), { cwd: '/workspace', timeoutMs: 120_000 });
      if (res.exitCode !== 0) throw new Error(`打包源码失败：${res.stderr.slice(0, 300)}`);
      let body: Uint8Array;
      try {
        body = new Uint8Array(await sandbox.readFile(tmp));
      } finally {
        await sandbox.exec(`rm -f ${tmp}`, { cwd: '/workspace', timeoutMs: 30_000 });
      }
      const objectKey = `${conversationId}.tar.gz`;
      await putBytes(BUCKETS.src, objectKey, body, 'application/gzip');
      return { key: objectKey, size: body.byteLength };
    },

    async restoreSourceArchive(sandbox, { conversationId }) {
      const objectKey = `${conversationId}.tar.gz`;
      const data = await this.get({ bucket: BUCKETS.src, objectKey });
      if (!data || data.byteLength === 0) return false;
      await sandbox.putArchive('/workspace', data);
      return true;
    },

    close() {
      client.destroy();
    },
  };
}

/** 仅供测试：从 Readable 读成 Uint8Array。 */
export async function readStream(stream: Readable): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return new Uint8Array(Buffer.concat(chunks));
}
