# 端到端测试（`web/e2e/`，issue #41）

Playwright 跑真实链路：**真 api + 真 worker + 真 MySQL / Redis / RabbitMQ / S3**，
只有大模型换成脚本化的假模型。桌面 1440 与手机 390 跑同一份 spec。

## 跑一次

```bash
npm ci
npx playwright install chromium      # 首次
npm run -w web e2e                   # 起栈 → 跑全部 → 停栈
npm run -w web e2e -- --project=desktop   # 只跑桌面
```

栈全部由 `web/e2e/stack.ts` 的 `globalSetup` / `globalTeardown` 包办：
起 compose → 建表（跑 `api/src/migrate.ts`）→ 播种邀请码 → 起 api / worker / vite →
等就绪（api `/readyz`、RabbitMQ 上有消费者、vite 页面可访问）→ 跑用例 → 全部停掉。

## 覆盖的步骤

一条用例走完 issue 列出的全链路：

注册（邀请码）→ 登出 → 登录 → 进 `/app` → 新建会话 → 发一句话 →
**用户消息立即出现（此时任务仍在运行）** → SSE 步骤行出现 → 完成出成果卡 →
打开预览 → 第二轮追问 → 停止运行中的任务 → 登出。

第二条用例验证刷新后登录态（HttpOnly cookie）与会话列表仍在。

两条用例都在 `desktop`（1440×900）与 `mobile`（390×844）两个 project 下执行。

## 假模型

`worker/src/llm/fake.ts`：零随机，按「最后一条 user 消息之后的 assistant 回合数」决定行为。

| 回合 | 行为 |
|---|---|
| 第 1 轮 | `write_file /workspace/dist/index.html`（lifecycle 要求必须有 index.html） |
| 第 2 轮 | `exec ls -la dist` |
| 第 3 轮 | 纯文本收尾 |
| prompt 含 `slow` / `慢` | 每轮 `exec sleep 1`，用于「停止运行中的任务」 |

每轮固定延迟 800ms（`FAKE_LLM_DELAY_MS`）：让「运行中」在浏览器里可观测。

## 安全边界：假模型不可能在生产生效

`resolveLlmProvider`（`worker/src/llm/provider.ts`）的准入是白名单：

- 只有 `NODE_ENV=test` **且** `LLM_PROVIDER=fake` 才返回 fake provider；
- `NODE_ENV` 是 `production` / `development` / 未设置 → `loadConfig` 直接抛错，worker 启动失败；
- `LLM_PROVIDER` 拼错（如 `faek`）→ 抛错，**不静默回退真实模型**；
- 假模型不需要 `LLM_BASE_URL` / `LLM_API_KEY`（不访问网络），`checkLlmConfig` 认 fake。

单元测试在 `worker/src/llm/fake.test.ts`（覆盖上述矩阵 + 取消时能立刻中断）。

## 隔离（关键）

e2e 用**独立**的 compose project `fcloud-e2e`（`web/e2e/docker-compose.e2e.yml`），
不和 `docker-compose.dev.yml` 共用任何东西：

| 资源 | dev 栈 | e2e |
|---|---|---|
| MySQL | `127.0.0.1:3306/fcloud` | `127.0.0.1:13306/fcloud_e2e` |
| Redis | 6379 | 16379 |
| RabbitMQ | 5672 | 15673（**独立 broker**，否则两个 worker 会抢 `fcloud.tasks` 的消息） |
| S3 / files | 9000 / 8088 | 19000 / 18088 |
| api / vite | 8000 / 5173 | 18000 / 15173 |
| 沙箱容器名前缀 | `fcloud-sandbox-*` | `fcloud-e2e-sandbox-*`（结束时只删这个前缀） |

所以 e2e 可以和开发栈同时跑。容器凭据每次运行随机生成，写到 `web/e2e/.runtime/compose.env`
（已 gitignore），不提交、不复用。

## 选择器约定

**只用 role / label / 文本**，不依赖 class / id / `data-testid`——
维护者重写 UI 时测试应当基本不用改。所有文案选择器集中在 `web/e2e/selectors.ts`，
spec 里只引用常量；UI 改了就只改这一个文件。

断言只等**可观测信号**（按钮出现、文案变化、网络响应），没有固定 `waitForTimeout`。

## 失败留证

`trace: retain-on-failure`、`screenshot: only-on-failure`、`video: retain-on-failure`，
产物在 `web/test-results/`（已 gitignore）。CI 失败时作为 artifact 上传，保留 7 天。

```bash
npx playwright show-trace web/test-results/<用例目录>/trace.zip
```

## CI

`.github/workflows/ci.yml` 的 `e2e` job：`playwright install --with-deps chromium` →
预拉镜像 → `npm run -w web e2e` → 失败时上传 trace。不注入任何 LLM 密钥。

## 调试

```bash
# 保留栈，反复跑 spec（改选择器时最省时间）
E2E_REUSE=1 npm run -w web e2e
# 需要手工牵栈时：
cd web && node --import tsx --input-type=module -e "import('./e2e/stack.ts').then(m => m.startStack())"
# 停掉：
cd web && node --import tsx --input-type=module -e "import('./e2e/stack.ts').then(m => m.stopStack())"
```

## 已知限制

- **沙箱镜像用仓库的 `sandbox/Dockerfile`**（含 chromium / ffmpeg / 中文字体），
  `stack.ts` 会在起栈前按需构建为 `fcloud-sandbox-e2e:latest`（首次约 1~2 分钟）。
  为什么不能用 slim：worker 的 verifying 阶段（#40）要在沙箱里起 chromium 做真实浏览器验收，
  slim 没有 chromium，验收会失败、成果卡变成「验收脚本执行失败」——那测的就不是线上路径了。
- 预览面板只断言 iframe 出现，不读 iframe 内部内容（跨源、指向本地 files nginx）。
- 删除会话、管理员页面、邀请码管理不在本套 e2e 范围内（issue #41 没要求）。
