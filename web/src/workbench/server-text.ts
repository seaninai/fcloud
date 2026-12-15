// 3.6.1：后端发来的进度 / 失败文案的英文版。
//
// 为什么放前端、不在后端按语言发：进度事件会落库、刷新页面时整段回放；放前端翻译，
// 老任务的记录切到英文也能看，后端不用知道用户选了什么语言。
// 只翻用户会看到的那几类：进度步骤、排队提示、失败原因。没匹配上的原样显示
// （模型或第三方工具的原始报错本来就多半是英文）。
//
// 改后端文案时要同步改这里：worker/src/agent/loop.ts、worker/src/queue/{lifecycle,capacity}.ts、
// worker/src/sandbox/k8s.ts、worker/src/verify/report.ts（humanizeError）、api/src/chat-turn-runner.ts。
//
// FinalCheck 验收清单每一项（`name` 以 `verify` 开头）的 summary 在 verify-text.ts 的
// VERIFY_RULES 里；这里先查本表的 RULES，没命中再查它（两表都是 `^...$` 整句锚定，
// 现有的进度 / 失败文案与验收清单文案互不重叠，顺序不影响结果）。
import type { Lang } from '../i18n.js';
import { VERIFY_RULES, localizeVerifyText } from './verify-text.js';

type Rule = readonly [RegExp, string | ((...groups: string[]) => string)];

/** 失败原因里的「人话」（worker/src/verify/report.ts 的 humanizeError 等）。 */
const REASONS: Record<string, string> = {
  网络请求失败: 'Network request failed',
  '步骤超时，已停止': 'A step timed out and was stopped',
  验收用的浏览器没能启动: 'The browser used for verification could not start',
  视频文件无法解码: 'The video file could not be decoded',
  没有权限访问需要的文件: 'No permission to access a required file',
  缺少需要的文件: 'A required file is missing',
  沙箱执行出错: 'The sandbox hit an error',
  恢复上一轮的源码失败: "Could not restore the previous round's source",
  '运行环境准备超时，请稍后重试': 'Setting up the environment timed out. Please try again later',
  未知错误: 'Unknown error',
};

const reason = (text: string): string => REASONS[text.trim()] ?? text;

/** 验收那几句里嵌着的原型是验收项的原话（中文），交给 verify-text.ts 的规则再翻一遍。 */
const verifyText = (text: string): string => {
  const out = localizeVerifyText(text, 'en');
  return out === text ? reason(text) : out;
};

const RULES: readonly Rule[] = [
  // 进度步骤（agent loop）
  [/^上下文压缩$/, 'Compacting context'],
  [/^上下文已压缩（(模型摘要|本地摘要)）$/, (via) => `Context compacted (${via === '模型摘要' ? 'model summary' : 'local summary'})`],
  [/^已到建议轮数（(\d+) 轮），要求收尾$/, (n) => `Reached the suggested ${n} turns; asking the agent to wrap up`],
  [/^等待模型空闲…$/, 'Waiting for the model…'],
  [/^这一轮 (\d+) 个工具调用全部失败，继续让模型修正$/, (n) => `All ${n} tool calls failed this turn; asking the model to correct them`],
  [/^收尾：整理结论$/, 'Wrapping up'],
  // 排队 / 容量
  [/^前面的任务还在占用资源，排队中$/, 'Earlier tasks are still using resources; queued'],
  [/^等待重活名额…（同时构建、验收、渲染的任务较多）$/, 'Waiting for a heavy-job slot… (many tasks are building, verifying or rendering)'],
  [/^正在为视频渲染腾出资源，排队中$/, 'Freeing up resources for a video render; queued'],
  [/^前面的任务已释放资源，等待 (\d+) 秒后开始执行$/, (s) => `Resources freed up; started after waiting ${s}s`],
  [/^模型繁忙，排队中…$/, 'Model busy, queueing…'],
  // 沙箱启动
  [/^运行环境已就绪（等待了 (\d+) 秒，其中镜像下载占大部分）$/, (s) => `Environment ready (waited ${s}s, mostly downloading the image)`],
  [/^首次准备运行环境，正在下载沙箱镜像…（已等 (\d+) 秒）$/, (s) => `Preparing the environment for the first time, downloading the sandbox image… (${s}s so far)`],
  [/^运行环境镜像已下载完成，正在启动…$/, 'Environment image downloaded, starting…'],
  // 生命周期
  [/^已从 src 恢复上一轮的源码$/, "Restored the previous round's source"],
  [/^已读到上一轮的工程笔记（\.fcloud\/NOTES\.md）$/, "Loaded the previous round's engineering notes (.fcloud/NOTES.md)"],
  [/^已带上上一轮的交接摘要$/, "Included the previous round's handoff summary"],
  [/^已放入 (\d+) 个上传文件$/, (n) => (n === '1' ? 'Added 1 uploaded file to the workspace' : `Added ${n} uploaded files to the workspace`)],
  [/^这次没能自动验收（([\s\S]*)），任务照常完成$/, (r) => `Automatic verification could not run (${verifyText(r)}); the task completed anyway`],
  [/^验收没通过，让 agent 修（第 (\d+)\/(\d+) 轮）：([\s\S]*)$/, (a, b, r) => `Verification failed; asking the agent to fix it (round ${a}/${b}): ${verifyText(r)}`],
  [/^验收问题没能写进工程笔记（不影响本次修复）$/, 'Could not write the verification issues to the engineering notes (the fix continues)'],
  [/^源码归档失败（不影响产物）：([\s\S]*)$/, (r) => `Source archive failed (outputs unaffected): ${r}`],
  [/^第 (\d+) 次执行失败，将以第 (\d+) 次重试：([\s\S]*)$/, (a, b, r) => `Attempt ${a} failed; retrying as attempt ${b}: ${reason(r)}`],
  [/^第 (\d+) 次执行失败（原始）：([\s\S]*)$/, (a, r) => `Attempt ${a} failed (raw): ${r}`],
  [/^执行失败（原始）：([\s\S]*)$/, (r) => `Run failed (raw): ${r}`],
  [/^验收工具出错（原始）：([\s\S]*)$/, (r) => `Verification tool error (raw): ${r}`],
  [/^产物目录 (\S+) 里没有 ([\s\S]+?)（实际 (\d+) 个文件）$/, (dir, what, n) => `No ${what} found in ${dir} (${n} files present)`],
  [/^任务已取消。$/, 'Task canceled.'],
  [/^今天的额度用完了，明天再来吧。$/, "You've used up today's allowance. Please come back tomorrow."],
  // 对话回合（api/src/chat-llm.ts、chat-turn.ts、chat-turn-runner.ts）
  [/^已记住 1 条（可在设置 → 记忆里查看）$/, 'Saved 1 item (see Settings → Memory)'],
  [/^没有记录$/, 'Not saved'],
  [/^已删除$/, 'Deleted'],
  [/^没有找到要删的记忆$/, 'No matching memory to delete'],
  [/^大模型返回 (\d+)$/, (code) => `The model returned an error (${code})`],
  [/^大模型没有返回内容$/, 'The model returned nothing'],
  [/^对话回合等待模型响应超过 (\d+) 秒（网关无数据）$/, (s2) => `No response from the model for ${s2}s`],
  [/^对话回合超时（(\d+) 秒）$/, (s2) => `The reply timed out (${s2}s)`],
  [/^对话回合已取消$/, 'Reply canceled'],
  [/^大模型请求失败$/, 'The model request failed'],
  [/^大模型配置缺失，暂时无法回复$/, 'The model is not configured yet, so replies are unavailable'],
  [/^这个问题想得太久了，换个说法再试试。$/, 'This one took too long to think through. Try rephrasing it.'],
  [/^回复失败，请稍后再试$/, 'Reply failed. Please try again later'],
];

/** 后端文案 → 当前语言。中文界面原样返回；英文界面能认出来的翻成英文，认不出来的原样返回。 */
export function localizeServerText(text: string, lang: Lang): string {
  if (lang !== 'en' || !text) return text;
  const trimmed = text.trim();
  for (const [pattern, out] of RULES) {
    const m = pattern.exec(trimmed);
    if (m) return typeof out === 'string' ? out : out(...m.slice(1).map((g) => g ?? ''));
  }
  // 验收清单（verify-text.ts）。放这里查有两处用处：验收分支的 summary，
  // 以及「这次没能自动验收（…）/ 验收没通过：…」里嵌着的验收项原话。
  for (const [pattern, out] of VERIFY_RULES) {
    const m = pattern.exec(trimmed);
    if (m) return typeof out === 'string' ? out : out(...m.slice(1).map((g) => g ?? ''));
  }
  const known = REASONS[trimmed];
  return known ?? text;
}
