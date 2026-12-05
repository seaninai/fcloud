import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import type { Sandbox } from '@fcloud/shared';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import type { BrowserVerifyReport } from './report.js';
import { runVideoVerify } from './video.js';

const image = process.env.SANDBOX_TEST_IMAGE ?? 'fcloud-sandbox:local';
const fixtureScript = String.raw`
set -e
mkdir -p /workspace/dist
cd /workspace/dist
encode() {
  ffmpeg -hide_banner -loglevel error -nostdin -y -filter_threads 1 -f lavfi -i "$1" \
    -c:v libx264 -threads 1 -pix_fmt yuv420p "$2"
}
encode 'color=c=black:s=160x90:d=4' black.mp4
encode 'smptebars=size=160x90:duration=4' still.mp4
encode 'testsrc2=size=160x90:duration=4' '动画 $5.mp4'
encode 'testsrc2=size=160x90:rate=30:duration=0.3' short.mp4
encode "testsrc2=size=160x90:duration=4,drawbox=x=0:y=0:w=iw:h=ih:c=black:t=fill:enable='between(t,1.35,1.45)'" short-black.mp4
encode "color=c=0x101018:s=180x320:d=4,drawtext=text='Design note':fontcolor=white:fontsize=20:x='16+6*t':y=80" portrait.mp4
`;

describe.runIf(process.env.SANDBOX_INT_TEST === '1')('视频抽帧验收（真 Docker 沙箱）', () => {
  let sandbox: Sandbox | undefined;

  beforeAll(async () => {
    const driver = new DockerSandboxDriver({ image, namePrefix: 'codex90-verify' });
    sandbox = await driver.create({ taskId: ulid().toLowerCase(), profile: 'render' });
    const fixture = await sandbox.exec(fixtureScript, { timeoutMs: 90_000 });
    expect(fixture.exitCode, fixture.stderr).toBe(0);
  });

  afterAll(async () => {
    await sandbox?.destroy();
  });

  function verify(file: string): Promise<BrowserVerifyReport> {
    return runVideoVerify({ sandbox: sandbox!, file });
  }

  async function expectPoster(width: number, height: number): Promise<void> {
    const jpeg = Buffer.from(await sandbox!.readFile('/workspace/dist/poster.jpg'));
    expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(jpeg.length).toBeGreaterThan(1_000);
    const dimensions = await sandbox!.exec('ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,height -of csv=p=0 /workspace/dist/poster.jpg');
    expect(dimensions.exitCode, dimensions.stderr).toBe(0);
    expect(dimensions.stdout.trim()).toBe(`mjpeg,${width},${height}`);
  }

  const check = (report: BrowserVerifyReport, name: string) => report.checks.find((item) => item.name === `verify.video.${name}`);

  it('拒绝全黑画面，明确指出四个采样点', async () => {
    const report = await verify('black.mp4');
    expect(report.ok).toBe(false);
    expect(check(report, 'blank')?.ok).toBe(false);
    expect(check(report, 'blank')?.detail).toContain('10%、35%、65%、90%');
  });

  it('有内容但完全静止的彩条不能通过', async () => {
    const report = await verify('still.mp4');
    expect(report.ok).toBe(false);
    expect(check(report, 'blank')?.ok).toBe(true);
    expect(check(report, 'static')?.ok).toBe(false);
  });

  it('变化内容通过两项检查并生成 2×2 JPEG 封面', async () => {
    const report = await verify('动画 $5.mp4');
    expect(report.ok, JSON.stringify(report.checks)).toBe(true);
    expect(check(report, 'blank')?.ok).toBe(true);
    expect(check(report, 'static')?.ok).toBe(true);
    await expectPoster(720, 404);
  });

  it('保留竖屏比例，暗背景上的移动标题可以通过', async () => {
    const report = await verify('portrait.mp4');
    expect(report.ok, JSON.stringify(report.checks)).toBe(true);
    await expectPoster(720, 1280);
  });

  it('最后一帧的时间戳早于 90% 时仍能为 9 帧动画生成封面', async () => {
    const report = await verify('short.mp4');
    expect(report.ok, JSON.stringify(report.checks)).toBe(true);
    await expectPoster(720, 404);
  });

  it('仅 35% 为黑屏也拒绝，另外三个时点有变化', async () => {
    const report = await verify('short-black.mp4');
    expect(report.ok).toBe(false);
    expect(check(report, 'blank')?.detail).toMatch(/视频在 35% 处/);
    expect(check(report, 'static')?.ok).toBe(true);
  });

  it('拒绝非法文件且清理旧封面', async () => {
    await sandbox!.writeFile('/workspace/dist/poster.jpg', 'old JPEG');
    await sandbox!.writeFile('/workspace/dist/broken.mp4', 'not mp4');
    const report = await verify('broken.mp4');
    expect(report.ok).toBe(false);
    expect(report.checks[0]?.detail).toContain('无法解码');
    const absent = await sandbox!.exec('test ! -e /workspace/dist/poster.jpg');
    expect(absent.exitCode).toBe(0);
  });
});
