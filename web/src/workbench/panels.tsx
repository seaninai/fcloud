// 工作台的展示组件（#36）：照 FinalCheck 桌面端还原。设计稿 docs/design/workbench-prototype.html。
//
// 2.9.0 起这个文件只做「统一出口」：实现按职责拆到 ./panels/ 下的小模块，
// 对外导出的符号与拆分前完全一致，调用方继续 `from './panels.js'` 即可。
// 拆分规则见各子模块首行注释；纯结构拆分，零行为变更。

export { taskTypeNames, taskTypeName, statusName, conversationName, TypeIcon, LogoMark, fmtDuration, relTime, KindIcon } from './panels/base.js';
export { RenameDialog, conversationGroup, SessionList, type ConversationGroup } from './panels/session-list.js';
export { MemorySources, AskChoices, AssistantText, UserBubble } from './panels/chat-message.js';
export { TurnThought, ChatTurnTimeline, shortError, type ChatThought } from './panels/timeline.js';
export { AssistantTurn, type TurnProps } from './panels/turn.js';
export {
  deliveredFiles, bundleFile, formatBytes, officePreviewUrl, FailedChecks,
  isPptxUrl, slideFilesFromUrl, ArtifactCard, type CheckItem, type Verification,
} from './panels/artifact.js';
export { EmptyState } from './panels/empty-state.js';
export { TemplatePicker } from './panels/template-picker.js';
export { Composer } from './panels/composer.js';
export { previewPdfUrl, PreviewPanel, type PreviewItem } from './panels/preview-panel.js';
