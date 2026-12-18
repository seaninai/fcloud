// pass / fail 判定（**纯函数**，不碰网络、不读时钟）。
//
// 判定的依据只有「实际观测到的东西」：跑完之后我们手里有一份 observation（见 run.mjs），
// 里面是从 API 拿回来的事实 —— 建没建任务、任务终态、成品 URL、验收 checks、
// 以及落库的回复文字。题库里的 `expect` 是期望。
//
// 不判什么：**画面质量不自动判**（配色 / 排版好不好看上不上机器）。成品链接与截图路径
// 只记录，留给人看。这里只判可自动判的四件事：
//   1. mustBuild —— 该不该建任务（反例：解题 / 解释概念不该建）；
//   2. 终态是否 done；
//   3. 成品类型对不对（site / docx / xlsx / pptx，从 URL 与 checks 推断）；
//   4. 关键词有没有出现在「成品文件 / 验收 / 回复文字」里（三者合起来搜，任一命中即可）。

/** 成品类型：题库里写的 deliverableType 都落在这个集合里。 */
export const DELIVERABLE_TYPES = ['site', 'docx', 'xlsx', 'pptx', 'video', 'none'];

/**
 * 从任务 URL 推断成品类型。
 * 口径与 CONTRACTS §6.1 一致：site / video 指向目录，docx / xlsx / slides 指向文件本身。
 * 推断不出来时返回 null（不猜）。
 */
export function deliverableTypeOf(url) {
  if (typeof url !== 'string' || url.trim() === '') return null;
  const path = url.split('?')[0].toLowerCase();
  const ext = path.includes('.') ? path.slice(path.lastIndexOf('.')) : '';
  if (ext === '.docx') return 'docx';
  if (ext === '.xlsx') return 'xlsx';
  if (ext === '.pptx') return 'pptx';
  if (ext === '.pdf' || ext === '.mp4') return ext === '.mp4' ? 'video' : null;
  // 目录形式：以 / 结尾（或没有扩展名）→ 站点 / 视频目录
  if (path.endsWith('/')) return 'site';
  return null;
}

/** 改前 / 改后都可能出现「没建任务」：那时成品类型记 none。 */
export function observedDeliverable(observation) {
  if (!observation.build) return 'none';
  return deliverableTypeOf(observation.url) ?? 'unknown';
}

/**
 * 关键词检查：在「回复全文 + 成品 URL + 验收 detail」里搜。
 *
 * 只看回复文字会误判 —— 模型常常把关键词写进页面而不是聊天回复；只看 URL 又几乎没有信息量。
 * 所以三者合并（大小写不敏感、全角半角都先归一化）。
 */
export function keywordHaystack(observation) {
  const parts = [
    observation.reply ?? '',
    observation.summary ?? '',
    observation.url ?? '',
    ...(observation.screenshots ?? []),
    ...(observation.checks ?? []).map((check) => `${check.name} ${check.detail ?? ''}`),
  ];
  return normalizeText(parts.join('\n'));
}

/** 全角转半角 + 小写：中文提示里「２０４８」和「2048」应当算同一个词。 */
export function normalizeText(text) {
  return String(text)
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .toLowerCase();
}

export function missingKeywords(observation, keywords) {
  const haystack = keywordHaystack(observation);
  return (keywords ?? []).filter((keyword) => !haystack.includes(normalizeText(keyword)));
}

/**
 * 判定单次运行（一道题的一次 repeat）。
 *
 * 返回 `{ pass, reasons }`：reasons 是**给失败用的**中文说明，pass 时为空数组。
 * 每一类失败都各写一条，方便看「到底差在哪」，而不是只给一个 false。
 *
 * observation 的字段口径（与 run.mjs 的记录一致）：
 *   - `build`          这一轮 / 这几轮里有没有建任务
 *   - `taskStatus`     最后一个任务的终态（queued / running / verifying / done / failed / canceled）
 *   - `deliverableType` 由 URL 推断出来的成品类型
 *   - `error`          脚本层面的执行错误（网络 / 超时 / 429）
 *
 * @param {object} observation 跑完得到的事实（见 run.mjs 的 runOnce 返回）
 * @param {object} expect 题库里的期望
 */
export function judge(observation, expect) {
  const reasons = [];
  const mustBuild = expect?.mustBuild === true;

  if (observation.error) {
    // 脚本层面的失败（网络 / 超时 / 429）：不算「模型行为不对」，但这次不能算通过。
    reasons.push(`执行出错：${observation.error}`);
    return { pass: false, reasons };
  }

  if (mustBuild && !observation.build) {
    reasons.push('期望建任务，但没有建');
  }
  if (!mustBuild && observation.build) {
    reasons.push('期望只聊天、不建任务，但建了任务');
  }
  if (typeof expect?.firstMustBuild === 'boolean' && typeof observation.firstBuild === 'boolean') {
    if (expect.firstMustBuild === false && observation.firstBuild) {
      reasons.push('首轮期望只聊天、不建任务，但建了任务');
    } else if (expect.firstMustBuild === true && !observation.firstBuild) {
      reasons.push('首轮期望建任务，但没有建');
    }
  }

  if (mustBuild) {
    if (observation.taskStatus !== 'done') {
      reasons.push(`任务终态是 ${observation.taskStatus ?? '未知'}（期望 done）`);
    }
    const expected = expect?.deliverableType;
    if (expected) {
      const actual = observedDeliverable(observation);
      if (actual !== expected) {
        reasons.push(`成品类型是 ${actual}（期望 ${expected}）`);
      }
    }
  }

  // 关键词：反例题也要检查（「解这道题」得答出正确答案，不能只聊天不干活）。
  const missing = missingKeywords(observation, expect?.keywords);
  if (missing.length) {
    reasons.push(`缺少关键词：${missing.join('、')}`);
  }

  return { pass: reasons.length === 0, reasons };
}

/**
 * 自动「继续」是否该触发。
 *
 * 只在三种情况下值得自动回复一次「继续」：
 *   - 开了 `--auto-continue`；
 *   - 这道题**期望建任务**（反例题失败了应当算失败，不该靠「继续」刷过去）；
 *   - 上一轮确实失败 / 没建任务 / 终态不是 done。
 * 已经 done 的绝不重发 —— 那只会白烧一次 token。
 */
export function shouldAutoContinue(observation, expect, autoContinue) {
  if (!autoContinue) return false;
  if (expect?.mustBuild !== true) return false;
  if (observation.error) return false;
  if (observation.build && observation.taskStatus === 'done') return false;
  return true;
}
