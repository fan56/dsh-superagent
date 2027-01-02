# Ticket 模型（v0.3.26+）

SuperAgent 以 **Ticket** 为唯一工作单元，代替旧的「Track + Session 双轨 + 关系型 label」模型。本文记录领域规则、持久状态与派生阶段、以及实现中的安全边界；配置键见 [configuration.zh-CN.md](./configuration.zh-CN.md)。

## 1. 核心概念

| 概念 | 说明 |
|---|---|
| Request | 一次输入（聊天或远端 Issue/PR 评论）。先落库，`routingStatus` 独立记录路由进度。 |
| Ticket | 本地工作单元，公开 ID 为 `T-n`；旧 `TRK-n` 保存在 `legacyTrackIds` 作为兼容别名。`status` 只有 `open` / `ended`。 |
| Assignment | Ticket 与一个 Worker 会话的绑定；一个 Ticket 可多次派发、多个 Assignment，每个 Assignment 可带 `report`。 |
| Thread | 远端订阅关系（provider + host + repo + number + kind），`mode` 为 `own` / `incoming` / `context`。origin Thread 不可退订；`context` 只收上下文、不参与归属与回复。 |
| Input | 投递给 Ticket Worker 的真实输入记录（`authorRole`、`trustedHumanInstruction`、`context`、`deliveredTo`）。 |
| ownPrs | 本 Ticket 产出的 PR/MR，**只**能由 `claimPull`（`src/claim-pull.ts`）写入：API 快照 + 仓库范围 + 隐藏 ticket marker / 分支锚点 + 作者与跨 Ticket 独占校验。字段含 `headSha` / `state` / `draft` / `mergeable` / `ciState`。 |
| lastReport | Worker 结构化汇报：`progress \| waiting \| ready \| blocked \| failed \| dropped`；可带 `evidence` 与 `evidenceHeadShas`（汇报时各 ownPr 的 head）。 |
| mergeAuthorization | 持久化的用户合并/发布授权：`scope`（`merge` 或 `merge_and_release`）、`targetPrs`、`consumedPrs`、`grantedBy`、`grantedAt`、`quote`、`authorizedHeadShas`、`releaseProgress`。 |
| queueReason | 远端排队未启动的原因：`remote_quota`（并发或小时配额满，重新入队）或 `start_failed`（Worker 启动失败）。 |

**编号**：新建一律 `T-n`；分支 `sa/t-n-<slug>`；PR/Issue 正文带隐藏 marker `<!-- dsh-superagent:ticket=T-n -->` 和 `dsh-superagent:msg=…` / `ask=…` / `status-card`。

## 2. 持久状态与派生阶段

`TicketRecord` 只持久化两个状态字段：

| 字段 | 取值 | 说明 |
|---|---|---|
| `status` | `open` \| `ended` | 唯一持久状态；不存在 `waiting_user` / `ready` / `merging` / `completed` 等状态值。 |
| `ended` | `{ at, by: 'user' \| 'system', outcome, reason? }` | 仅 `status === 'ended'` 时存在。`outcome` 类型为 `completed \| merged \| closed \| dropped \| stopped \| failed`。 |

运行时当前写入的 ended 组合：

| 触发 | `by` | `outcome` |
|---|---|---|
| 用户停止 Worker（`stopSession` → `stopTicket`） | `user` | `stopped` |
| Worker `report(dropped)` | `system` | `dropped` |
| Worker `report(ready)` 且 ownPrs 非空且全部 `merged` / `closed` | `system` | 全部 merged 为 `merged`，否则 `closed` |
| 旧 Track 迁移：Track 为 `done` 且无未决 issue、无 open ownPr | `system` | `completed` |

（`failed` 仅在类型中保留，当前运行时没有写入路径；`finishSession` 只结束 Worker 会话，不会结束 Ticket。）

**派生阶段** `TicketStage` 不落盘，由 `deriveTicketStage(ticket, ctx)`（`src/tickets.ts`）按以下优先级计算，并随 `runtime.snapshot()` 的每个 Ticket 以 `stage` 字段输出（客户端一律用它渲染阶段/色调）：

| 顺序 | 条件 | `stage` |
|---|---|---|
| 1 | `ticket.status === 'ended'` | `idle` |
| 2 | Ticket 的 Worker 会话存在未决 question（`queued` / `triaging` / `pending_human`） | `ask_user` |
| 3 | 最新 report（优先 `lastReport`，否则最新 `assignment.report`）的 state 为 `blocked` 或 `failed` | `blocked-failed` |
| 4 | 远端队列中有该 Ticket，或 Worker 槽位排队（session `queued`），或 `ticket.queueReason` 存在 | `queued` |
| 5 | 最新 report 的 state 为 `ready` | `review` |
| 6 | Worker 会话处于 `running` / `starting` | `working` |
| 7 | 其他 | `idle` |

要点：

- `progress` / `waiting` 是 report 结果，不产生独立阶段；Worker 回合结束后通常回落 `idle`（除非命中更高优先级）。
- `ask_user` 只来自未决 question 记录，不来自 report 的 `waiting` 文案。
- 已结束 Ticket 的派生阶段是 `idle`；`status` 仅用于显示 open / ended（面板另有「已结束」标签展示 outcome）。
- 阶段只是展示与排序依据，不参与权限、合并或恢复判定。

## 3. 事件 → 动作 → 结果

| 事件 | 动作 | 结果（`status` / `stage`） |
|---|---|---|
| 聊天请求经 Router `superagent_create_ticket`（或聊天受信任请求） | 建 Ticket（`open`），`startTicketWorker` 派发 Worker；聊天来源不占远端配额 | `open` / `working`（派发前为 `idle`） |
| 远端 Issue/PR 通过准入 | 建 Ticket（`remoteSource`），`enqueueRemoteTicket`：有空闲远端名额且小时速率允许则立即 `startTicketWorker`，否则入 FIFO 队列 | `open` / `working` 或 `queued`（`queueReason=remote_quota`） |
| 远端队列已满（`admitsNew()` 为 false） | 记 filtered `remote_queue_full`，不建 Ticket、零 LLM；面板「已过滤的触发」可放行 | 无 Ticket |
| 远端队列 drain 到该 Ticket | `startTicketWorker`；全局 Worker 槽满时回滚 pending 会话、释放远端 hold 并放回队首、`queueReason=remote_quota`；派发硬失败时回滚会话、`queueReason=start_failed` | `open` / `working` 或 `queued` |
| Worker `ask_user`（question 入队） | 未决 question 使 `openQuestions > 0`；受信可公开时镜像 ask 评论；turn 结束/idle 时**释放远端运行名额**（等待人不占名额） | `ask_user`；回答（`ticket/reply` / 面板作答）后转 `working` |
| Worker `report(progress)` | 记录 `lastReport`；按 `report.prs` 走 `claimPull` 认领；`progress` 不释放远端名额（同一 turn 仍在执行） | `working`（会话结束后按优先级回落） |
| Worker `report(waiting)` | 记录 `lastReport`；释放远端名额 | 无未决 question 时回落 `idle` |
| Worker `report(ready)` 且 ownPrs 为空或不全部 merged/closed | 记录 `lastReport`；写 ask/状态卡；释放远端名额；**不会自动合并**（需持久授权并由受控流程执行） | `review` |
| Worker `report(ready)` 且 ownPrs 非空且全部 merged/closed | 结束 Ticket（`autoCloseRemoteIssueOnComplete` 时再排期关闭远端 Issue） | `ended`（system / `merged` 或 `closed`）/ `idle` |
| Worker `report(blocked \| failed)` | 记录 `lastReport`；写 ask/状态卡；通知 Worker；释放远端名额 | `blocked-failed` |
| Worker `report(dropped)` | 结束 Ticket | `ended`（system / `dropped`）/ `idle` |
| 用户停止 Worker（`stopSession`） | `stopTicket`：结束 Ticket、关闭未结束 Assignment、删除未被消费的 `mergeAuthorization`、释放运行名额并移出队列 | `ended`（user / `stopped`）/ `idle` |
| 已结束 Ticket 收到可信回复 | 仅显式「继续/恢复」才重新打开（`status=open`，删除 `ended`）并派发/续接 Worker；普通评论只记录 | `open` → `working`，否则忽略 |
| 已结束 Ticket 收到非可信评论 | 仅记录 untrusted 输入；不 resume、不回答 ask、不解锁 `writeAccess` | 不变 |
| 受信任作者 / 本人 / 白名单转达的评论（直达 Worker，不经 Router） | 有未决 ask → 作为答案提交并原地更新 ask 评论；否则 steer / attach / 必要时新建 Assignment | `working`（或答题后继续） |
| 非白名单 bot / 陌生人评论 | 只作 untrusted 输入归档；不回答 ask、不解锁 `writeAccess`、不 resume | 不变 |
| 明确的合并/发布指令（可信文本、面板 `ticket/merge-authorize`、`ticket/merge-request`、Worker `superagent_request_merge`） | 持久化或复用授权，`processMergeAuthorization` 受控执行（见 §7） | 成功 → 记录 `consumedPrs`，按 scope 决定是否 release；拒绝 → 授权保留、停在 `review`、写状态卡并通知 Worker |
| 合并成功且 `scope=merge_and_release` | `releaseMergedPull`：仅 `stateDir` 受控模拟路径 bump+tag/Release；真实 workspace fail-closed blocked | 合并保持已消费，`releaseProgress` 记录进度 |
| 外部已合并的 ownPr（provider 返回 merged） | 下次 `processMergeAuthorization` 只 consume，不再 merge | 记录消费与里程碑 |
| 任意未结束 Ticket 的 origin Issue 被关闭 | 不自动结束 Ticket | 不变 |

## 4. Request 路由（零 LLM 入口 + 异步泵）

- `submitRequest` 只做校验、附件/技能解析、持久化 Request 并立即返回，**不 await 任何 LLM**；`pollGitHubNow` / `pollGitLabNow` 也只做确定性落库/入队，<50ms 返回。
- L0 直达（不经 Router）：`targetTicketId`、正文显式 `#T-n`、`targetTrackId`、`#TRK-n`（经 `legacyTrackIds`）、旧 session 锚点。直达调用 `deliverToTicket`（trusted）。
- 其余进 `RouterPump`：一个批次一次只发一批；同一来源 Thread 的待路由 Request 合并为一批；Router 忙时不重复插话；重启时 `routingStatus=routing` 且无 disposition 的 Request 回到 `queued`。
- Router Prompt 携带：`contextTicket`（仅 `routerContextAwareAttach=true` 且面板传入时）、`referencedTickets`、`relatedTickets`、`sourceEvent`、`requestedSkills`/图片、以及 handback 排除提示（见 §5）。
- Router 动作：`superagent_list_tickets` / `superagent_create_ticket` / `superagent_attach_ticket` / `superagent_resolve_request`（`ignore` 或显式 `stop`）；按 `requestId` 幂等，重放不重复建 Ticket / Worker。Router 不再有 `superagent_attach_session`，跟进一律走 Ticket。
- 方案 A：打开某 Ticket 时面板传 `contextTicketId`；延续语义优先 attach 到 context，明显无关的新需求仍 create。无上下文时仅显式引用才 attach，不确定时保守新建。`routerContextAwareAttach` 默认 `true`。

## 5. 订阅扇出、context、Handback 与 Ticket 内讨论

- 每个 Ticket 维护 `threads[]`（origin + 订阅）。新远端评论先按 `provider:noteId` 对每个 Ticket 去重（`consumedCommentIds`），再对正式订阅者（`own` / `incoming`）**逐个扇出**：受信任评论直达该 Ticket Worker（未答 ask → 作答；否则 Input / steer / 必要时新 Assignment），不走 Router；非受信任只记录 untrusted 输入。
- `context` 订阅只读：只把评论写入 `inputs`（`context: true`、`trustedHumanInstruction: false`），**不**投递 Worker、不标记消费、不解锁 `writeAccess`、不 resume，也不参与 Ticket 归属或 remote own 判定。
- Worker 可用 `superagent_handback_input` 把误挂的消息交回 Router：记录 `handbacks[{ticketId, reason, at}]`、清空 `ticketId`、置 `disposition=pending` / `routingStatus=queued` 并重新入泵；Router Prompt 收到 `handbackFromTicket` / `handbackReason`，明确**禁止 attach 回刚交回的 Ticket**，只能挂到别的 Ticket 或新建。
- Worker 可用 `superagent_unsubscribe_thread` 退订非 origin Thread（origin 不可退订）。
- 用户 stop 后普通评论不会自动 resume；仅显式「继续/恢复」才重新打开并派发。
- 每个 Ticket 可同时拥有多个 PR（多仓/多 PR）；ownPrs 未全部合并/关闭前 `report(ready)` 停在 `review`，不视为完成。`Closes #N` 默认不用，用 `Refs #N` + ticket marker。

### 5.1 问询原地升级（方案 A）与 Ticket 内并行子 Session

- **原地升级（不回 Router、不建第 2 个 Ticket）**：问询类 Ticket（`kindHint='inquiry'` / `writeAccess=false`）在用户点击面板「允许写入 / 转为执行」（`ticket/enable-execution`）或经 `ticket/reply` 发送明确执行指令（如「改一下」「落地」「做一个 change」「新开一个 PR」等）时，原地解锁 `writeAccess=true` 并把 `kindHint` 升为 `execution`，同时向 Lead 会话注入写权限解锁提示、PR 分支/marker 规范与 `superagent_spawn_session` 指导。
- **主/子 Session 并行（1 Ticket → 1 Lead + N Workers）**：
  - 仅 **Lead 会话**（`role='lead'`）且 `writeAccess=true` 时可调用受控工具 `superagent_spawn_session({ repo, title, mandate })`（或面板 `ticket/spawn-session`），面向**任意监控仓库 / 已配置工作区**拆分并行子会话（自动将目标仓库加入 `ticket.repos` / `ticket.repoScopes` 以便 `claimPull` 认领 PR）；子会话（`role='worker'`）禁止递归拆分。
  - 每个实际启动的子会话都拥有独立 `Assignment`、独立 git worktree（`sa/t-n-<slug>-<suffix>`）与完整 `bindWorkerTools` 守卫。
  - 并发与排队上限可在设置中配置：默认 `maxConcurrentSessionsPerTicket=4`（1–32）、`maxQueuedSessionsPerTicket=100`（0–1000）。超过并发上限的子会话进入惰性 FIFO 队列（占位 `qws_*`，获取槽位时才真正创建 worktree 与宿主会话），超过排队上限返回 `ticket_session_queue_full`。
  - 停止单个子会话不会结束整个 Ticket；停止 Lead 会话或调用 `stopTicket` 会一并中止该 Ticket 下所有活跃/排队子会话。
  - 子会话调用 `superagent_report` 时认领 PR 到同一个 `ticket.ownPrs[]` 并通知 Lead 会话；仍有活跃或排队会话时不会过早把 Ticket 置为 `review` 或自动结束。

## 6. 远端准入：两条件白名单 + 队列

- **受信任（`trustedHumanInstruction`）** = 账号命中白名单（`githubAllowedAccounts` / `gitlabAllowedAccounts`，默认 `muse`；仓库 owner login 视为本人）**且** 命中受信任来源 label（`githubTrustedLabels` / `gitlabTrustedLabels`，默认 `muse`）或处理标识 label（`githubIssueLabels` / `gitlabIssueLabels`，默认 `superagent`）或该 Thread 已被 Ticket 正式订阅；并且**不是 SuperAgent 自回声**（隐藏 marker + Outbox 拦截，不按本人账号一刀切）。纯本人账号（self）始终直通、不要求 label。
- 接管受信任入站 Issue/PR 时自动通过 Outbox 打上 `superagent` 处理标识 label（含 `<!-- dsh-superagent:ticket=T-n -->` 状态卡）；陌生人/非受信任来源的 Issue/PR 仍只读分析、不公开发言、不改 label。
- `githubRequireLabelOrMention` / `gitlabRequireLabelOrMention` 默认 `false`；设为 `true` 时仅过滤**非本人**且无 label / @提及 的新 Issue/PR（且不将其永久标记 seen，便于改规则或补标签后重新接入）。
- **Issue ↔ PR 双向同步与本人 PR 远程合并**：Status 卡、Ask 评论、Ask 已答横幅与里程碑同步写入同一 Ticket 下所有非 `context` 的 Issue 与 PR 线程（任一线程回复即可驱动同一 Ticket）。本人账号创建的入站 PR 在无跨 Ticket 冲突前提下记录为可受控合并目标，Worker 调研汇报 `ready`（并可报 `linkedIssues` 关联 Issue）后等待用户显式「合并」授权；外部 PR 仍受 `claimPull`（`incoming-pr`）保护。
- 远端队列：`maxConcurrentRemoteTickets=5`（按正在运行的 Worker turn 计数；等待用户回答不占名额）、`maxRemoteIntakeQueue=50`（`0` 合法：不排队，仅在有空闲名额时放行）、`maxRemoteTicketStartsPerHour=30`（`0` 不限）。FIFO；满时记录 `remote_queue_full` 并拦截、**不建 Ticket、零 LLM**；面板可从「已过滤的触发」放行（重建 Request/Ticket 入队）或清理。聊天来源不占配额。
- 名额随 Worker turn 结束、`ask_user` 等待、`report` 终态（非 `progress`）释放并自动补位；重启按持久化队列/会话状态 reconcile。`startTicketWorker` 在全局 Worker 槽满时回滚 pending 会话并将远端 Ticket 放回队首重试。

## 7. Merge / Release 授权边界

### 7.1 授权

- 只有**用户本人或白名单转达明确要求**（`parseMergeAuthorizationIntent` 判定为肯定指令；问句、否定、暂缓、转述疑问均不授权）才写入 `mergeAuthorization`；无授权时 `review` 即停，merge/tag/release 调用数为 0。
- 面板 `ticket/merge-authorize`：`scope` 缺省保守为 `merge`（仅 `merge_and_release` 或 `release:true` 才升为发布）；理由读 `body.quote ?? body.text`；授权前调用 `refreshOwnPrHeadShas(ticket)` 从 provider API 拉取最新 PR/MR 快照。授权后立即调用 `processMergeAuthorization`。
- 面板 `ticket/merge-request` 与 Worker `superagent_request_merge` 只执行已有授权，不再新建授权；Worker 只能指定本 Ticket ownPrs 且被当前授权覆盖的 PR，`release:true` 不能把 `merge` 授权扩成发布。
- `grantMergeAuthorization` 在授权时快照 `targetPrs`（显式目标，否则当前全部 ownPrs；**空 ownPrs ⇒ 空目标 ⇒ 什么都不授权**）和 `authorizedHeadShas`（键为小写 `repo#number`，只记录授权时已有 `headSha` 的 PR）。

### 7.2 受控执行（`processMergeAuthorization`，`src/runtime.ts`）

- **per-ticket 互斥**：`mergeInProgress` Set 保证同一 Ticket 同时只有一个受控合并流程；并发调用直接返回 `{ ok: false, error: 'merge already in progress' }`，不发起任何 provider 请求。
- 无授权、目标为空、无未消费/待补偿候选时直接返回 `{ ok: false, error: 'no merge authorization / already consumed' }`，不发起任何 provider 请求。
- 对每个候选 PR：先拉实时 PR/MR 快照（GitHub `fetchGitHubPull` / GitLab `fetchGitLabMergeRequestSnapshot`）更新 `state` / `branch` / `draft` / `mergeable` / `headSha`；再拉实时 CI（`fetchPullCiState`，异常时 `ciState='unknown'` 并带 `ciCheckError`）；**不继承旧 `pr.ciState` 缓存**。
- 已被外部合并的 PR 只补记消费（`consumedPrs` + `ownPrs[].state=merged`），不再次 merge。
- 合并门禁 `evaluateMerge`（`src/merge-release.ts`）拒绝码及顺序：

| 顺序 | 拒绝码 | 条件 |
|---|---|---|
| 1 | `no-authorization` | 无 `mergeAuthorization` |
| 2 | `already-consumed` | 该 PR 已在 `consumedPrs` |
| 3 | `authorization-mismatch` | `targetPrs` 为空，或目标未覆盖该 PR |
| 4 | `not-own-pr` | 该 PR 不在本 Ticket `ownPrs`（按 provider + repo + number 匹配） |
| 5 | `pr-not-open` | PR/MR 不是 `open` |
| 6 | `pr-draft` | PR/MR 仍是 draft |
| 7 | `pr-not-mergeable` | `mergeable !== true`（含 `null` / `undefined` 未计算完成） |
| 8 | `ci-check-failed` | 实时 CI 查询本身抛出异常（`ciCheckError`），绝不当作通过 |
| 9 | `ci-not-green` | CI 为 `failure`，或 `pending`，或非 `success` 且没有可接受的测试通过 evidence |
| 10 | `head-changed` | 缺少授权时 head 快照、缺少实时 head、或两者不一致 |

- **CI 失败/异常/unknown 一律 fail-closed**：`failure` / `pending` 直接拒绝；`unknown`（无可用 CI 结果）或非 `success` 只有在 `lastReport.state === 'ready'`、`isTestPassEvidence(evidence)` 为真（evidence 明确提到测试/检查且措辞为通过；含失败措辞或仅写 "ready" 不算，`0 failed` / `0 个失败` 先被中和），并且当 `evidenceHeadShas` 存在时 `evidenceHeadShas[repo#number] === 实时 head`，才允许合并；否则仍为 `ci-not-green`。`reportTicketProgress` 在带 `evidence` 汇报时会把当时各 ownPr 的 head 写入 `evidenceHeadShas`，因此新提交后的旧证据失效。
- **head 防篡改**：授权时快照 `authorizedHeadShas`，合并时用实时 live head 比较；授权后 PR 又有新提交（或任一侧缺失 head）一律 `head-changed` 拒绝，需要用户重新确认（新授权会重新快照 head）。面板授权前刷新 ownPrs 的 head 快照，避免用旧缓存授权；刷新失败则保留原值/`undefined`，由门禁拒绝。
- 允许合并时通过 provider API 执行 merge；成功后 `consumeMergeAuthorization` 写入 `consumedPrs`、将 ownPr 置 `merged`，写里程碑评论，并**在尝试 release 之前先持久化合并与消费**（release 失败不会回滚或重复 merge）。
- 被拒绝的目标写入 `blocked`，刷新状态卡并把拒绝原因（CI 失败、冲突、head 变化等）作为受控输入通知 Worker 修复后重新 `report(ready)`；授权不被消费，CI 转绿或问题修复后可继续用同一授权执行。`decision.release` 仅当 `scope === 'merge_and_release'` 为真；`releaseOverride:false` 会跳过本次 release 并留下 `releaseProgress.pending` 以便之后幂等补偿；`merge` 授权传 `releaseOverride:true` 直接报错。
- 返回 `{ ok, merged: ['repo#number'], released: [tag], blocked: [...], error? }`；`autoCloseRemoteIssueOnComplete` 为真且全部 ownPrs 均 merged/closed 时排期关闭远端 Issue。

### 7.3 Release（`merge_and_release`）

- `releaseMergedPull` 先解析 Ticket 工作区的 `package.json`；仅当该文件路径位于 `stateDir` 内（受控模拟路径，测试/scratch）时才执行：读取 `stateDir` 内 `package.json` 版本（缺失/损坏时默认 `0.3.25`）→ `nextPatchVersion`（patch +1，保留预发布后缀）→ 先写回受控 `package.json` 版本 → `releaseProviderTag` 创建 tag（`v<next>`）/Release（已存在 tag 则跳过，幂等）。
- **真实 workspace 未完成受控 bump PR 时 fail-closed**：`package.json` 不在 `stateDir` 内时标记 `releaseProgress.status='blocked'` 并返回原因，**不修改真实工作区的 `package.json`、不创建 tag/Release**，避免给未包含正确版本 bump 的提交打错标签。这需要人工/受控 bump 分支与发布 workflow 完成后再发版。
- `releaseProgress[repo#number]` 记录 `{ tag?, status: pending | released | blocked | failed, reason?, updatedAt }`：`released` 直接跳过；已消费但 release 未完成（pending/blocked/failed）的候选在后续 `processMergeAuthorization` 中只做幂等补偿（不重复 merge），发布失败标记 `failed` 并写状态卡。

### 7.4 Worker 工具边界

- Worker 只能通过 `superagent_report` / `superagent_request_merge` 等 SuperAgent 工具汇报与请求合并；`bindWorkerTools` 注册真实工具管线 guard（`src/command-guard.ts`）：拦截 shell 中裸 `gh`/`glab` 外发评论、合并、关闭 Issue、发布、tag push、label 写入等命令（含 shell wrapper、命令替换、重定向等递归解析；未知形式 fail-closed）；`writeAccess=false` 的只读 Ticket 走严格只读 allowlist，禁止写文件、执行脚本/解释器、git 写操作与远端创建。

## 8. 远端同步（Outbox）与 muse 闭环

- 所有外发写（创建/更新评论、创建/关闭 Issue、label）先入持久化 Outbox 再按幂等 key 执行；`createComment` 先按 marker 查找已有评论（幂等）；`updateComment` 优先用保存的 comment id，找不到则按 marker 查找或新建；同一 `coalesceKey` 的待发 `updateComment` 合并为最新正文；瞬时失败退避 5s → 10s → … → 300s，永久错误（404/410/locked/forbidden/permanent）丢弃。
- 状态卡：每个 Ticket 至多一条带 `status-card` marker 的评论（记录 `remoteStatusCommentId`），后续刷新原地更新（PATCH）。卡片包含派生阶段、进展摘要、关联 PR 与待用户决定事项。
- Ask：`ask_user` 问题以带 `ask=<id>` marker 的评论镜像（含背景、选项、回复指引）；作答后原地更新为已收到并刷新状态卡。`syncDecisionRequestsToRemote` 默认 `true`，不受 `notifyGitHubComment` / `notifyGitlabComment` 影响；`ask_user` 未决期间不占远端运行名额（见 §3）。
- 公开写入门禁 `ticketMayWritePublicly`：仅聊天来源、受信任作者/转达或 `writeAccess=true` 的 Ticket 才能排队状态卡/ask/里程碑/关单；陌生人或未授权只读 Ticket 不产生任何公开评论。
- `syncLocalTicketsToRemoteIssue` 默认 `false`：仅当显式要求或该设置开启时，才为聊天来源 Ticket 建远端台账 Issue（非完成条件）。
- 状态卡/里程碑/close 均按上面的公开写入门禁执行；Outbox 失败不影响本地 Ticket 状态与路由。

## 9. Label 使用边界

- 仅保留静态 `superagent`（GitHub `githubIssueLabels` / `githubPrLabel`、GitLab `gitlabIssueLabels` 默认 `superagent`），用于标示 SuperAgent 参与的 Issue/PR 及信任条件二。**`superagent` label 本身不代表 ownPr、也不证明归属**；归属只由 `claimPull` 与隐藏 marker 决定。
- `track:TRK-*` / `issue:#*` / `SuperAgent-Track:` / `Local Track:` 已废弃：代码不写、不读、路由与权限不依赖这些 label；旧 `TRK-n` 只经 `legacyTrackIds` 作为兼容别名被显式请求解析，`SuperAgent-Track:` 仅保留迁移读取器。
- 远端清理用 `scripts/cleanup-legacy-labels.mjs`：默认 dry-run（仅 GET）；`--apply` 才 DELETE 仅匹配 `track:TRK-*` / `issue:#*` 的 label 定义与关联，绝不触碰 `superagent` / `bug` 等其他标签。
- 事件流出现的 PR URL 不再被当作本 Ticket 产出；只有 API 校验 + `claimPull` 才写 `ownPrs`，且仅保留 host 等于配置 `githubHost` / `gitlabHost` 的 artifact URL。

## 10. 迁移

`src/migration.ts` 的纯函数 `migrateStateToTicketModel` 在启动加载 state 时做一次性、幂等迁移（无网络访问）：

- **崩溃安全与备份**：state 文件不可读或非法 JSON 时拒绝用空 state 覆盖并抛错；迁移函数抛错时原 state 保持不变。发生变更时先把原 `state.json` 复制为 `<state.json>.bak-ticket-migration-<ts>`，并把旧 `TRACK.md` 逐个复制到 `<stateDir>/tracks/.bak-ticket-migration-<ts>/<id>-TRACK.md` 后再写回。
- **映射**：每个旧 Track 迁成一个 Ticket（`legacyTrackIds` 保留 `TRK-n`，`legacyMigrated: true`），覆盖其 sessions；未被 Track 覆盖的旧 Session 也各建 Ticket；`kindHint` 统一保守为 `execution`，`status` 初始 `open`。旧 `tracks[]` 仍保留为兼容投影，但清空其 `linkedPrs`（`legacyLinkedPrsCleared: true`）。
- **写权限保守**：只有旧 Track（或其关联 Session）显式 `intakePolicy='self_fix'` 或 Issue 作者明确为 self 才授予 `writeAccess=true`；显式 `external_triage` 或旧记录没有 `intakePolicy` 时一律只读 `false`。
- **ownPrs 重认领 fail-closed**：旧 `linkedPrs` 没有 body/branch 证据，只有显式 marker/分支锚点/明确 Ticket 证据匹配到某个 Track、且 PR 仓库在 Ticket 范围内、host 合法时才写入该 Ticket 的 `ownPrs`；其余模糊/跨仓 PR 只作为 `relatedRefs` 记录（reason `legacy-uncertain-ownership` / `foreign-repository`），host 非法（loopback/test/外部 host）的引用直接丢弃。极少数已知脏数据的归属由迁移专用的 `LEGACY_KNOWN_PR_OWNERSHIP` 表解析（仅历史迁移使用，运行时绝不使用）。
- **结束语义**：仅当旧 Track 为 `done` 且没有未决 issue、没有 open ownPr 时才把 Ticket 置 `ended`（system / `completed`）；active/failed Track 或仍有未决项的保持 `open`。
- 迁移后 session 的 `artifactUrls` 过滤掉本地/测试与非配置 host 的 URL；迁移完成标记写入 state，重复启动不再迁移。
