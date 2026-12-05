// worker 入口。队列消费与任务生命周期在 issue #5；这里导出 agent 核心，供 run-once / 后续 worker 主进程使用。
export { runAgent, listArtifactFiles, type RunAgentOptions, type RunAgentResult, type StopReason } from './agent/loop.js';
export { SITE_SYSTEM_PROMPT, systemPromptForTask } from './agent/prompts.js';
export { compactZone, microcompact, estimateMessagesTokens, compactThreshold } from './agent/compact.js';
export { createOpenAICompatClient, chatCompletionsUrl } from './llm/openai.js';
export type { ChatMessage, LLMClient, LLMRequest, LLMResult, ToolCall } from './llm/types.js';
export { AGENT_TOOLS, TOOL_SCHEMAS, findTool, type AgentTool, type ToolResult } from './tools/index.js';
export {
  DockerSandboxDriver,
  DockerSandbox,
  K8sSandboxDriver,
  K8sSandbox,
  createSandboxDriverFromEnv,
  type WorkerSandboxDriver,
} from './sandbox/index.js';
export { resolveWorkspacePath, PathEscapeError, WORKSPACE } from './sandbox/paths.js';
export { loadConfig, checkLlmConfig, type WorkerConfig } from './config.js';
