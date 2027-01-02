# 配置与参考

本页记录 `@aiwayds/dsh-superagent` 的全部配置键、界面结构与运行时行为。内容核对自
`src/config.ts`、`src/client.ts`、`cordis.patch.yml` 与 `src/runtime.ts`。

## 界面地图

插件在宿主侧边栏（`sidebar.panellist`）增加 **SuperAgent** 入口，并注册整页面板
（`main` slot）。主面板共六个一级页签：

| 页签 | 内容 |
|---|---|
| 概览 | 需要你处理的卡片（确认仓库、选会话、待回答问题、受阻 Worker、待验收项）、路由/执行中的任务轨道，以及底部输入框。 |
| 来源 | GitHub / GitLab 分段配置页：实例地址、掩码 Token、范围、轮询间隔、label / @提及规则、Test connection、仓库子监控。 |
| 触发 | 需求队列与过滤（全部 / 用户输入 / GitLab Issue / GitHub Issue / 待确认）、需求状态、Router 备注与取消操作。 |
| 评估 | 决策/路由结果日志（`accept` / `attach` / `ignore` / `stop` / `pending`），带过滤。 |
| 执行 | 本地 Track / Issue 列表与选中 Issue 详情：提问卡片、Worker 会话与时间线、Proof 结论、报告摘要、底部输入框。 |
| 设置 | 五个子页签：`来源（GitHub / GitLab）`、`评估与模型`、`执行与沙箱`、`Decision 与遥测`、`通知与部署`。 |

SuperAgent 不注册 slash 命令；所有操作都在侧边栏面板与输入框里完成。

### 输入框

- **概览输入框**：默认收起为单行（占位提示「输入需求（点击展开，支持 / skill 与图片，Enter 提交）…」）；点击或聚焦后展开，按 Esc 或点「收起」回到紧凑单行。展开后可描述需求，并选择工作区 / 仓库、新建空白项目、临时沙箱或多仓（自动创建本地 Track）。支持粘贴 / 拖入 / 选择图片（PNG、JPEG、WebP、GIF；上限跟随宿主 attachment store，默认每消息 8 张、单张 10 MB），以及 `/` 引用 skill。图片经宿主 attachment store 持久化，不会把裸 base64 写进 SuperAgent 状态。
- **Skill 引用**：输入 `/` 打开 skill 选择器（模糊搜索、上下键、Enter 插入、Esc 关闭、多选 chip）。选中的名字以 `/skill-name` 留在需求正文，同时作为 `requestedSkills` 挂到需求卡片；Router、Orchestrator 与 Worker 的提示词会收到「加载并遵循该 skill」的明确指令。面板本身不会执行 skill。
- **Issue 输入框**（执行 → 选中 Track/Issue）：四种模式——`回复会话`（直接发给绑定会话或待回答问题）、`智能对话`（报告已覆盖直接回答，否则派子任务核查）、`仅问报告`（只基于报告与 Proof 回答）、`直接派单`（派发跟进任务并回写 Track 总结）。

## 工作机制

- **Preset**：`cordis.patch.yml` 注入宿主服务与两个 preset——`superagent-router`（只读协调者：`tool-fs` 设 `write: false`、`edit: false`）与 `superagent-worker`（完整编码 Worker；前台 bash / pwsh 超时 5000 ms，方便插话）。
- **Router 工具**：单例 Router 会话挂载 9 个 scoped 工具：`superagent_list_workspaces`、`superagent_list_sessions`、`superagent_list_tickets`、`superagent_create_ticket`、`superagent_attach_ticket`、`superagent_clarify_attach`、`superagent_resolve_request`、`superagent_read_session_status`、`superagent_triage_question`。Router 自身绝不编辑文件。
- **路由规则**：对已有 Ticket 的跟进 / 更新 / 催促 → `superagent_attach_ticket`（直达该 Ticket 的 Worker）；命中多个候选 → `superagent_clarify_attach`；状态闲聊与停止请求 → `superagent_resolve_request`（`stop`）；全新任务 → `superagent_create_ticket` 并由 Ticket 派发 Worker。
- **Worker**：默认开启 `dsh-orchestrator`（`defaultWorkerOrchestrator: true`，组合 `orchestrator`）。默认启用 Git worktree 隔离，位置为 `<repo>/.superagent-worktrees/` 或 `worktreeRoot`；有未提交改动 / 未合并提交的 worktree 会保留。
- **本地 Track**：每个任务锚定在 `<tracksDir>/<TRK-n>/TRACK.md`（默认 `~/.dsh/superagent/tracks`）。界面里的 Issue 把 Track 绑定到主执行会话与澄清消息流。
- **提问队列**：每个被拦截的 `ask_user` 问题先落盘再路由。安全 / 审批 / 计划评审问题带 `hardHumanGate = true`，永远转人工。存在 `dsh-ask-router`（`ctx.askSurfaces`）时，面板作为一个竞答 surface 注册（先答先得，其余标记 `settled_elsewhere`）；否则退回到 `user-questions/request` waterfall。未答问题留存在状态中，重启后标记 `continued`，迟到的答复仍会送达。
- **Decision 层**：默认关闭。支持四个提供方（`opencode-go`、`typesafe`、`openrouter`、`custom`），并兼容 legacy `decisionBackend: small-llm`（宿主 `ctx.llm`）。严格 Fail-Open：关闭、缺 Key、超时或 JSON 非法都不会把异常抛进路由 / 提问流程。

Ticket 状态机、白名单、队列与 PR 认领规则见 [ticket-model.md](./ticket-model.md)。

## 配置键

插件的 Cordis `Config` schema 共 77 个键。界面修改保存到 `<stateDir>/settings.json`，启动时覆盖在 schema 默认值之上。

| 键 | 默认值 | 说明 |
|---|---|---|
| `stateDir` | `~/.dsh/superagent` | 状态目录；只能通过 Cordis 配置设置，持久化设置不会覆盖它。 |
| `maxConcurrentWorkers` | `10` | 全局 Worker 并发槽位（限制 1–64）。 |
| `maxConcurrentRemoteTickets` | `5` | 远端 Ticket 最大同时运行 Worker turn 数（等待判断不占名额；聊天来源不受限；限制 1–64）。 |
| `maxRemoteIntakeQueue` | `50` | 远端 FIFO 排队上限（限制 0–1000）；超出记为 `remote_queue_full` 并拦截。`0` 合法且表示不排队：仅当有空闲运行名额时放行新的远端 Ticket。 |
| `maxRemoteTicketStartsPerHour` | `30` | 远端 Ticket 每小时启动上限（`0` = 不限；限制 0–10000）。 |
| `routerContextAwareAttach` | `true` | 页面上下文感知 attach（方案 A）；关闭后仅显式引用才 attach。 |
| `syncLocalTicketsToRemoteIssue` | `false` | 为聊天来源 Ticket 自动建远端台账 Issue（非完成条件）。 |
| `syncDecisionRequestsToRemote` | `true` | 待决问题同步到关联远端 Issue（不受旧评论通知开关影响）。 |
| `autoCloseRemoteIssueOnComplete` | `false` | Ticket 完成时自动关闭关联远端 Issue。 |
| `defaultWorkerOrchestrator` | `true` | 新 Worker 默认启用 `dsh-orchestrator`。 |
| `defaultOrchestratorCombo` | `orchestrator` | 启用 Orchestrator 时的默认组合。 |
| `defaultWorktreeIsolation` | `true` | 目标是 git 仓库时，新 Worker 默认使用独立 worktree。 |
| `worktreeRoot` | `""` | 统一 worktree 目录；留空则用 `<repo>/.superagent-worktrees/`。 |
| `worktreeRetentionDays` | `14` | worktree 保留天数（1–365）。 |
| `worktreeMaxCount` | `200` | 最大保留 worktree 数（1–2000）。 |
| `routerProvider` | `""` | Router 模型的 Provider（从实时目录选择）。 |
| `routerModel` | `""` | Router 模型 id。 |
| `routerEffort` | `""` | Router 的 Thinking 档位（可选）。 |
| `routerRotateTurns` | `40` | Router 会话轮数达到后轮换（5–200）。 |
| `routerRotateTokens` | `60000` | Router 会话 token 达到后轮换（10,000–500,000）。 |
| `workerProvider` | `""` | Worker 直连 Provider（关闭 Orchestrator 时生效）。 |
| `workerModel` | `""` | Worker 直连模型（关闭 Orchestrator 时生效）。 |
| `workerEffort` | `""` | Worker 的 Thinking 档位（可选）。 |
| `questionPolicy` | `human_only` | `human_only` / `router_triage` / `router_first`：Router 是否可预答非安全问题。 |
| `routerTriageTimeoutMs` | `15000` | Router 预筛超时；超时直接升级人工（2,000–120,000）。 |
| `decisionEnabled` | `false` | Decision 层总开关；关闭时不发起决策模型调用。 |
| `decisionBackend` | `systemone` | `systemone`（默认）或 legacy `small-llm`（宿主 `ctx.llm`）。 |
| `decisionSystemOneProvider` | `native` | legacy System One 提供方（`native` / `go`），读取时映射到 `decisionProvider`。 |
| `decisionProvider` | `opencode-go` | `opencode-go` / `typesafe` / `openrouter` / `custom`。 |
| `decisionBaseUrl` | `""` | 自定义提供方 Base URL（默认 OpenAI 兼容）。 |
| `decisionProtocol` | `systemone` | 自定义提供方协议：`systemone` 或 `openai`。 |
| `decisionModel` | `""` | Decision 模型 id；留空使用提供方预设默认。 |
| `decisionEffort` | `""` | Decision 的 Thinking 档位（可选）。 |
| `decisionTimeoutMs` | `3000` | 单次 Decision 调用超时（500–30,000）。 |
| `decisionSiteIntakeTriage` | `true` | 用 Decision 预筛新需求。 |
| `decisionSiteQuestionTriage` | `true` | 用 Decision 给 Worker 提问分类。 |
| `decisionSiteSessionMatcher` | `false` | 用 Decision 匹配会话。 |
| `decisionSiteDeliveryGate` | `false` | 用 Decision 做交付闸门。 |
| `decisionConfidenceThreshold` | `0.75` | 采信 Decision 答案的最低置信度（0–1）。 |
| `decisionMarginThreshold` | `0.15` | 选项间最小差距（0–1）。 |
| `telemetryEnabled` | `true` | 写入脱敏的按天遥测 NDJSON。 |
| `telemetryRetentionDays` | `30` | 遥测保留天数（1–365）。 |
| `gitlabEnabled` | `false` | 启用 GitLab 来源监控。 |
| `gitlabHost` | `""` | GitLab 地址（gitlab.com 或自建）。 |
| `gitlabAuthMode` | `token` | `token`（保存的 PAT）或 `glab`（glab CLI 登录）。 |
| `gitlabUsername` | `""` | 用于 `@提及` 匹配的 GitLab 用户名。 |
| `gitlabAllowInsecureTls` | `false` | 仅对 GitLab 请求允许不安全 TLS。 |
| `gitlabPollIntervalSec` | `30` | GitLab 轮询间隔秒数（10–600）。 |
| `gitlabPollConcurrency` | `5` | 同一来源内同时轮询的仓库并发数（范围 1–50，默认 5）。 |
| `gitlabWatchIssueCreate` | `true` | 响应新建的 GitLab Issue。 |
| `gitlabWatchIssueComment` | `true` | 响应新的 GitLab Issue 评论。 |
| `gitlabRequireLabelOrMention` | `false` | 仅当命中 label 或 @提及 时触发；设为 true 时真正生效并持久化到 `<stateDir>/settings.json`，对后续轮询生效。 |
| `gitlabAllowedAccounts` | `['muse']` | 受信任账号白名单（条件一）；仓库本人自动内置。 |
| `gitlabIssueLabels` | `superagent` | 触发用的 label（逗号分隔）。 |
| `gitlabGroupScope` | `""` | 仓库发现的可选群组范围。 |
| `githubEnabled` | `false` | 启用 GitHub 来源监控。 |
| `githubHost` | `https://github.com` | GitHub 地址（github.com 或 Enterprise）。 |
| `githubUsername` | `""` | 用于 `@提及` 匹配的 GitHub 用户名。 |
| `githubScope` | `""` | 仓库发现的可选 owner / 组织范围。 |
| `githubAllowInsecureTls` | `false` | 仅对 GitHub 请求允许不安全 TLS。 |
| `githubPollIntervalSec` | `30` | GitHub 轮询间隔秒数（10–600）。 |
| `githubPollConcurrency` | `5` | 同一来源内同时轮询的仓库并发数（范围 1–50，默认 5）。 |
| `githubWatchIssueCreate` | `true` | 响应新建的 GitHub Issue。 |
| `githubWatchIssueComment` | `true` | 响应新的 GitHub Issue 评论。 |
| `githubWatchPrCreate` | `true` | 响应新建的 GitHub PR。 |
| `githubPrLabel` | `superagent` | 自建 PR 使用的静态 label。 |
| `githubRequireLabelOrMention` | `false` | 仅当命中 label 或 @提及 时触发；设为 true 时真正生效并持久化到 `<stateDir>/settings.json`，对后续轮询生效。 |
| `githubAllowedAccounts` | `['muse']` | 受信任账号白名单（条件一）；仓库本人自动内置。 |
| `githubIssueLabels` | `superagent` | 触发用的 label（逗号分隔）。 |
| `newProjectRoot` | `~/workspace/projects` | 新建空白项目（git init）的根目录。 |
| `scratchRoot` | `~/.dsh/superagent/scratch` | 临时非 git 沙箱根目录。 |
| `tracksDir` | `~/.dsh/superagent/tracks` | 本地 Track 目录（`TRK-n/TRACK.md`）。 |
| `scratchRetentionDays` | `7` | 临时沙箱自动保留天数（1–90）。 |
| `prepareCommand` | `cd "$DSH_SUPERAGENT_DIR" && echo "mode=$DSH_SUPERAGENT_MODE ticket=$DSH_SUPERAGENT_TICKET"` | 保存的 shell 片段；当前运行时不执行它。 |
| `notifyScope` | `with_done` | `attention_only` / `with_done` / `mute`。 |
| `notifyDesktop` | `true` | 已授权且范围含完成时，弹出系统通知。 |
| `notifyGitlabComment` | `true` | 完成后回评 GitLab Issue。 |
| `notifyGitHubComment` | `true` | 完成后回评 GitHub Issue。 |
| `notifyFeishuPush` | `false` | 预留开关；当前运行时没有飞书推送实现。 |

## 状态目录布局

以下路径相对 `stateDir`：

- `state.json`：原子持久化状态（需求、会话、提问、Track、仓库、worktree、评估、完成记录）。
- `settings.json`：界面保存的设置（不含密钥）。
- `decision-keys.json`：Decision API Key，权限 0600；界面只显示掩码。
- `github-token.secret`、`gitlab-token.secret`：Personal Access Token，0600。
- `telemetry/events-YYYY-MM-DD.jsonl`：脱敏的按天遥测（密钥替换为 `[REDACTED]`，限制长度）。
- `tracks/<TRK-n>/TRACK.md`：本地 Track Markdown。
- `scratch/`：临时沙箱目录。
- 会话报告与 QA 记录同样落在 `stateDir` 下（路径由 ticket key 派生）。

## 来源：GitHub 与 GitLab

- 两个提供方共用同一套界面：分段切换、实例地址（github.com / Enterprise、gitlab.com / 自建）、掩码 Token、owner / 群组范围、轮询开关与间隔、label / @提及 过滤（Require label or mention）、Test connection 与内联状态。
- 轮询读取未关闭 Issue 与评论，通过 `BOT_MARKER` 与机器人用户判断跳过自身回声，并按提供方记录已读 note id。GitHub 触发的需求文本带 `[GitHub ...]` 前缀，GitLab 带 `[GitLab ...]`。
- 仓库子监控：发现或手动添加后，每个仓库可单独启停、手动轮询（`全部轮询`），并显示正常 / 异常状态。
- GitLab 额外支持 `glab` CLI 认证：检测状态、一键安装并通过 CLI 登录。GitHub 使用保存的 PAT。
- 错误消息会抹掉 Token；允许不安全 TLS 只作用于单次请求，不会全局放开。

## Decision 层

- 提供方与默认预设：`opencode go`（`jev-1.14`，SystemOne）、`TypeSafe`（`jev-1.13.0`，SystemOne）、`openrouter`（`typesafe/jev-1.13`，SystemOne）、`自定义`（默认 OpenAI 兼容，可选 SystemOne 协议）。
- API Key 可来自保存的密钥文件（0600）、环境变量（`OPENCODE_GO_API_KEY` / `TYPESAFE_API_KEY` / `OPENROUTER_API_KEY`）、DSH 凭据或 macOS 钥匙串。界面只显示掩码，不回显明文。
- 设置与密钥分开保存：`<stateDir>/settings.json` 与 `<stateDir>/decision-keys.json`。
- Fail-Open：关闭或调用失败 / 超时 / JSON 非法时，流程继续走正常 LLM / 人工路径。遥测清理与 worktree GC 仍按各自定时器运行，所以「关闭」指不发起决策模型调用，不代表没有任何本地活动。

## 遥测与通知

- 遥测写入前先脱敏并限制长度。`Decision 与遥测` 设置页可刷新 7 天的注意力 / 执行指标并导出 JSONL（RPC 也支持 CSV）。
- 完成通知：`notifyScope` 为 `with_done`（注意力卡片为 `attention_only`）且 `notifyDesktop` 开启时，浏览器在已授权的情况下弹出系统通知。对应开关开启且来源已配置时，会回到 GitHub / GitLab Issue 评论。飞书推送在当前版本尚未接入。

## 开发

```bash
npm ci
npm run check   # tsc --noEmit
npm run build   # tsc + client bundle check
npm test        # 单元与集成测试
npm run smoke   # 宿主 scratch 启动冒烟
```

以上命令都不会改版本号或发布。
