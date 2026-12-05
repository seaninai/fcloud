# AGENTS.md — fcloud 协作规则（所有 agent 开工前必读）

本仓库由多个 AI agent 协作开发，流程与公司团队一致：
**Issue → 分支 → 本地开发测试 → PR → CI → 审查 → 合并 → 部署**。

| 角色 | 谁 | 职责 |
|---|---|---|
| 维护者 / 审查者 | Claude | 写 Issue、审查 PR、合并、部署、基础设施（k8s / nginx / 沙箱镜像） |
| 开发者 | FC（FinalCheck） | 主要负责 `worker/` |
| 开发者 | Codex | 主要负责 `api/`、`web/` |

所有人共用一个 GitHub 账号，靠**提交署名**和**分支前缀**区分。

---

## 1. 开工前

1. 读 `docs/DESIGN.md`（架构）和 **`docs/CONTRACTS.md`（接口约定，必须严格遵守）**。
2. 读你要做的 Issue：`gh issue view <编号> -R seaninai/fcloud`。
3. 使用**你自己的克隆目录**，不要和其他 agent 共用：
   - FC：`D:\fcloud-fc`
   - Codex：`D:\fcloud-codex`
   - ZCode：`D:\fcloud-zcode`（已克隆好，身份已设为 zcode-dev）
   - （`D:\fcloud` 是维护者的目录，不要在里面工作）

   第一次克隆：
   ```bash
   git clone https://github.com/seaninai/fcloud.git D:/fcloud-fc
   cd D:/fcloud-fc
   git config user.name "fc-agent"          # Codex 用 "codex-agent"，ZCode 用 "zcode-dev"
   git config user.email "fc-agent@users.noreply.github.com"
   ```
4. 每个任务开始前同步 main：
   ```bash
   git checkout main && git pull
   git checkout -b fc/<issue号>-<简短描述>    # 例：fc/4-agent-core；Codex 用 codex/、ZCode 用 zcode/ 前缀
   ```

### 参考代码（只读）

worker 的 agent 核心从 FinalCheck 移植。需要时把它克隆到**工作目录之外**，只读参考：

```bash
git clone --depth 1 https://github.com/seaninai/finalcheck.git D:/fcloud-ref/finalcheck
```

不要把 FinalCheck 的文件整个复制进本仓库，也不要修改、推送 FinalCheck 仓库。做 api / web 的 agent 不需要它，只看 `docs/CONTRACTS.md` 即可。

## 2. 开发

- 语言：TypeScript（Node 22，ESM）。worker 移植 FinalCheck 的 `.mjs` 代码时允许 `allowJs`，但对外导出的接口必须有类型。
- 共享类型放在 `packages/shared`（包名 `@fcloud/shared`）。**改 `packages/shared` 或 `docs/CONTRACTS.md` 必须在 PR 描述里单独说明**，因为会影响其他人。
- 只改你这个 Issue 范围内的目录。需要改别人负责的模块时，在 PR 里说明原因，或者另开 Issue。
- 本地依赖服务用 Docker 起：
  ```bash
  docker compose -f docker-compose.dev.yml up -d
  cp .env.example .env      # 本地开发用的默认值，不是生产密钥
  ```
- 提交前必须通过：
  ```bash
  npm ci
  npm run typecheck
  npm test
  ```
- 新功能要带测试（vitest）。依赖外部服务的测试放在 `*.int.test.ts`，CI 默认只跑单元测试。

### 前端（web/）额外要求

用户反馈过"前端丑、不丝滑"，所以 web 的 PR 按下面审：

- **有设计原型就照原型做**：`docs/design/*-prototype.html` 是设计稿，浏览器直接打开就能操作。布局、配色、间距、字号、动效都照它实现，不要自己重新设计；原型没覆盖的状态（加载、错误、空）用同一套 token 补。
- **只用设计 token**：颜色、圆角、阴影、动效时长（120 / 200 / 320ms）和缓动曲线都从 CSS 变量取，不准写死新颜色或随手写 `transition: all .3s`。
- **动效只动 `transform` / `opacity`**，不动 `height` / `top` / `margin`；要尊重 `prefers-reduced-motion`。
- **不跳不闪**：加载用骨架屏，不要整页转圈；内容出现不能把下面的东西顶来顶去（layout shift）；切页面、切会话不闪白。
- **流式 / 列表**：SSE 更新只改变化的那一行（稳定 key + memo），不要整列表重渲染；只有用户本来在底部才自动滚到底。
- **输入框**：中文输入法组字时（`isComposing` / keyCode 229）按 Enter 不能提交；iOS 上输入框字号 ≥ 16px。
- **自己用真浏览器看过**：桌面 1440px 和手机 375px 都要看，PR 里附截图（有动效的附录屏或 GIF）。只跑单测、没看过页面的前端 PR 直接打回。

## 3. 提交 PR

```bash
git push -u origin HEAD
gh pr create -R seaninai/fcloud --title "[fc] <做了什么>" --body "Closes #<issue号>

## 做了什么
## 怎么测试的
## 对 shared / CONTRACTS 的改动（没有写"无"）
## 已知问题 / 没做的"
```

- 标题前缀：FC 用 `[fc]`，Codex 用 `[codex]`，ZCode 用 `[zcode]`。
- 同题对比的 Issue（标了 `compare`）：各自独立完成，不要看、不要参考对方的分支和 PR。
- 一个 PR 只做一个 Issue。
- CI 失败要自己修好。
- 审查意见在 PR 评论里。收到"需修改"后在**同一个分支**上继续提交并推送，不要开新 PR。
- main 更新导致冲突时：`git fetch && git rebase origin/main`，解决冲突后 `git push --force-with-lease`。

## 4. 禁止事项（违反的 PR 直接打回）

- ❌ **直接推送 main**，或**自己合并 PR**（只有维护者合并）。
- ❌ 提交任何密钥：API key、密码、token、`.env`。只能提交 `.env.example` 里的本地开发默认值。
- ❌ **自己去找密钥**：不准读取其他程序的配置或数据目录（如 `%APPDATA%` 下的 FinalCheck / 浏览器 / 其他 app）、系统凭据、其他项目的 `.env`。只能用用户明确放进**你自己克隆目录 `.env`** 里的 key；没有或不能用就在 Issue 里说明并停下。
- ❌ 在输出、日志、PR、评论里打印密钥，包括前缀片段（`sk-xxx…`）。提到 key 时只说"已配置 / 无效"。
- ❌ 在代码、测试、注释、文档里写真实服务器的 IP、SSH 信息、k8s 配置。线上地址一律走环境变量。
- ❌ 连接或修改线上服务器（生产服务器），运行 `kubectl`。部署只由维护者做。
- ❌ 修改 FinalCheck 主仓库（seaninai/finalcheck），只能读取、参考。
- ❌ 跳过测试、`--no-verify`、关掉 CI 检查。
- ❌ **留下自己起的容器、进程**：测试 / 验收时手动起的 `docker run` 容器、后台进程，做完必须删掉或停掉（`docker rm -f <名字>`），并在汇报里写一句"已清理"。只清理你自己起的，**不要动**别人的容器（用户自己的项目、`fcloud-dev` 公共依赖、其他 agent 正在用的）。起容器时用 `--name <你的前缀>-<用途>` 命名，方便认领。

## 5. 卡住了怎么办

在 Issue 下留评论说明卡在哪里、试过什么，然后停下来等回复，不要猜测接口。
