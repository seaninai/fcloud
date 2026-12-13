import { describe, expect, it } from 'vitest';
import { localizeServerText } from './server-text.js';

const CJK = /[一-鿿]/;

describe('后端进度 / 失败文案的英文版（3.6.1）', () => {
  it('中文界面原样返回', () => {
    expect(localizeServerText('等待模型空闲…', 'zh')).toBe('等待模型空闲…');
  });

  it('后端各处发出的固定文案都能翻成不含中文的英文', () => {
    const samples = [
      '上下文压缩', '上下文已压缩（模型摘要）', '已到建议轮数（40 轮），要求收尾', '等待模型空闲…',
      '这一轮 3 个工具调用全部失败，继续让模型修正', '收尾：整理结论',
      '前面的任务还在占用资源，排队中', '等待重活名额…（同时构建、验收、渲染的任务较多）', '正在为视频渲染腾出资源，排队中',
      '前面的任务已释放资源，等待 12 秒后开始执行', '模型繁忙，排队中…',
      '运行环境已就绪（等待了 30 秒，其中镜像下载占大部分）', '首次准备运行环境，正在下载沙箱镜像…（已等 60 秒）', '运行环境镜像已下载完成，正在启动…',
      '已从 src 恢复上一轮的源码', '已读到上一轮的工程笔记（.fcloud/NOTES.md）', '已带上上一轮的交接摘要', '已放入 3 个上传文件',
      '这次没能自动验收（验收用的浏览器没能启动），任务照常完成',
      '验收问题没能写进工程笔记（不影响本次修复）', '第 1 次执行失败，将以第 2 次重试：网络请求失败',
      '任务已取消。', '今天的额度用完了，明天再来吧。', '运行环境准备超时，请稍后重试',
      '大模型返回 400', '对话回合超时（60 秒）', '回复失败，请稍后再试', '这个问题想得太久了，换个说法再试试。',
    ];
    for (const text of samples) {
      const out = localizeServerText(text, 'en');
      expect(CJK.test(out), `${text} → ${out}`).toBe(false);
    }
  });

  it('带原始报错的保留原文部分', () => {
    expect(localizeServerText('执行失败（原始）：ECONNRESET socket hang up', 'en')).toBe('Run failed (raw): ECONNRESET socket hang up');
  });

  it('认不出来的原样返回', () => {
    expect(localizeServerText('Some English error', 'en')).toBe('Some English error');
  });
});
