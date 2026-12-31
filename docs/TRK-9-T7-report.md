# TRK-9 / T-7 交付报告：UI 细节调整与 ask_user 澄清闭环

- 分支：`sa/t-7-dsh-superagent-ui-orches-e75c`
- 功能提交：`e48cd64`（`fix: embed ask_user clarifications in Issue details and polish overview UI`）
- 发布提交：`aeece01` / 标签 `v0.3.15`（`chore(release): v0.3.15`）
- PR：https://github.com/fan56/dsh-superagent/pull/2 （OPEN，未合并 main）
- npm：https://www.npmjs.com/package/@aiwayds/dsh-superagent/v/0.3.15
- 本地证明（离线、不入库、不进 npm 包）：`/Users/qingguee/repo/doc/dsh-superagent/proof/_worktrees/t-7-dsh-superagent-ui-orches-e75c/t7-ui-ask-user/report.md`（Gate: PASS，FEATURE+DATAFLOW，7/7 断言 PASS）

## ask_user 未触发的根因与修复

1. `src/runtime.ts` 的 `sendToAgent` 以 `source: { kind: 'dsh-superagent' }` 投递 Worker 消息；`dsh-orchestrator@1.22.1` 的 `injectSkills` 只对 `source.kind === 'user' | 'steering'` 注入 `grilling` / `wayfinder`，且 Planner 用户轮锚点（`lib/index.js:3430`）只认 `kind === 'user'`。已改为标准 `source: { kind: 'user' }`。
2. Worker 指引原先写「Do NOT call ask_user_question …」且 `mode === 'wayfinder'` 没有任何技能引导；桌面 profile 的 `askStyle` 自由文本又让 plan 级非「决策/审查」类别默认自决。已重写 `PARALLEL_WORKER_GUIDANCE`：遇到用户才清楚的需求范围/交互/验收/安全边界时，先读仓，再按 `grilling`（wayfinder 模式加载 `wayfinder`）用一次 `ask_user_question` 批量发问并给出带推荐项的 options；用户显式要求澄清访谈时覆盖 plan 级 decision-style 默认。Router prompt 在 `card.mode === 'wayfinder'` 时提示派发 Worker 做 wayfinder 澄清；Worker 任务前缀追加 `[Requirement Clarification]` / `[Intake Mode: wayfinder]`。
3. 展示/回传链：
   - `QuestionQueue.install` 改为**始终**注册 `user-questions/request` waterfall 并带 `{ prepend: true, global: true }`，同时在存在 `askSurfaces` 时注册 surface；`enqueueAndWait` 按请求对象与 callId 去重，`dsh-ask-router` 竞态下只产生 1 条 question、同一答案。
   - 新增 `abortOpenFor`，`finishSession/cancelRequest` 会 reject 挂起 waiter（`ASK_ABORTED`），不再悬挂。
   - `deliverContinuedAnswer`：`userQuestions.answer` 返回 false 或抛错都降级到带原问题摘要的 `steer`，不丢答案。
   - 回答后通过 `onQuestionAnswered → recordQuestionAnswer` 写入 Issue QA（`kind: 'clarify'`）。
   - Issue 详情内渲染完整问题卡片（全部 items、options、multiSelect、custom 输入），提交完整 `{ questionId, answers }`；新增 `issue/reply` RPC 与「回复会话」默认输入模式，把自由回复作为单一待答问题的答案，或在无待答问题时发给绑定的主执行会话（不新建 session）。
4. `tracks.ts` 的 `syncLocalTrackFile` 之前把 `idle` 一律当成 `done`，未验收 Issue 被误关；现仅 `done` 才置 `done`，`finishTrack/cancelTrack` 显式落状态并 `preserveState`。

## 选型结论（第 8 点：Issue 与 session 承载）

采用 **Issue（LocalTrack）= 持久业务载体 + 绑定主执行 session（`LocalTrackRecord.primarySessionId`，首次 dispatch 写入且保持稳定）+ 统一澄清消息流（`QueuedQuestion` + QA.json）**；**不为每次需求问答另建孤立 session**。

理由：

- 现有 session 是具体执行载体（上下文、worktree、Orchestrator 角色、工具状态都在 session 上）；一个 Issue 可能跨仓多 session，`LocalTrack` 已是既有聚合与验收载体，挂 `primarySessionId` 既保留跨仓能力，也给出默认交互对象；
- 用户回答 `ask_user_question` 必须走 `ctx.userQuestions` 的 waiter 才能解除阻塞并继续原工具调用；孤立会话无法解锁原 Worker 的问题，必须把答案路由回正在等待的 session；
- Issue 详情统一展示所有关联 session（含运行中/待回答/排队/已完成）与问题卡片；自由回复走 `issue/reply`，有单一待答问题时直接作为该问题答案，否则发给主执行 session，并写入 QA 流保留完整时间线。

## 7 项需求逐条核对

1. **repo 常用置顶 + 悬停高亮**：`src/client.ts` 新增 `sortReposByUsage`（Track 累计 + localStorage 选择次数 → 最近使用 → 名称），常用项显示「常用」tag；repo 选项新增 `sa-repo-opt` / `is-hover`，`:hover` 与 `is-hover` 为 accent 背景/文字/内描边高亮；点击持久化到 `localStorage['dsh-superagent-repo-usage']`。证据：`07-repo-picker-metrics.json`、`08-repo-picker-hover.png`、`09-repo-click.json`（排序、悬停 rgb(221,238,240)/rgb(12,91,102)/600 字重、点击后 orchestrator 升至第 3 且 count=1）。
2. **确定完成/通过后自动回概览**：`returnToOverview()` 统一清空 `selectedTrackId/selectedSessionId/selectedTrackContent/proofViewer/dockedKey` 并 `refresh()`；Track 详情「确认完成」、Issue 详情与 composer 的「关闭 Issue」、Session 详情「确认通过」、概览卡片「关闭 Issue」均接入。证据：`18-confirm-complete-metrics.json`（rootTab=overview，detailHeaderPresent=false，trackState=done）、`20-session-approve-metrics.json`（sess_review=done，概览保持）。
3. **星环缩小 70%**：`.sa-orbit-canvas` `max-width: 120px`（原 400px 的 30%）；`.sa-orbit-layout` 改 `auto minmax(0,1fr)` 紧凑布局，`.sa-roster` `max-height: 240px`；节点加 `r=24` 透明热区、spoke 透明热区 `32` 保持可点。证据：`05-overview-metrics.json`（orbitCanvas width=120，cssMaxWidth=120px）、`06-overview.png`。
4. **移除「最近完成」由「实时执行动态」替代，完成项淡灰**：删除最近完成面板/悬浮 popover/相关 CSS 与状态；`LiveOrbitStage` 移入 `.sa-overview-panels` 第二列（`data-testid=live-orbit-stage`）；已完成任务保留在星环/roster（不再 10s 剔除或淡出），done 阶段色为 `--sa-muted`、行 opacity 0.62/0.8、背景 `--sa-surface-2`。证据：`05-overview-metrics.json`（needs/recentTextPresent=false/recentPanelCount=0/panels 顺序/完成行样式）、`06-overview.png`；`lib/client.js` 全文无「最近完成」。
5. **需要我处理限高 3 条可滚动 + 顶部总数**：标题改 `需要我处理 (N)`；`.sa-needs-list` `gap:8px; overflow-y:auto`，按前 3 张卡片实际 `offsetHeight` 计算 `maxHeight`（跳过布局未就绪的 0 高度并用 rAF/ResizeObserver 重测，>=120px 有效否则 336px 兜底）。证据：`05-overview-metrics.json`（maxHeight=277px=3 卡片 87*3+16、clientHeight=277、scrollHeight=603、scrollable=true）。
6. **ask_user 链路根因修复 + 测试**：见上「根因与修复」。测试：`test/ask-user-clarify.test.mjs`（8 个用例：prepend waterfall + ask-router 竞态去重、多题 options/multiSelect/custom 保留、abort waiter、user 来源与 grilling/wayfinder 指引、continued 答案 fallback、`syncLocalTrackFile`/`finishTrack`、`replyInIssue`、真实 Cordis `UserQuestionService.ask` → `question/answer` → ask promise 解析 → QA 落盘与后续 `issue/reply` 不新建 session）；`test/client-interaction.test.mjs`（4 个用例：repo 排序/悬停/持久化、概览指标、Issue 详情问答全流程、确认通过返回概览）；`test/build-client.test.mjs` 更新断言。
7. **Issue 页无已完成也显示运行中 session**：执行页新增 Issue 列表，遍历全部 Track（按待回答/活跃/状态排序），卡片内直接列出运行中、待回答、排队（无活跃时列出最近 session）的 session chip 可点击进入对应 session 详情；Issue 详情关联会话说中文状态（运行中/待回答/排队中/待继续/已完成/异常）并显示「待回答 N」。证据：`10-issue-list-metrics.json`、`11-issue-list.png`、`12-issue-detail-metrics.json`、`13-issue-detail-pending.png`。

## 验证命令与结果

- `npm run check` → exit 0
- `npm run lint` → exit 0
- `npm run build` → `build-client: OK — lib/client.js verified as classic script`
- `npm test` → `tests 76 / pass 76 / fail 0`（含新增 12 个测试）
- `npm run smoke` → `smoke-boot: OK — plugin mounted, awaited, and disposed cleanly on real Cordis context`
- 变更前基线：`01fc0ce` 临时 worktree 运行新测试 `tests 13 / pass 0 / fail 13`；旧 client 含 2 处「最近完成」与 `max-width: 400px`，旧 runtime source 为 `{ kind: 'dsh-superagent' }`。
- 浏览器 E2E（真实 Chromium 1280x577，`scripts/e2e-ask-user-harness.mjs` + `scripts/e2e-client-runtime.js`）：加载编译后的 `lib/client.js`，使用真实 Cordis `UserQuestionService` 与 `SuperAgentRuntime`，由真实 `ctx.userQuestions.ask` 发起澄清 → 概览显示 `需要我处理 (6)`、星环 120px、无最近完成 → 点击问题卡进 Issue 详情（sess_pend 待回答、sess_run 运行中、sess_done 已完成）→ 选项提交 → `answerStatus=resolved` 且 `answer.answers=[{id:'scope',selected:['前后端与测试 (Recommended)']}]`，QA 流出现「需求澄清」→ 点击「确认完成」回概览且详情关闭 → 概览「关闭 Issue」通过后 sess_review=done。
- 发布：`npm publish --access public --registry=https://registry.npmjs.org` → exit 0 `+ @aiwayds/dsh-superagent@0.3.15`；registry version 端点 200，dist-tags latest=0.3.15；下载真实 tarball 解包后 `lib/client.js` / `lib/runtime.js` / `lib/question-queue.js` / `lib/panel-rpc.js` 与本地构建 sha256 全部一致；`需要我处理 (` 1 次、`最近完成` 0 次、`max-width: 120px` 1 次、`sa-issue-question-card` 2 次、`issue/reply` 1 次、`source: { kind: 'user' }` 1 次、`replyInIssue` 1 次、`grilling` 3 次、`wayfinder` 6 次。`npm pack --dry-run` 清单无 `.proof/`、`proof/`、`scratch/`、隐藏目录或绝对路径。
- 证据原始文件与 `report.md` 只保存在本机离线 proof 目录（以及 `~/.dsh/proof/t-7-ui-ask-user/` 供 SuperAgent 发现）；按 proof 规范不提交进 Git、不放进 npm 包。

## 0.3.16 概览与星轨规则跟进

按用户后续反馈（三条连续指令）：

1. **上下布局 + 星轨放大**：「这个布局不对， 实时行动 应该在 需要我处理的下面， 现在的 星轨太小了」——`.sa-overview-panels` 改为单列 `minmax(0, 1fr)`，概览顺序为「需要我处理」在上、「实时执行动态」正下方、「系统问题」随后；`.sa-orbit-canvas` `max-width` 120px → `320px`，`.sa-orbit-layout` 左列 `320px`。
2. **完成项 10 分钟移出星轨 + 已完成列表 2 条折叠**：「用户确定完成的任务 10m 后 不再显示在星轨上， 完成的任务 列表 只显示最近的 2 个，其他折叠」——`ManagedSession` 新增 `confirmedAt`（`finishSession`/`approveSession`/`finishTrack` 写入，区别于 turn 结束的 `endedAt`）；`renderOverview` 中以 `confirmedAt`（旧数据回退 `endedAt/updatedAt`）为起点过滤 `state === 'done'` 的 session，满 10 分钟（`ORBIT_DONE_TTL_MS = 600000`）后不再进入星轨 `groups`；已完成任务按确认时间倒序在实时面板列表中只展示最近 2 个（`ORBIT_DONE_LIST_VISIBLE = 2`），其余默认折叠为「展开其余 N 个已完成」按钮，可展开/收起；`idle`（等待验收）不算用户确认完成，保留在星轨。
3. **两面板横向宽度自适应**：「最后 UI 需要处理的 实时状态 横向 宽度 自动适应」——`.sa-overview-panels`/`.sa-live-stage`/`.sa-live-shell`/`.sa-needs-panel` 统一 `width: 100%; max-width: 100%; min-width: 0`；`.sa-live-shell` 设 `container-type: inline-size`，`@container (max-width: 820px)` 与 `@media (max-width: 720px)` 下 `.sa-orbit-layout` 自动堆叠为单列、星轨居中，宽容器下保持 320px 星轨 + 弹性列表；两面板随宿主容器宽度伸缩且无横向溢出。

测试与发布记录见本次 0.3.16 的离线 Proof 报告（本机 proof 目录，不入库）与 npm / git tag `v0.3.16`。
