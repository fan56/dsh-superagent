# T-10 评审状态不可达调查与修复报告

- **Ticket**: T-10
- **Branch**: `sa/t-10-task-e718`
- **Base**: `7c735b6` (v0.3.12)
- **Worktree**: `/Users/qingguee/repo/dsh-superagent/.superagent-worktrees/t-10-task-e718`

## Gate / Result

- **Gate**: PASS
- **Result**: PASS
- **Assertion status**: 15/15 assertions passed（`verify-lifecycle.mjs` 实时运行）；59/59 tests passed（`npm test`）；真实 Cordis `smoke-boot` 通过。
- **Commands**: `npm run check`、`npm test`、`npm run smoke`、`node .proof/T-10-review-status/verify-lifecycle.mjs`

## 根因结论

用户从未见过任务进入「评审」状态不是单一问题，而是两条独立不可达路径叠加，再加上聚合层把待验收会话直接归为完成：

### 1. 前端轨道图 `stage === 'review'` 被 `idle → done` 抢先命中（人工待验收路径 100% 不可达）

修复前 `src/client.ts:3507-3512`：

```ts
let stage = 'executing'
if (openQ || s.state === 'pending') stage = 'ask'
else if (s.state === 'failed') stage = 'error'
else if (s.state === 'done' || s.state === 'idle') stage = 'done'
else if (s.awaitingReview || /review|评审|verify/i.test(phaseText)) stage = 'review'
else if (/plan|规划/i.test(phaseText) || s.state === 'queued' || s.state === 'starting') stage = 'planning'
```

Worker 结束时 `runtime.ts:439-444` 把会话设为 `state = 'idle'` 且 `awaitingReview = true`（重启对账 `runtime.ts:321-323` 同理）。由于 `idle` 分支排在 `awaitingReview` 之前，`s.awaitingReview && ...` 那行永远不会命中：所有待验收会话直接落到绿色「完成」轨道并计入 `doneCount`。

### 2. Orchestrator 内部 Planner 评审回合被格式化成 `planner R1`，永不匹配 `/review/`，反被 `/plan/` 误判为规划

修复前 `src/runtime.ts:593-613`：

```ts
const role = typeof orch.role === 'string' ? orch.role : undefined
const round = typeof orch.reviewRound === 'number' ? orch.reviewRound : undefined
const nextPhase = role ? (round && round > 0 ? `${role} R${round}` : role) : undefined
```

只读了上游 projection 的 `role`（`planner | executor`）与 `reviewRound`，没有读 `reason` / `plan`。而上游 `@aiwayds/dsh-orchestrator` 的语义（`lib/prompts.js:118-123`、`lib/index.js:1689`、`lib/projection.js:9,197`）是：

- planner 首轮：`plan === null` → `mode = 'first-pass'`
- executor 交回 planner 评审：`transition(session, 'planner', 'review', ...)` → `reason = 'review'`，`role = 'planner'`、`plan` 非空
- 回合被接受结束：`transition(session, 'planner', 'done', ...)` → `reason = 'done'`，此时 `role` 仍为 `planner`、`plan` 仍非空，必须排除

于是 `managed.phase` 永远只可能是 `planner` / `planner R1` / `executor R1`，`/review|评审|verify/i` 从未命中；甚至 `planner R1` 被下一行 `/plan|规划/i` 误判成 `planning`（规划）。另外 `readOrchestratorPhase` 只在 `assistant/message` 触发（修复前 `runtime.ts:548`），`tool/result`、`turn/end` 或插件角色记录事件到来时不刷新，phase 更新滞后。

### 3. 聚合层提前标为 done（Request rollup 与 TRACK.md 勾选）

- `src/store.ts:133` `deriveRequestState`：`linked.every(s => s.state === 'done' || s.state === 'idle')` 直接返回 `'done'`；`upsertSession` 会调用 `recomputeRollups`（`store.ts:355-360, 488-502`），所以 Worker 刚进入 `idle`/`awaitingReview=true` 时 Request 就已 `done` 并写入 `completedAt`，早于用户 `approveSession`。
- `src/tracks.ts:62` `renderTrackMarkdown`：`s.state === 'done' || s.state === 'idle'` 即打勾 `[x]`，同样未等人工验收。

## 「评审状态」在各层的真实状态值对照

| 层 | 状态表示 | 位置 |
| --- | --- | --- |
| Session 枚举 | 无 `review`；人工评审 = `state: 'idle'` + `awaitingReview: true`；确认后 `state: 'done'` + `awaitingReview: false` | `src/types.ts:40-48`、`src/runtime.ts:441-442`、`runtime.ts:2700-2704` |
| Request 枚举 | 无 `review`，有 `attention`（等待人工处理）；修复后待评审会话聚合为 `attention`，`approveSession` 后才变 `done` | `src/types.ts:12-21`、`src/store.ts` `deriveRequestState` |
| Track 状态 | `active \| done \| failed`；未验收的 idle 会话不打勾，TRACK.md 显示 `(review)` | `src/types.ts:180`、`src/tracks.ts` `renderTrackMarkdown` |
| Orchestrator phase | 修复前只有 `planner` / `planner R1` / `executor R1`；修复后 Planner 评审回合为 `review` / `review R1` | `src/runtime.ts` `formatOrchestratorPhase` |
| 前端轨道图 stage | `'review'`（紫色，`ORBIT_STAGE_META.review = { label: '评审', radius: 87, ... }`） | `src/client.ts:1393`、`client.ts:1402`、本轮修复后的 stage 推导 |
| 执行列表/详情标签 | 修复前直接渲染原始 `s.state`；修复后评审态映射为「评审中」；`idle` 非评审为「待继续」 | `src/client.ts` `sessionStateLabel` |

## 实际运行数据验证（修复前取证）

只读读取本机 `~/.dsh/superagent`（脚本不写入该目录），原始输出见 [verify.log](./verify.log)：

- `telemetry/events-2026-12-30.jsonl`：`session.phase_changed` 20 次，含 `review` 0 次
- `telemetry/events-2026-12-31.jsonl`：`session.phase_changed` 29 次，含 `review` 0 次
- 合计 49 次 `phase_changed`，`to` 分布：`{"planner":21,"executor":12,"executor R1":6,"planner R1":6,"executor R2":2,"planner R2":2}`，含 `review` 0 次
- `session.ended` 13 次，`data.state` 全为 `idle`（进入 idle 即置 `awaitingReview = true`，本应进入评审态）
- `state.json` 中 T-1~T-7 全部 `state: "done"`、`awaitingReview: false`，残留 `phase` 为 `planner` / `planner R1` / `planner R2`；T-8/T-9/T-10 为 `running`（`phase: executor`）

结论：上游事件、projection 与 `session.ended` 都在正常流转到中途状态（执行结束→idle 待验收、planner 交回评审），但 SuperAgent 的 phase 格式化与前端 stage 判定把「评审」折叠掉了，因此 UI 从未出现紫色「评审」轨道/标签。

另核对桌面实际运行包：`~/.dsh/profiles/desktop/node_modules/@aiwayds/dsh-superagent/package.json` 为 `0.3.16`（来自未合并到 `main` 的分支 `sa/t-7-dsh-superagent-ui-orches-e75c`，含 `confirmedAt` 等改动），不是本 worktree 的 `0.3.12`。v0.3.16 的 `lib/client.js:3466-3476` 与 `lib/runtime.js:543-562` 存在完全相同的两个缺陷（idle 抢先、phase 无 review），且其 `sessionStateLabel` 把 `idle` 映射为「待继续」，同样不显示评审。

## 修复内容

| 文件 | 修改 |
| --- | --- |
| `src/runtime.ts` | 新增导出纯函数 `formatOrchestratorPhase`：Planner 且 `reason !== 'done'` 且（`reason === 'review'` 或有未完成 plan）→ `review` / `review R<N>`；`reason === 'done'` → `planner R<N>`；executor 不变。`readOrchestratorPhase` 改返回 boolean，在 `session/event` 所有事件入口刷新（不再只限 `assistant/message`），phase 变化即 `store.save()`；`agent/status` 进入 idle 前再同步一次 projection。 |
| `src/store.ts` | 新增导出 `isSessionAwaitingReview`；`deriveRequestState` 在 `queued` 之后、`done` 之前增加待评审 → `'attention'`，只有 `approveSession` 后才归为 `'done'`。 |
| `src/tracks.ts` | `renderTrackMarkdown` 仅 `state === 'done'` 打 `[x]`；待验收的 idle 会话显示 `(review)`。 |
| `src/client.ts` | 新增 `isSessionInReviewStage` / `sessionStateLabel` 内部纯函数；`stage` 推导把评审判定提到 `done/idle` 之前，并支持运行中 `phase` 含 `review`；评审态 `endTs` 不置结束时间；`stLabel`、详情标题标签与执行列表卡片使用 `sessionStateLabel`（评审态紫色「评审中」）；执行列表新增「评审中」筛选项。 |
| `src/index.ts` | 导出 `formatOrchestratorPhase`、`isSessionAwaitingReview`。 |
| `test/review-status.test.mjs` | 新增 5 项回归测试：phase 矩阵、待评审 Request rollup、TRACK.md 勾选、真实事件链路、从 `lib/client.js` 真实抽取的 stage 判定/标签。 |

修复后生命周期：`running (executor / planner review R1)` → 轨道 `review` / 标签「评审中」；Worker 结束进入 `idle + awaitingReview=true` → 轨道 `review` / 标签「评审中」/ Request `attention` / TRACK.md `[ ] (review)` → 用户「确认通过」`approveSession` → `done` / Request `done` / TRACK.md `[x] (done)` / 轨道「完成」。

## 验证与原始输出

- `npm run check`：exit 0，无错误
- `npm test`：`tests 59`、`pass 59`、`fail 0`（含新增 5 项），完整日志见 [test.log](./test.log)
  - 关键项：`✔ formatOrchestratorPhase maps planner review passes and other roles`
  - `✔ isSessionAwaitingReview and deriveRequestState treat idle awaitingReview as attention`
  - `✔ syncLocalTrackFile marks awaiting-review sessions unchecked and review-labelled`
  - `✔ runtime syncs orchestrator review phase on events, enters idle review, and reaches done on approve`
  - `✔ compiled client derives review stage for both awaitingReview and orchestrator review phase`
- `npm run smoke`：`smoke-boot: OK — plugin mounted, awaited, and disposed cleanly on real Cordis context`，见 [smoke.log](./smoke.log)
- `node .proof/T-10-review-status/verify-lifecycle.mjs`：exit 0，15 条 `ASSERT OK`，完整日志见 [verify.log](./verify.log)。关键原始输出：
  - `STEP 2 planner review: {"state":"running","phase":"review R1"}` → `ASSERT OK: client orbit stage review during planner review | {"stage":"review","label":"评审中"}`
  - `STEP 3 idle awaitingReview: {"state":"idle","phase":"planner R1","awaitingReview":true,"requestState":"attention","stage":"review","label":"评审中"}`
  - `STEP 4 approved done: {"state":"done","phase":"planner R1","awaitingReview":false,"requestState":"done","stage":"done","label":"已完成"}`
  - `phase_changed total: 49`、`phase_changed with review: 0`、`session.ended state distribution: {"idle":13}`

## 风险与未决事项

- 桌面当前运行的是未合并到 `main` 的 v0.3.16（来自 `sa/t-7-dsh-superagent-ui-orches-e75c`）。本次按要求仅在 `7c735b6` 隔离 worktree 修复源码与测试、提交到 `sa/t-10-task-e718`，未执行 `npm publish`、未 `git push`、未替换桌面 profile 运行包；需后续合并/发版并重载或重启插件后桌面 UI 才生效。
- 合并 v0.3.16 时，其 `lib/client.js` 已带同名 `sessionStateLabel`，需与本补丁的 `sessionStateLabel` / `isSessionInReviewStage` 去重合并；0.3.16 的轨道推导同样需把评审判定移到 `done/idle` 之前，并注意保留其 `confirmedAt` / `doneConfirmedAt` 逻辑。
- `RequestState` 未新增独立 `review` 枚举值，沿用既有的 `attention` 语义（等待人工处理），避免影响现有筛选与配色；Track 的 `LocalTrackRecord.state` 仍只有 `active/done/failed`，避免破坏跨仓汇总预生成逻辑。
