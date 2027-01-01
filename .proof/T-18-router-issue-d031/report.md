Gate: ROUTER-ISSUE-SPLIT-UPDATE
Result: PASS
Assertion status: 16/16 PASS

# T-18 Router 需求拆分增强（已有 Issue update 识别 + 独立子需求并行拆分）

日期：2027-01-01（Asia/Shanghai）
分支：`sa/t-18-router-issue-d031`（基于 `origin/main` `faf7ff0` / v0.3.21）
功能提交（Change ref）：`a5770a06cf029a8873ff1c7c566eb94a30664d6a`（PR #10 合并 commit `021e128222d326e72b14ac9fbdc86b21b163e95b`；release commit `06569e40e4da5cf37735d4c7799cdaeb6c50544a`）
Acceptance target (user verbatim)：`router 在收到新需求并做拆分/路由决策时，需要结合当前仓库的已有 issue（open issue 及近期相关 issue 的标题/描述/状态等上下文），判断新需求是否属于对某个已有 issue 的补充、修改或追加要求；若是 update，则应将该需求作为更新/补充追加到对应已有 issue（或走更新已有 issue 的路径），而不是重复新建独立 issue。注意保留判断依据/日志，避免误判把全新需求塞进无关 issue（置信度不足时保守新建）。` / `当一个输入包含多个可独立交付的子需求时，router 应合理拆分成多个独立 issue 并行执行以提升效率；拆分前评估子任务之间的依赖与文件/模块重叠风险——相互独立、弱耦合的拆开并行，强依赖或高度耦合易冲突的保持合并或标明顺序依赖，不要过度拆分。`
Expected registered (UTC)：2027-01-01T07:35Z（证据采集前登记；release 阶段追加 R1/R2 断言，实测见 `release-verify.log`）
Working tree：功能代码已提交 a5770a0；`.proof` 按历史约定单独用 `git add -f` 入库，本地离线完整证据另存 `doc/dsh-superagent/proof/_worktrees/dsh-superagent--t-18-router-issue-d031/router-issue-split/`

## 1. 判定规则与结构设计（prompt + 确定性后处理双侧）

### 1.1 Router 结构化规划 Prompt / JSON schema
- 新增 `src/router-split.ts`：`buildRequirementSplitPrompt()` 把目标 repo/provider、`issuePolicy`、已有 issue 列表（`#id [state] title | labels | body 摘要`，最多 30 条）与新需求全文交给 Router 规划 LLM。
- 严格 JSON 输出字段：
  `{"subRequirements":[{"title","mandate","action":"update"|"create","targetIssueId","confidence","reason","dependsOn":[],"parallelizable":true,"files":["src/x.ts"]}]}`
- Prompt 规则：
  1. 仅当新需求是对已有 issue 同一事项的补充/修改/追加时才 `action="update"`；`targetIssueId` 必须来自给定列表，严禁编造；closed/无关新功能一律 `create`。
  2. `confidence` 为属于目标 issue update 的把握（0..1），不确定时保守新建；`force_new` policy 禁止 update。
  3. 独立弱耦合、文件/模块不重叠的子需求拆成多个子项并 `dependsOn: []`、`parallelizable: true`；依赖/顺序关系用 `dependsOn`（0 基下标）且 `parallelizable: false`。
  4. 共享文件/模块、强耦合易冲突的子项必须合并；同一功能不拆碎片；默认最多 4 个子项，超出合并。
  5. `mandate` 自包含并保留原始约束与 `/skill` token。
- `cordis.patch.yml` 的 `superagent-router` persona 与 `runtime.ts` 的 `Routing Rules` 同步新增第 6/7 条规则（已有 Issue update 优先复用，不重复新建；多独立子需求并行派发、强依赖/文件重叠不硬拆）；`superagent_attach_session` 与 `superagent_dispatch_task` 工具 description 同步强化。

### 1.2 确定性归一化/兜底校验（`normalizeRequirementSplitPlan`）
| 校验 | 规则 | 失败处理 |
|---|---|---|
| JSON 结构 | 去围栏后解析；必须为对象且 `subRequirements` 非空数组；`{"decision":"single"}` 等返回 undefined 走原逻辑 | 保守回退单条 create |
| targetIssueId 合法性 | 支持数字或 `#N` 字符串；必须存在于当前仓库、非 PR、非传入排除号（如`sourceTrigger`号）、非 closed 的已有 issue | 降级 `create`，清空 `targetIssueId`，记 `adjustments` |
| update 置信度 | `confidence` 夹在 `[0,1]`，阈值 `MIN_UPDATE_CONFIDENCE = 0.7` | 低于阈值降级 `create` |
| update 依据 | `reason` 必须非空 | 缺失降级 `create` |
| policy 语义 | `issuePolicy === 'force_new'` 强制全部 `create` | 强制降级并记录 |
| 依赖/强耦合 | `dependsOn` 有效下标并查集合并；同一 plan 中该项变为顺序单元（`dependsOn: []`、内部按拓扑顺序拼 mandate）；自环/越界下标剔除 | 合并，记录 adjustments |
| 文件/模块重叠 | 规范化（去 `./`、统一小写）后的 `files` 有交集即合并 | 合并避免并行冲突 |
| 多更新同目标 | 两个合法 update 指向同一 `targetIssueId` 合并为一次更新 | 合并，记录 adjustments |
| 混合合并 | 合并组含 update/create 混合或不同目标时按 create，清空 target | 记录 adjustments |
| 过度拆分 | 子项/合并后单元超过 `MAX_SPLIT_SUBTASKS = 4` 时把超出的 mandate 追加合并进保留项 | 不丢需求，记录 adjustments |

### 1.3 落库执行（`src/runtime.ts`）
- `collectExistingIssuesForRepo()`：拉取远端 `state=all&sort=updated&per_page=30`（GitHub `listGitHubIssues` / GitLab `listGitLabIssues`，均过滤 PR）并合并本地 Track 关联 issue，open 优先、按更新时间倒序，最多 40 条；API 失败用本地 Track 兜底不阻断投递。
- `planRequirementSplitWithLlm()`：调用宿主 LLM（`maxTokens 2048`、超时 25s），返回 `undefined` 时走原有路径（不破坏旧行为）。
- `applyRequirementSplitPlan()`：
  - **update**：向已有 issue 追加结构化评论（`## 需求补充 / 更新（SuperAgent Router）` + 补充内容 + Request ID + confidence + reason，带 `BOT_MARKER`）；复用已有 Track（无则新建并关联 issue）并 `recordTrackFollowUp`；写 `router-issue-update` Eval；如已有会话则 `attachToSession`，否则派单；评论失败降级新建 issue 并记 `router-issue-update-fallback` Eval。
  - **create**：每个子单元创建独立 `Local Track`（独立 `TRK-n` 标签）并调用 GitHub/GitLab 创建独立 issue（description 带 `Split-Group`）；每个单元用各自 `trackId` 独立 `dispatchTask`（独立 worktree/session，循环快速发起并行），卡片 `issueRefs` 汇总；API 失败保留本地 Track 兜底。
  - 记录 `router-split-plan` Eval、`router.issue_split` telemetry、`routerNote` 汇总与 `plan.adjustments`，便于审计误判/降级原因。
- 单仓入口 `handleSingleGitHubRepoRequest` / `handleSingleGitLabRepoRequest`：
  - `force_new` / `issue_only`：先规划；plan 有效则按 update/create 落库；plan 无效走原单建 fallback。
  - `auto`（无 `sourceTrigger`）：仅在 plan 为多独立单元或 update 时进入执行器；单条 create 与带 `sourceTrigger` 的轮询/PR/comment 保持原有两轨分诊不变（兼容性红线）。
- **Router 工具数量保持 9 个**（不触发生命周期/宿主契约回归）。
- GitLab 侧同步新增 `listGitLabIssues`（`state=open` → `opened`）与 update 评论/建 issue 支持。

## 2. 新增测试点（`test/router-issue-split.test.mjs`，9 个用例）
1. Prompt 注入已有 issue 标题/正文/状态与全部结构字段。
2. `extractSplitPlanJson` 只接受含非空 `subRequirements` 的对象（拒绝 `{"decision":"single"}` / 非法文本）。
3. 归一化：合法 update + `#N`、非法 ID、closed ID、低置信、缺 reason、`force_new`、独立并行、共享文件合并、`dependsOn` 顺序合并、同目标多 update 合并、自依赖/越界剔除、5 项超上限合并、无效对象回退。
4. `listGitHubIssues`：过滤 PR、正确 query/Auth header、HTML URL fallback。
5. `listGitLabIssues`：`state=open`→`opened`、字段归一化、`PRIVATE-TOKEN`。
6. Runtime 场景 a：追加到已有 issue → 0 新建、1 条评论（含正文/BOT_MARKER）、Eval、复用 Track、`issue_only` 完成；`auto` 再次 update 不新建 issue 且复用 Track 派 1 个 Worker。
7. Runtime 场景 b：3 个互不相关子需求 → 自动建 3 个独立 issue/Track 并派 3 个独立 Worker（并行）；另有 `issue_only` 2 个 issue 创建且不新增 Worker。
8. Runtime 场景 c：共享文件强耦合 2 子需求 → 合并为 1 个 issue/1 个 Track/1 个 Worker，mandate 同时保留两部分并记录 1 处确定性调整。
9. Runtime 场景 d：LLM 返回不存在 `targetIssueId: 99999`、低置信 0.2 → 均不评论目标、回退新建；返回非预期 JSON → 回落 Router 且 Router 工具数仍为 9。

## 3. 验证结果与原始输出

### 3.1 全量门禁（`gates.log`）
命令：`npm run check && npm test && npm run build && npm run smoke`（exit 0）
```
> tsc --noEmit -p tsconfig.json        # 无错误
ℹ tests 135
ℹ pass 135
ℹ fail 0
build-client: OK — lib/client.js verified as classic script
smoke-boot: OK — plugin mounted, awaited, and disposed cleanly on real Cordis context
```
新增测试单跑：`node --test test/router-issue-split.test.mjs` → `tests 9 / pass 9 / fail 0`。

### 3.2 独立 runtime 验证（`verify-router-split.mjs`，对构建产物 `lib/index.js`）
命令：`node .proof/T-18-router-issue-d031/verify-router-split.mjs`（exit 0；`verify.log` / `assertions.json`）
```
PASS A-prompt — prompt contains schema fields + issue #10 title/body context
PASS A-json — only subRequirements JSON accepted; unrelated JSON rejected
PASS A-invalid-id — nonexistent targetIssueId downgraded to create
PASS A-low-conf — low confidence update downgraded to create
PASS A-update — state=done createdIssues=0 comments=1 llmCalls=1 refs=["fan56/demo#10"]
PASS A-auto-update-reuse — createdIssues=0 comments=2 workers=1 state=in_progress
PASS B-parallel-split — createdIssues=3 tracks=3 dispatches=3 workers=3 state=in_progress refs=["fan56/demo#101","fan56/demo#102","fan56/demo#103"]
PASS B-worker-mandates — worker followups=3; each carries one distinct mandate
PASS B-issue-only — issue_only createdIssues=5 refs=["fan56/demo#104","fan56/demo#105"] workers=3
PASS C-coupled-merge — createdIssues=1 tracks=1 workers=1 note=已创建 1 个独立 Issue fan56/demo#101；已并行派发 1 个 Worker（确定性校验调整 1 处）
PASS D-bad-id-fallback — comments=0 createdIssues=1 note=已创建 1 个独立 Issue fan56/demo#101（确定性校验调整 1 处）
PASS D-low-conf-fallback — comments=0 createdIssues=2
PASS D-invalid-json-router-fallback — createdIssues=2 routerSessions=1 state=routing
PASS D-router-tool-count — router scoped tools=9
SUMMARY 14/14 PASS
```

### 3.3 改前基线对比（同一 `verify-pre-change.mjs` 脚本，分别加载 faf7ff0 构建产物与当前 lib）
- `00-pre-change.log`（faf7ff0）：
  - update 场景：`createdIssues: 1, comments: 0, planLlmCalls: 0`
  - split 场景：`createdIssues: 0, workers: 0, routerSessions: 1, planLlmCalls: 0, cardState: "routing"`
- `03-post-change-compare.log`（a5770a0）：
  - update 场景：`createdIssues: 0, comments: 1, planLlmCalls: 1`
  - split 场景：`createdIssues: 2, workers: 2, routerSessions: 0, planLlmCalls: 1, cardState: "in_progress"`
- 结论：改前无 update 识别/拆分能力（重复新建 / 只走 Router 不拆），改后按预期追加评论、并行建 issue 与派工；反向用例（非法 ID/低置信/非预期 JSON）均被确定性兜底降级且不误评目标 issue。

## 4. 断言状态明细
| id | 断言 | 期望 | 证据文件 | 状态 |
|---|---|---|---|---|
| A1 | Prompt 注入已有 issue 上下文与 schema 字段 | 含 targetIssueId/dependsOn/parallelizable/files/force_new 及 #10 标题正文 | verify.log | PASS |
| A2 | 非拆分 JSON 不按拆分计划解析 | `{"decision":"single"}` 被拒绝 | verify.log | PASS |
| A3 | 非法 targetIssueId / 低置信 update 降级 | 均 action=create 且无 targetIssueId | verify.log | PASS |
| A4 | 更新已有 issue 落库 | 0 新建 / 1 评论（number=10，含正文与 BOT_MARKER）/ Eval / refs 含 #10 | verify.log | PASS |
| A5 | auto update 复用 Track | 0 新建 / 2 累计评论 / 1 Worker / in_progress | verify.log | PASS |
| A6 | 多个独立子需求并行拆分 | 3 issues / 3 tracks / 3 dispatches / 3 workers，卡片 in_progress | verify.log | PASS |
| A7 | 独立子需求 issue_only | 新建 issue 总数 5、refs 2、Worker 仍为 3 | verify.log | PASS |
| A8 | 共享文件强耦合不硬拆 | 1 issue / 1 Track / 1 Worker，合并 mandate 含两段内容，调整 1 处 | verify.log | PASS |
| A9 | 异常 targetIssueId/低置信/非预期 JSON 兜底 | 不评论 99999；回退新建；非预期 JSON 落回 Router 且 9 工具不变 | verify.log | PASS |
| A10 | 改前基线差异 | 改前 update 新建 1 issue/0 评论、split 0 issue/0 Worker；改后分别 1 评论、2 issue/2 Worker | 00-pre-change.log、03-post-change-compare.log | PASS |
| A11 | 全量测试 | 135 tests / 135 pass / 0 fail | gates.log | PASS |
| A12 | 类型检查/构建/smoke | check/build/smoke 全部 exit 0，输出 OK | gates.log | PASS |
| A13 | 新增测试单跑 | 9 tests / 9 pass / 0 fail | gates.log（或单跑输出） | PASS |
| A14 | Router 工具数兼容 | scoped tools = 9 | verify.log / gates.log（9 工具生命周期断言） | PASS |
| R1 | PR 创建、CI/门禁通过并合并 main | PR #10 带 superagent/track:TRK-25 标签与约定 body 标记并 MERGED，merge commit 021e128 | release-verify.log | PASS |
| R2 | 发版与 npm/Release 校验 | 0.3.22 严格高于并发最新 0.3.21；npm latest=0.3.22 且 GitHub Release v0.3.22 非 draft | release-verify.log | PASS |

## 5. 已知限制 / 风险
- update 识别依赖 Router 规划 LLM 的结构化结果，但所有 update 均被确定性白名单/阈值/理由校验约束；LLM 不可用或返回非拆分结构时保持旧行为，不丢需求。
- 评论追加为补充说明（不修改 issue 原标题/正文），避免覆盖人工内容；如需关闭/改标题需另行评审。
- 多 issue 创建/评论为顺序循环调用外部 API（每个单元内创建后快速 dispatch，不等待 Worker 完成），外部 API 失败会保留本地 Track 并记录 Eval。
- 本地运行验证使用 mock GitHub HTTP provider（真实 REST 形状与 token header）模拟外部 issue 列表/创建/评论；真实 PR/CI/发布操作将在第 4 节补充。

## 6. PR / CI / 合并 / 发布记录
- PR：https://github.com/fan56/dsh-superagent/pull/10 （labels: `superagent`, `track:TRK-25`；body 含 `SuperAgent-Track: TRK-25` 与 `<!-- superagent:bot -->`）
- 合并：`021e128222d326e72b14ac9fbdc86b21b163e95b`（Merge pull request #10）；合并前 `origin/main` 仍为 `faf7ff0`，T-17 未提交 PR/未合并（PR #101 在本仓不存在，`sa/t-17` 分支无远端 tracking ref），无需 rebase。
- CI/Actions：`gh api repos/fan56/dsh-superagent/actions/workflows` → `{"total_count":0,"workflows":[]}`；`gh pr checks 10` → `no checks reported`；`gh run list` 为空，仓库无 GitHub Actions CI/release 流水线。以本地 `npm run check && npm test && npm run build && npm run smoke` 全绿作为门禁证据（`gates.log`）。
- 并发版本检查：合并后、发版前再次 `git fetch origin --tags` 并查询 `npm view @aiwayds/dsh-superagent version` → `0.3.21`；`origin/main` package.json 与最高 tag 均为 `0.3.21` → 新版本 `0.3.22`。
- Release commit：`06569e40e4da5cf37735d4c7799cdaeb6c50544a`（`chore(release): v0.3.22 — router existing-issue update detection and parallel split`，仅更新 `package.json` 与 `package-lock.json` 三处版本号）；已推送到 `origin/main`。发版前复跑 `npm run check && npm test && npm run build`：`135 pass / 0 fail`、`build-client: OK`。
- Tag：`v0.3.22`（annotated，远端 `231d45a5a73b548d65b4db66a4d515a5cf49e40d`）已推送。
- GitHub Release：https://github.com/fan56/dsh-superagent/releases/tag/v0.3.22 （`isDraft: false`, `isPrerelease: false`, `createdAt: 2027-01-01T07:37:27Z`）。
- npm 发布：`npm publish --access public --registry=https://registry.npmjs.org` → `+ @aiwayds/dsh-superagent@0.3.22`（exit 0）。`npm pack --dry-run` 清单 62 个文件，无 `.proof`/`proof`/隐藏目录/绝对路径，包含 `lib/router-split.js` 与 `lib/runtime.js`。
- npm registry 最终验证（`release-verify.log`，2027-01-01T07:40:46Z）：`npm view version` → `0.3.22`；`dist-tags.latest` → `0.3.22`；registry metadata `latest=0.3.22 has0.3.22=true`；tarball `dsh-superagent-0.3.22.tgz` HEAD `status=200`。
- 本地离线完整证据：`/Users/qingguee/repo/doc/dsh-superagent/proof/_worktrees/dsh-superagent--t-18-router-issue-d031/router-issue-split/`（含本报告副本、`00-pre-change.log`、`gates.log`、`verify.log`、`assertions.json`、`release-verify.log`、`03-post-change-compare.log`、`pack-dry-run.json`）。
