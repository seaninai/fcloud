// 界面语言（issue：/app 中英文切换）。
//
// 设计约束：
//   - 默认 zh；localStorage('fcloud-lang') 只认 'en'，其它一律当 zh。
//   - 切换语言只改状态，不重载页面；Provider 负责同步 <html lang>。
//   - 字典是类型安全的：en 必须覆盖 zh 的每个 key，漏一个就 typecheck 失败。
//   - agent 消息正文、SSE event.data、服务端 progress/错误原文不进字典（它们本来就是模型/后端产出）。
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';

export type Lang = 'zh' | 'en';

export type I18nVars = Record<string, string | number>;

type Message = string | ((vars: I18nVars) => string);

export const LANG_STORAGE_KEY = 'fcloud-lang';

const HTML_LANG: Record<Lang, string> = { zh: 'zh-CN', en: 'en' };

/**
 * 3.6.0：用户手动选过就用选过的；没选过按浏览器语言判断 —— 中文浏览器用中文，其他一律英文
 * （产品面向欧洲用户；以前没选过时一律中文，外国用户第一眼看到的是满屏中文）。
 */
export function detectLang(languages: readonly string[] | undefined): Lang {
  const first = (languages ?? []).find((value) => typeof value === 'string' && value.trim() !== '');
  if (!first) return 'zh';
  return first.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function readLang(): Lang {
  try {
    const stored = localStorage.getItem(LANG_STORAGE_KEY);
    if (stored === 'en' || stored === 'zh') return stored;
  } catch {
    /* 读不到 localStorage 就按浏览器语言 */
  }
  try {
    const nav = globalThis.navigator;
    return detectLang(nav?.languages?.length ? nav.languages : nav?.language ? [nav.language] : undefined);
  } catch {
    return 'zh';
  }
}

/** 持久化语言并同步 <html lang>（不触发 React 状态）。 */
export function applyLang(lang: Lang): void {
  if (typeof document !== 'undefined') document.documentElement.lang = HTML_LANG[lang];
  try {
    localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    /* 隐私模式 / 存储被禁：本次会话内切换仍然生效 */
  }
}

const zh = {
  'common.cancel': '取消',
  'common.confirm': '确认',
  'common.delete': '删除',
  'common.save': '保存',
  'common.close': '关闭',
  'common.retry': '重试',
  'common.details': '详情',
  'common.collapse': '收起',
  'common.reload': '重新加载',
  'common.loading': '正在加载…',
  'common.error': '请求失败，请稍后再试',

  'theme.light': '浅色',
  'theme.dark': '深色',
  'theme.toLight': '切换到亮色模式',
  'theme.toDark': '切换到暗色模式',

  'app.loading': '正在加载…',
  'app.loadFailed': '加载失败',
  'app.title': 'fcloud — 说一句话，网站就上线了',

  'wb.sidebar': '侧栏',
  'wb.brandSub': '云端 FinalCheck',
  'wb.newChat': '新对话',
  'wb.recent': '最近',
  'wb.settings': '设置',
  'wb.admin': '管理后台',
  'wb.logout': '登出',
  'wb.openSessions': '打开会话列表',
  'wb.loadSessions': '正在加载会话',
  'wb.loadSessionsFailed': '无法加载会话列表，请重试。',
  'wb.loadingDesk': '正在加载工作台',
  'wb.defaultConversation': '新会话',
  'wb.deleteError': '无法删除会话，请重试。',
  'wb.deleteTitle': '删除会话「{name}」？',
  'wb.deleteDesc': '删除后无法恢复，对话记录会一并删除。',
  'wb.deleting': '删除中…',
  'wb.incognito': '无痕',
  'wb.emptyConversations': '还没有对话',

  'time.justNow': '刚刚',

  'status.queued': '排队中',
  'status.running': '运行中',
  'status.verifying': 'FinalCheck 验收中',
  'status.done': '已完成',
  'status.failed': '失败',
  'status.canceled': '已取消',

  'type.site': '网站',
  'type.slides': '幻灯片',
  'type.video': '视频',
  'type.review': '代码审查',
  'type.docx': 'Word 文档',
  'type.xlsx': 'Excel 表格',
  'task.progressAria': '{type}任务进度',
  'task.previewAria': '{type}预览',

  'sessions.aria': '会话列表',
  'sessions.running': '运行中',
  'sessions.moreAria': '更多操作：「{name}」',
  'sessions.more': '更多',
  'sessions.renameAria': '重命名会话「{name}」',
  'sessions.deleteAria': '删除会话「{name}」',
  'sessions.renameInput': '会话名称',
  'sessions.saveName': '保存会话名称',
  'sessions.blankName': '标题不能为空',
  'sessions.renameFailed': '重命名失败，请重试。',
  'sessions.renameTitle': '重命名会话',
  'sessions.renameHint': '最多 200 个字符',
  'sessions.renameMenu': '重命名',
  'sessions.deleteMenu': '删除',
  'sessions.saving': '保存中…',

  'memory.used': '已用记忆 · {n}',
  'memory.tagMemory': '记忆',
  'memory.tagChat': '过去对话',
  'memory.unnamed': '未命名会话',
  'memory.deleteAria': '删除记忆「{topic}」',
  'memory.deleteFailed': '没能删除这条记忆，请稍后重试。',

  'assistant.aria': '助手回复',
  'assistant.replying': '正在回复',
  'user.aria': '你的消息',
  'user.copy': '复制',
  'user.copyAria': '复制这条消息',

  'timeline.retry': '重试',
  'timeline.attempt': '第 {n} 次执行',
  'timeline.step': 'Step',
  'timeline.thought': 'Thought',
  'timeline.thinking': 'Thinking',
  'timeline.error': '出错',
  'timeline.verifyFail': '{failed} 项未通过 · 共 {count} 项',
  'timeline.verifyPass': '{count} 项全部通过',
  'timeline.worked': 'Worked for {time}',
  'timeline.process': '查看过程',
  'timeline.expandAria': '展开工具调用',
  'timeline.collapseAria': '收起工具调用',
  'timeline.empty': '没有可显示的过程记录',
  'timeline.pagerAria': '过程记录分页',
  'timeline.range': '过程 {start}–{end} / 共 {total} 条',
  'timeline.earliest': '最早',
  'timeline.earlier': '更早',
  'timeline.later': '更后',
  'timeline.latest': '最新',
  'timeline.activityVerify': 'FinalCheck 验收中…',
  'timeline.calling': 'Calling {name}…',
  'timeline.writing': 'Writing {name}…',
  'timeline.working': 'Working…',
  'timeline.stopping': '正在停止…',
  'timeline.reconnect': '进度连接中断，正在重连…',
  'timeline.noConnection': '无法读取任务进度。',
  'timeline.stopped': '已停止',
  'timeline.failed': '任务失败：',

  'check.auto': '自动验收',
  'check.file': '文件',
  'check.pages': '页数',
  'check.blank': '空白页',
  'check.font': '中文字体',
  'check.layout': '版式',
  'check.preview': '预览',
  'check.pdf': 'PDF',
  'check.desktop': '桌面',
  'check.mobile': '手机',
  'check.links': '链接',
  'check.video': '视频',
  'check.default': '检查',
  'shot.mobile': '手机 390',
  'shot.desktop': '桌面 1440',
  'shot.default': '截图',
  'shot.alt': '{label}验收截图',
  'artifact.live': '已上线',
  'artifact.generated': '产物已生成',
  'artifact.warn': 'FinalCheck：{n} 项需要留意',
  'artifact.pass': 'FinalCheck 验收通过',
  'artifact.checks': '{n} 项检查',
  'artifact.shots': '{n} 张截图',
  'artifact.downloadPptx': '下载 PPTX',
  'artifact.downloadPdf': '下载 PDF',
  'artifact.download': '下载',
  'artifact.preview': '预览',
  'artifact.open': '打开',
  'artifact.zoomAria': '放大预览：{file}',
  'artifact.zoomTitle': '放大预览',
  'artifact.previewAlt': '{type}预览',

  'empty.title': '有什么可以帮你？',
  'empty.desc': '直接聊就行。需要成品时，fcloud 会做出来并自己验收',
  'empty.fromTemplate': '从模板开始 · {hint}',

  'templates.dialog': '选择模板',
  'templates.kindsAria': '产物类型',
  'templates.close': '关闭模板',
  'templates.soon': '{label}还在接入中（#44），可以先看看模板；现在发送会按网页处理。',
  'templates.videoAria': '演示：{name}',
  'templates.back': '返回模板',
  'templates.useAria': '使用模板：{name}',
  'templates.demoNew': '看演示：{name}（新窗口）',
  'templates.demo': '看演示',
  'templates.demoVideo': '看演示：{name}',
  'templates.recent': '最近',
  'templates.search': '搜索模板',
  'templates.noMatch': '没有找到和「{q}」相关的模板，换个词试试，或者直接在输入框里描述需求。',

  'composer.aria': '消息',
  'composer.placeholder': '和 fcloud 聊聊，或说「帮我做一个…」',
  'composer.template': '模板',
  'tplDraft.aria': '模板「{name}」的填写项',
  'tplDraft.progress': '已填 {n}/{total}',
  'tplDraft.expand': '编辑完整提示词',
  'tplDraft.remove': '移除模板',
  'tplDraft.example': '例如 {text}',
  'tplDraft.blank': '留空由 AI 决定',
  'tplDraft.extra': '补充要求（可选），Enter 发送',
  'user.more': '展开全文',
  'user.edit': '编辑',
  'user.editAria': '编辑这条消息',
  'user.editHint': 'Enter 重新发送 · Esc 取消',
  'user.resend': '重新发送',
  'assistant.copyAria': '复制这条回复',
  'assistant.regenerate': '重新生成',
  'user.less': '收起',
  'wb.groupToday': '今天',
  'wb.searchChats': '搜索对话',
  'wb.clearSearch': '清除搜索',
  'wb.noChatMatch': '没有标题包含「{q}」的对话',
  'wb.newChatHint': '新对话（{key}）',
  'wb.groupYesterday': '昨天',
  'wb.groupWeek': '近 7 天',
  'wb.groupMonth': '近 30 天',
  'wb.groupOlder': '更早',
  'composer.incognito': '无痕',
  'composer.incognitoOn': '无痕：这次对话不会读也不会写记忆，也不会被搜索到',
  'composer.incognitoOff': '无痕：这次对话不读写记忆、也不被搜索',
  'composer.hint': 'Enter 发送 · Shift+Enter 换行',
  'composer.send': '发送',
  'composer.stop': '停止',
  'composer.stopHint': '停止（Esc）',
  'composer.stopping': '正在停止…',

  'preview.aria': '产物预览',
  'preview.chooseAria': '选择预览产物',
  'preview.title': '产物预览',
  'preview.newWindow': '新窗口打开',
  'preview.close': '收起产物预览',
  'preview.open': '展开产物预览',
  'preview.empty': '任务完成后，成果会显示在这里',
  'preview.imageFailed': '预览图无法加载，可下载原文件查看。',
  'preview.filesFailed': '预览图无法加载，可下载 PPTX / PDF 查看。',
  'preview.regionAria': '{type}预览图',
  'preview.alt': '{type}预览：{name}',
  'preview.iframeTitle': '{type}产物预览',

  'conv.loadFailed': '无法加载会话，请重试。',
  'conv.loading': '正在加载会话',
  'conv.syncTask': '无法同步任务结果。',
  'conv.sendFailed': '无法发送消息，请重试。',
  'conv.tooManyRunning': '同时最多 {n} 个任务，请等其中一个结束后再提交。',
  'conv.tooFrequent': '提交太频繁，请稍后再试。',
  'conv.replyFailed': '回复失败，请重试。',
  'conv.syncReply': '无法同步回复。',
  'conv.cancelFailed': '无法停止任务，请重试。',
  'conv.newFailed': '无法新建对话，请重试。',
  'conv.jump': '跳到最新',
  'conv.attachments': '附件 · {n} 个文件',
  'conv.busyVerifying': 'FinalCheck 验收中…',
  'conv.busyRunning': '运行中…',

  // 附件（2026-12）：输入框、消息气泡、图片大图
  'attach.list': '附件',
  'attach.add': '添加文件',
  'attach.addHint': '也可以直接粘贴截图，或把文件拖进来',
  'attach.remove': '移除附件「{name}」',
  'attach.retry': '重试',
  'attach.uploading': '上传中…',
  'attach.tooMany': '最多 {n} 个附件',
  'attach.tooLarge': '文件太大，单个文件最多 {n}MB',
  'attach.unsupported': '不支持的文件类型',
  'attach.disabled': '上传功能暂不可用',
  'attach.unauthorized': '登录已过期，请重新登录',
  'attach.networkFailed': '上传失败，请检查网络后重试',
  'attach.uploadFailed': '上传失败，请重试',
  'attach.someFailed': '有附件上传失败，重试或移除后再发送',
  'attach.loading': '正在加载附件…',
  'attach.unavailable': '附件加载失败',
  'attach.preview': '图片预览',
  'attach.closePreview': '关闭预览',
  'attach.prev': '上一张',
  'attach.next': '下一张',
  'attach.viewImage': '查看大图：{name}',
  'attach.openFile': '打开 {name}',
  'attach.pending': '发送中',
  'attach.drop': '松开以上传',
  'attach.dragHint': '拖拽文件到输入框即可上传',

  'settings.title': '设置',
  'settings.close': '关闭设置',
  'settings.appearance': '外观',
  'settings.appearanceHint': '选择工作台主题，切换立即生效。',
  'settings.language': '语言',
  'settings.languageHint': '切换界面语言不会重载页面，也不会丢失输入草稿。',
  'settings.memory': '记忆',
  'settings.account': '账户',
  'settings.accountEmail': '已登录账号',
  'settings.signOut': '登出',

  'mem.explainTitle': '记忆',
  'mem.what': 'fcloud 会记住你长期有用的信息：做什么工作、喜欢什么风格、常用的品牌或项目名，下次不用重复说。',
  'mem.notWhat': '不会记：一次性要求、临时情绪、闲聊；也永远不会记身份证号、手机号、银行卡、密码密钥、健康等敏感信息。',
  'mem.switchesAria': '记忆开关',
  'mem.enabled': '生成并使用记忆',
  'mem.enabledHint': '关闭后，新对话不再记住你、也不再注入已有记忆（已有条目不会删掉）',
  'mem.search': '搜索过去对话',
  'mem.searchOn': '在需要时用关键词检索你以前的对话（不含无痕对话）',
  'mem.searchOff': '记忆关闭时不可用',
  'mem.listAria': '记忆条目',
  'mem.empty': '还没有记忆。在对话里说「记住我喜欢深色简洁风格」，或让助手自己发现长期偏好。',
  'mem.emptyLoading': '正在加载…',
  'mem.deleteAria': '删除记忆「{content}」',
  'mem.deleteTitle': '删除这条记忆',
  'mem.clear': '清空全部记忆',
  'mem.confirmAria': '确认清空记忆',
  'mem.confirmText': '清空后无法恢复（{n} 条）',
  'mem.confirm': '确认清空',
  'mem.loadFailed': '无法加载记忆，请稍后重试。',
  'mem.saveFailed': '没能保存设置，请稍后重试。',
  'mem.deleteFailed': '没能删除这条记忆，请稍后重试。',
  'mem.clearFailed': '没能清空记忆，请稍后重试。',
} satisfies Record<string, Message>;

export type MessageKey = keyof typeof zh;

const en: Record<MessageKey, Message> = {
  'common.cancel': 'Cancel',
  'common.confirm': 'Confirm',
  'common.delete': 'Delete',
  'common.save': 'Save',
  'common.close': 'Close',
  'common.retry': 'Retry',
  'common.details': 'Details',
  'common.collapse': 'Collapse',
  'common.reload': 'Reload',
  'common.loading': 'Loading…',
  'common.error': 'Something went wrong. Please try again.',

  'theme.light': 'Light',
  'theme.dark': 'Dark',
  'theme.toLight': 'Switch to light mode',
  'theme.toDark': 'Switch to dark mode',

  'app.loading': 'Loading…',
  'app.loadFailed': 'Failed to load',
  'app.title': 'fcloud — Say it, your site is live',

  'wb.sidebar': 'Sidebar',
  'wb.brandSub': 'Cloud FinalCheck',
  'wb.newChat': 'New chat',
  'wb.recent': 'Recent',
  'wb.settings': 'Settings',
  'wb.admin': 'Admin',
  'wb.logout': 'Sign out',
  'wb.openSessions': 'Open conversation list',
  'wb.loadSessions': 'Loading conversations',
  'wb.loadSessionsFailed': 'Could not load conversations. Try again.',
  'wb.loadingDesk': 'Loading workspace',
  'wb.defaultConversation': 'New chat',
  'wb.deleteError': 'Could not delete this conversation. Try again.',
  'wb.deleteTitle': 'Delete “{name}”?',
  'wb.deleteDesc': 'This cannot be undone. The conversation and all its messages will be deleted.',
  'wb.deleting': 'Deleting…',
  'wb.incognito': 'Incognito',
  'wb.emptyConversations': 'No conversations yet',

  'time.justNow': 'just now',

  'status.queued': 'Queued',
  'status.running': 'Running',
  'status.verifying': 'Verifying',
  'status.done': 'Done',
  'status.failed': 'Failed',
  'status.canceled': 'Canceled',

  'type.site': 'Website',
  'type.slides': 'Slides',
  'type.video': 'Video',
  'type.review': 'Code review',
  'type.docx': 'Word document',
  'type.xlsx': 'Spreadsheet',
  'task.progressAria': '{type} task progress',
  'task.previewAria': '{type} preview',

  'sessions.aria': 'Conversations',
  'sessions.running': 'Running',
  'sessions.moreAria': 'More actions for “{name}”',
  'sessions.more': 'More',
  'sessions.renameAria': 'Rename conversation “{name}”',
  'sessions.deleteAria': 'Delete conversation “{name}”',
  'sessions.renameInput': 'Conversation name',
  'sessions.saveName': 'Save conversation name',
  'sessions.blankName': 'Title cannot be empty',
  'sessions.renameFailed': 'Rename failed. Try again.',
  'sessions.renameTitle': 'Rename conversation',
  'sessions.renameHint': 'Up to 200 characters',
  'sessions.renameMenu': 'Rename',
  'sessions.deleteMenu': 'Delete',
  'sessions.saving': 'Saving…',

  'memory.used': 'Memories used · {n}',
  'memory.tagMemory': 'Memory',
  'memory.tagChat': 'Past chats',
  'memory.unnamed': 'Untitled conversation',
  'memory.deleteAria': 'Delete memory “{topic}”',
  'memory.deleteFailed': 'Could not delete this memory. Try again later.',

  'assistant.aria': 'Assistant reply',
  'assistant.replying': 'Replying',
  'user.aria': 'Your message',
  'user.copy': 'Copy',
  'user.copyAria': 'Copy this message',

  'timeline.retry': 'Retry',
  'timeline.attempt': 'Attempt {n}',
  'timeline.step': 'Step',
  'timeline.thought': 'Thought',
  'timeline.thinking': 'Thinking',
  'timeline.error': 'Error',
  'timeline.verifyFail': '{failed} of {count} checks failed',
  'timeline.verifyPass': 'All {count} checks passed',
  'timeline.worked': 'Worked for {time}',
  'timeline.process': 'View steps',
  'timeline.expandAria': 'Expand tool calls',
  'timeline.collapseAria': 'Collapse tool calls',
  'timeline.empty': 'No process log to show',
  'timeline.pagerAria': 'Process log pages',
  'timeline.range': 'Process {start}–{end} of {total}',
  'timeline.earliest': 'Earliest',
  'timeline.earlier': 'Earlier',
  'timeline.later': 'Later',
  'timeline.latest': 'Latest',
  'timeline.activityVerify': 'FinalCheck verifying…',
  'timeline.calling': 'Calling {name}…',
  'timeline.writing': 'Writing {name}…',
  'timeline.working': 'Working…',
  'timeline.stopping': 'Stopping…',
  'timeline.reconnect': 'Progress connection lost. Reconnecting…',
  'timeline.noConnection': 'Could not read task progress.',
  'timeline.stopped': 'Stopped',
  'timeline.failed': 'Task failed: ',

  'check.auto': 'Automated checks',
  'check.file': 'File',
  'check.pages': 'Pages',
  'check.blank': 'Blank pages',
  'check.font': 'Chinese font',
  'check.layout': 'Layout',
  'check.preview': 'Preview',
  'check.pdf': 'PDF',
  'check.desktop': 'Desktop',
  'check.mobile': 'Mobile',
  'check.links': 'Links',
  'check.video': 'Video',
  'check.default': 'Check',
  'shot.mobile': 'Mobile 390',
  'shot.desktop': 'Desktop 1440',
  'shot.default': 'Screenshot',
  'shot.alt': '{label} verification screenshot',
  'artifact.live': 'Live',
  'artifact.generated': 'Artifact generated',
  'artifact.warn': 'FinalCheck: {n} to review',
  'artifact.pass': 'FinalCheck passed',
  'artifact.checks': '{n} checks',
  'artifact.shots': '{n} screenshots',
  'artifact.downloadPptx': 'Download PPTX',
  'artifact.downloadPdf': 'Download PDF',
  'artifact.download': 'Download',
  'artifact.preview': 'Preview',
  'artifact.open': 'Open',
  'artifact.zoomAria': 'Zoom preview: {file}',
  'artifact.zoomTitle': 'Zoom preview',
  'artifact.previewAlt': '{type} preview',

  'empty.title': 'What can I help you with?',
  'empty.desc': 'Just chat. When you need a finished artifact, fcloud builds it and verifies it.',
  'empty.fromTemplate': 'Start from a template · {hint}',

  'templates.dialog': 'Choose a template',
  'templates.kindsAria': 'Artifact type',
  'templates.close': 'Close templates',
  'templates.soon': '{label} is not ready yet (#44). You can browse templates; messages are handled as web pages.',
  'templates.videoAria': 'Demo: {name}',
  'templates.back': 'Back to templates',
  'templates.useAria': 'Use template: {name}',
  'templates.demoNew': 'View demo: {name} (new window)',
  'templates.demo': 'View demo',
  'templates.demoVideo': 'View demo: {name}',
  'templates.recent': 'Recent',
  'templates.search': 'Search templates',
  'templates.noMatch': 'No templates match “{q}”. Try another word, or just describe what you need in the composer.',

  'composer.aria': 'Message',
  'composer.placeholder': 'Chat with fcloud, or say “make me a…”',
  'composer.template': 'Templates',
  'tplDraft.aria': 'Fields for template “{name}”',
  'tplDraft.progress': '{n}/{total} filled',
  'tplDraft.expand': 'Edit full prompt',
  'tplDraft.remove': 'Remove template',
  'tplDraft.example': 'e.g. {text}',
  'tplDraft.blank': 'Leave blank to let AI decide',
  'tplDraft.extra': 'Anything else? (optional) · Enter to send',
  'user.more': 'Show more',
  'user.edit': 'Edit',
  'user.editAria': 'Edit this message',
  'user.editHint': 'Enter to resend · Esc to cancel',
  'user.resend': 'Resend',
  'assistant.copyAria': 'Copy this reply',
  'assistant.regenerate': 'Regenerate',
  'user.less': 'Show less',
  'wb.groupToday': 'Today',
  'wb.searchChats': 'Search chats',
  'wb.clearSearch': 'Clear search',
  'wb.noChatMatch': 'No chats with “{q}” in the title',
  'wb.newChatHint': 'New chat ({key})',
  'wb.groupYesterday': 'Yesterday',
  'wb.groupWeek': 'Previous 7 days',
  'wb.groupMonth': 'Previous 30 days',
  'wb.groupOlder': 'Older',
  'composer.incognito': 'Incognito',
  'composer.incognitoOn': 'Incognito: this chat won’t read or write memories and won’t show up in search',
  'composer.incognitoOff': 'Incognito: this chat won’t read or write memories or show up in search',
  'composer.hint': 'Enter to send · Shift+Enter for a new line',
  'composer.send': 'Send',
  'composer.stop': 'Stop',
  'composer.stopHint': 'Stop (Esc)',
  'composer.stopping': 'Stopping…',

  'preview.aria': 'Artifact preview',
  'preview.chooseAria': 'Choose an artifact to preview',
  'preview.title': 'Artifact preview',
  'preview.newWindow': 'Open in a new window',
  'preview.close': 'Collapse artifact preview',
  'preview.open': 'Expand artifact preview',
  'preview.empty': 'Artifacts appear here when tasks finish',
  'preview.imageFailed': 'Preview failed to load. Download the original file to view it.',
  'preview.filesFailed': 'Preview failed to load. Download the PPTX / PDF to view it.',
  'preview.regionAria': '{type} preview image',
  'preview.alt': '{type} preview: {name}',
  'preview.iframeTitle': '{type} artifact preview',

  'conv.loadFailed': 'Could not load this conversation. Try again.',
  'conv.loading': 'Loading conversation',
  'conv.syncTask': 'Could not sync the task result.',
  'conv.sendFailed': 'Could not send the message. Try again.',
  'conv.tooManyRunning': 'You can run at most {n} tasks at once. Wait for one to finish before submitting another.',
  'conv.tooFrequent': 'You’re sending messages too quickly. Try again in a moment.',
  'conv.replyFailed': 'The reply failed. Try again.',
  'conv.syncReply': 'Could not sync the reply.',
  'conv.cancelFailed': 'Could not stop the task. Try again.',
  'conv.newFailed': 'Could not start a new conversation. Try again.',
  'conv.jump': 'Jump to latest',
  'conv.attachments': 'Attachments · {n} files',
  'conv.busyVerifying': 'FinalCheck verifying…',
  'conv.busyRunning': 'Running…',

  // Attachments (2026-12): composer, message bubbles, image lightbox
  'attach.list': 'Attachments',
  'attach.add': 'Add files',
  'attach.addHint': 'You can also paste a screenshot or drop files here',
  'attach.remove': 'Remove attachment “{name}”',
  'attach.retry': 'Retry',
  'attach.uploading': 'Uploading…',
  'attach.tooMany': 'Up to {n} attachments',
  'attach.tooLarge': 'File is too large. Each file can be at most {n}MB',
  'attach.unsupported': 'Unsupported file type',
  'attach.disabled': 'Uploads are temporarily unavailable',
  'attach.unauthorized': 'Your session expired. Please sign in again.',
  'attach.networkFailed': 'Upload failed. Check your connection and try again.',
  'attach.uploadFailed': 'Upload failed. Try again.',
  'attach.someFailed': 'Some attachments failed to upload. Retry or remove them before sending.',
  'attach.loading': 'Loading attachments…',
  'attach.unavailable': 'Could not load attachments',
  'attach.preview': 'Image preview',
  'attach.closePreview': 'Close preview',
  'attach.prev': 'Previous image',
  'attach.next': 'Next image',
  'attach.viewImage': 'View full size: {name}',
  'attach.openFile': 'Open {name}',
  'attach.pending': 'Sending',
  'attach.drop': 'Drop to upload',
  'attach.dragHint': 'Drag files onto the composer to upload',

  'settings.title': 'Settings',
  'settings.close': 'Close settings',
  'settings.appearance': 'Appearance',
  'settings.appearanceHint': 'Choose a theme for the workspace. Changes apply immediately.',
  'settings.language': 'Language',
  'settings.languageHint': 'Switching the interface language won’t reload the page or lose your draft.',
  'settings.memory': 'Memory',
  'settings.account': 'Account',
  'settings.accountEmail': 'Signed in as',
  'settings.signOut': 'Sign out',

  'mem.explainTitle': 'Memory',
  'mem.what': 'fcloud remembers information that is useful long-term: the work you do, the styles you like, and brands or project names you use often, so you don’t have to repeat them.',
  'mem.notWhat': 'Not remembered: one-off requests, temporary moods, small talk; sensitive data such as ID numbers, phone numbers, bank cards, passwords or keys, and health details is never stored.',
  'mem.switchesAria': 'Memory switches',
  'mem.enabled': 'Generate and use memories',
  'mem.enabledHint': 'When off, new chats won’t remember you or inject existing memories (saved items stay).',
  'mem.search': 'Search past conversations',
  'mem.searchOn': 'Search past conversations by keyword when needed (incognito chats excluded)',
  'mem.searchOff': 'Unavailable while memories are off',
  'mem.listAria': 'Memory entries',
  'mem.empty': 'No memories yet. Say “remember I like dark, minimal styles” in a chat, or let the assistant pick up long-term preferences.',
  'mem.emptyLoading': 'Loading…',
  'mem.deleteAria': 'Delete memory “{content}”',
  'mem.deleteTitle': 'Delete this memory',
  'mem.clear': 'Clear all memories',
  'mem.confirmAria': 'Confirm clearing memories',
  'mem.confirmText': 'This cannot be undone ({n} items)',
  'mem.confirm': 'Clear all',
  'mem.loadFailed': 'Could not load memories. Try again later.',
  'mem.saveFailed': 'Could not save the setting. Try again later.',
  'mem.deleteFailed': 'Could not delete this memory. Try again later.',
  'mem.clearFailed': 'Could not clear memories. Try again later.',
};

const dictionaries: Record<Lang, Record<MessageKey, Message>> = { zh, en };

/** 取一条文案并把 {name} 占位换成变量；函数型文案直接调用。 */
export function translate(lang: Lang, key: MessageKey, vars?: I18nVars): string {
  const value = dictionaries[lang][key];
  if (typeof value === 'function') return value(vars ?? {});
  return value.replace(/\{(\w+)\}/g, (_, name: string) => String(vars?.[name] ?? ''));
}

export interface I18nContextValue {
  lang: Lang;
  setLang: (next: Lang) => void;
  t: (key: MessageKey, vars?: I18nVars) => string;
}

/** 没有 Provider 时默认中文（大量组件单测直接渲染子组件）。 */
const I18nContext = createContext<I18nContextValue>({
  lang: 'zh',
  setLang: () => undefined,
  t: (key, vars) => translate('zh', key, vars),
});

export function I18nProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [lang, setLanguage] = useState<Lang>(readLang);

  useEffect(() => {
    applyLang(lang);
  }, [lang]);

  const setLang = useCallback((next: Lang) => {
    // 先落盘再更新状态：设置页点下去立即生效，刷新后保持
    applyLang(next);
    setLanguage(next);
  }, []);
  const t = useCallback((key: MessageKey, vars?: I18nVars) => translate(lang, key, vars), [lang]);

  return <I18nContext.Provider value={{ lang, setLang, t }}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
