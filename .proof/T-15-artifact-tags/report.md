Gate: ARTIFACT-TAGS-E2E
Result: PASS
Assertion status: 14/14 PASS

# T-15 任务/Issue 产物标签（PR / MR / Release）验证报告

日期：2026-12-31（Asia/Shanghai）  
分支：`sa/t-15-issue-pr-mr-release-204c`（最终基于 `origin/main` `73cbfd0`，已包含 T-13/T-14 合并；rebase 后全量门禁复跑通过）  
范围：dsh-superagent 任务/Issue 卡片展示 PR / MR / Release 产物标签，单元/组件测试、类型检查、构建、真实 Chromium UI 证据。

## 结论

- 任务/会话卡片可同时并排显示多个产物标签：`PR #101` Open 绿色、`PR #102` Merged 紫色、`PR #103 Draft` 黄色带 Draft 徽标、`PR #104` Closed 灰色、`MR !55` Merged 紫色、`MR !77 Draft` 黄色带 Draft 徽标、`Release v0.1.2` teal 色。
- 无产物卡片不渲染任何标签。多标签 `flex-wrap: wrap` 且 `max-width: 100%`，1280 / 800 / 560px 视口均不撑破卡片（560px 实测折 2 行）。
- 点击标签在新标签页打开精确外部 URL（实测新 tab `http://127.0.0.1:50244/fan56/dsh-superagent/pull/101`），原页面仍停留在执行列表、未进入详情；点击卡片普通区域仍正常进入 Issue 验收台详情。
- 数据来源：`reportFile` 完整报告（mtime 缓存）、`lastSummary`、会话 `assistant/message` 与 `tool/result` 事件文本提取的 `artifactUrls`、已有 `deliverables.mrs`、GitLab `related_merge_requests`。实时状态由后台任务通过 GitHub/GitLab API 富化，带 TTL/失败负缓存，不阻塞每 5 秒的 snapshot 轮询。
- 无新增依赖、未修改版本号（仍为 0.3.19）、未触碰其他任务 worktree。

## 改动文件

后端/共享：
- `src/types.ts`：`TaskArtifactKind` / `TaskArtifactStatus` / `TaskArtifact`；`ManagedSession.artifactUrls`、`ManagedSession.artifacts`、`LocalTrackRecord.artifacts`（仅快照计算，不落库）。
- `src/artifacts.ts`（新）：纯解析与合并：`artifactKeyOf`、`extractArtifactRefsFromText` / `FromTexts`、`extractTextFromEvent`、`mergeTaskArtifacts`、`sortTaskArtifacts`。
- `src/github.ts`：`fetchGitHubPull`（复用 `mapGitHubPrStatus` 与 `githubApiRequest`）。
- `src/gitlab.ts`：`mapGitLabMrStatus`（`fetchIssueRelatedMrs` 复用）、`fetchMergeRequest`。
- `src/index.ts`：导出上述 helper 与纯函数。
- `src/runtime.ts`：
  - 事件捕获：`assistant/message`、`tool/result` 提取 PR/MR/Release URL 并去重写入 `artifactUrls`（最多 30 条，不新增磁盘写、不改 `updatedAt`）。
  - `snapshot()` 同步计算会话/Issue 产物（本地 URL 立即返回；Release 默认 `Released`，PR/MR 未查询时 `Unknown` 以 accent 色显示、仍可点击）；无产物不附加空字段。
  - `refreshArtifactsNow()` 单飞合并、不抛错：事件回填（每会话 5 分钟内最多一次，最多 3 个会话，读末尾 1500 条事件）；PR/MR 实时状态批量查询（每批 8 个、最多 24 个）；GitLab Issue related MR（最多 6 个、TTL 缓存）；Open/Draft TTL 60s、Merged/Closed/Released TTL 300s、失败负缓存 120s。
  - `snapshotAsync()` 末尾 `void refreshArtifactsNow()` 非阻塞触发，下次 5 秒轮询显示最新状态。
  - host 校验：GitHub/GitLab API 只在来源 host 与配置的 provider host 一致时查询，防止把 token 发到其他 host 或查错实例。
- `src/client.ts`：
  - CSS：`.sa-artifact-tags`（flex-wrap、gap 4px、min-width 0、max-width 100%）、`a.sa-artifact-tag`（no underline、hover 可读、dark 主题适配）、Draft 小字徽标。
  - 纯函数 `artifactTagView`：label、tone、`isDraft`、中文 tooltip（类型/状态/repo/title/点击在新窗口打开）。
  - `renderArtifactTags`：`<a href target="_blank" rel="noopener noreferrer" data-artifact-key>`，标签和容器均 `stopPropagation`。
  - 挂载点：概览「需要我处理」卡片（提问/失败/评审 Track/评审 Session）、Issue 详情标题区、Issue 详情关联会话行、子报告卡、Session 详情标题、执行页 Issue 列表卡、执行页会话卡（加 `data-session-card` 便于测试）。

测试与证据：
- `test/artifact-tags.test.mjs`（新，7 tests）：解析/去重/排序/标点与排除、事件文本提取、合并优先级、GitHub/GitLab 状态映射、runtime 状态富化与 TTL、失败/未配置降级、`artifactTagView` 与 CSS 契约。
- `test/client-interaction.test.mjs`（+2 tests）：无产物不渲染；多标签去重/状态色/`target=_blank`/`rel`/`href`/点击阻止冒泡且卡片不跳转、普通点击进入详情、概览评审卡标签、CSS 换行契约。
- `.proof/T-15-artifact-tags/`：`report.md`、`execution-artifacts-light.png`、`execution-artifacts-dark.png`、`overview-artifacts.png`、`verify-ui.mjs`、`baseline.log`、`gates.log`、`dom-assertions.json`、`narrow-800.json`、`narrow-560.json`、`detail-view.json`、`ttl-cache-check.log`、`provider-requests.json`。

## 测试与门禁（原始输出）

基线（rebase `origin/main` 后、改代码前）——`baseline.log`：
```
ℹ tests 114
ℹ pass 114
ℹ fail 0
```

最终全量门禁——`gates.log`（命令：`npm run check && npm test && npm run build && npm run smoke`，退出码 0）：
```
> tsc --noEmit -p tsconfig.json            # 无错误
ℹ tests 123
ℹ pass 123
ℹ fail 0
build-client: OK — lib/client.js verified as classic script
smoke-boot: OK — plugin mounted, awaited, and disposed cleanly on real Cordis context
```
单独测试文件结果：`node --test test/artifact-tags.test.mjs` → 7 tests / 7 pass / 0 fail；`node --test test/client-interaction.test.mjs` → 18 tests / 18 pass / 0 fail。

## 真实浏览器 UI 验证

Harness：`.proof/T-15-artifact-tags/verify-ui.mjs`
- 真实 Node `SuperAgentRuntime` + 真实 `lib/client.js`（构建产物）+ `scripts/e2e-t8-runtime.js` 浏览器 DOM 渲染；
- 本地 mock provider 提供 GitHub `/api/v3/repos/.../pulls/{101,102,103,104}` 与 GitLab `/api/v4/projects/gl%2Frepo/merge_requests/77`、`issues/9/related_merge_requests`；
- 校验 `Authorization: Bearer` / `PRIVATE-TOKEN`，seed 2 个 Track（多产物 `TRK-M1`、无产物 `TRK-EMPTY`）与 3 个 session；
- `await runtime.refreshArtifactsNow()` 预热首屏状态（provider warmed 6 requests）。

Chromium 通过 agent-browser 0.45.0 驱动（viewport 1280×900、800×900、560×900；浅色/深色 `data-ds-dark-theme`）。

### 断言明细（14/14 PASS）

| # | 断言 | 结果 | 证据 |
|---|---|---|---|
| 1 | 解析/事件提取/合并/状态映射/runtime 富化/TTL/降级/客户端映射 7 项单测全过 | PASS | `node --test test/artifact-tags.test.mjs`（7 pass / 0 fail） |
| 2 | 组件交互测试（含新增 2 条 + 既有 16 条）全过 | PASS | `node --test test/client-interaction.test.mjs`（18 pass / 0 fail） |
| 3 | `tsc --noEmit` 通过 | PASS | `gates.log` |
| 4 | `npm test` 全量 123 tests / 0 fail | PASS | `gates.log` |
| 5 | `npm run build` 且 `build-client: OK`（classic script 校验） | PASS | `gates.log` |
| 6 | `npm run smoke` 真实 Cordis 挂载/卸载通过 | PASS | `gates.log` |
| 7 | 浏览器执行列表：`TRK-M1` 卡片渲染 7 个唯一标签（PR #101 Open/ok、PR #102 Merged/purple、PR #103 Draft/warn+Draft、PR #104 Closed/无 tone、MR !55 Merged/purple、MR !77 Draft/warn+Draft、Release v0.1.2/teal） | PASS | `dom-assertions.json` |
| 8 | 无产物对照：`TRK-EMPTY` 卡片 0 标签、`sess_ui_empty` 会话卡 0 标签 | PASS | `dom-assertions.json` |
| 9 | 会话卡 `sess_ui_a` 仅显示自身 5 个产物；Issue 卡跨两个 session 去重聚合并增加 MR !77/MR !55 | PASS | `dom-assertions.json`（`sessionCards` / `cards`） |
| 10 | 点击标签打开新 tab 精确 URL（`http://127.0.0.1:50244/fan56/dsh-superagent/pull/101`）；切回原 tab 后仍为执行列表、`detail:false`、`trackCards:2` | PASS | 下方原始输出 |
| 11 | 点击卡片普通区域进入 `ISSUE · 主验收台` 详情，详情内标签仍渲染（15 个，含跨区块） | PASS | `detail-view.json` |
| 12 | 排版：1280 px 卡片 `overflow:true`、`flexWrap:wrap`、`maxWidth:100%`；800 px `overflow:true`；560 px `rows:2`、`wrapHeight:44`、`docOverflow:true` | PASS | `dom-assertions.json`、`narrow-800.json`、`narrow-560.json` |
| 13 | TTL 缓存：客户端一轮 snapshot 轮询（`snapshotPolls 20→21`）期间 provider 请求数保持 `11→11`，未重复打 provider API | PASS | `ttl-cache-check.log`、`provider-requests.json` |
| 14 | 截图：浅色执行列表、深色执行列表、概览评审卡，人工查看颜色对比与排版正常 | PASS | 下方三张 PNG + `execution-artifacts-light.png` / `execution-artifacts-dark.png` / `overview-artifacts.png` |

### 原始输出摘录

标签点击新 tab（agent-browser）：
```
✓ Done
  [t1] 127.0.0.1:50251 - http://127.0.0.1:50251/
→ [t2] 127.0.0.1:50244/fan56/dsh-superagent/pull/101 - http://127.0.0.1:50244/fan56/dsh-superagent/pull/101
```
切回 `t1` 并关闭 `t2` 后：
```
{
  "detail": false,
  "tab": "execution",
  "trackCards": 2
}
```

`dom-assertions.json` 摘要：
```json
{
  "viewedTab": "execution",
  "tagCount": 12,
  "flexWrap": "wrap",
  "maxWidth": "100%",
  "cards": [
    { "id": "TRK-M1", "n": 7, "overflow": true,
      "texts": ["PR #101", "PR #102", "PR #103Draft", "PR #104", "MR !55", "MR !77Draft", "Release v0.1.2"] },
    { "id": "TRK-EMPTY", "n": 0, "overflow": true, "texts": [] }
  ],
  "sessionCards": [
    { "id": "sess_ui_empty", "tags": [] },
    { "id": "sess_ui_a", "tags": ["PR #101", "PR #102", "PR #103Draft", "MR !55", "Release v0.1.2"] }
  ]
}
```
其中每个 `<a>` 的 `target:"_blank"`、`rel:"noopener noreferrer"`，`href` 精确指向对应 GitHub/GitLab URL，`className` 分别为 `sa-tag sa-artifact-tag mono ok|purple|warn|teal`（Closed 为 `sa-tag sa-artifact-tag mono`），tooltip 形如 `PR · Merged · fan56/dsh-superagent · Merge artifact extraction · 点击在新窗口打开`。

`narrow-560.json`：
```json
{ "docOverflow": true, "overflow": true, "rows": 2, "viewport": 560, "wrapHeight": 44 }
```
`ttl-cache-check.log`：
```
providerRequests before=11 after=11; snapshotPolls before=20 after=21
```

## 截图

浅色执行列表（多条标签并排 / 换行，无产物对照卡紧随其后）：

![execution list light](execution-artifacts-light.png)

深色主题（`data-ds-dark-theme`）：

![execution list dark](execution-artifacts-dark.png)

概览「需要我处理」评审卡（Track 聚合 7 个标签）：

![overview review card](overview-artifacts.png)

## 设计说明

- **标签格式**：GitHub `PR #123`、GitLab `MR !123`、Release `Release v0.1.2`（tag 保留原文，URL 编码的 tag 在文案中解码）。
- **状态与颜色**：Open → `ok`（绿）；Merged → `purple`（紫）；Draft → `warn`（黄）并附加 `Draft` 小字徽标；Closed → 默认灰；Release → `teal`（青）；未知/查询中 → `accent` 色且 tooltip 标注「状态未知或查询中」。颜色复用现有 `.sa-tag` 语义 token，浅/深色主题均自动适配。
- **排序与去重**：按类型 `pr → mr → release`；PR/MR 按编号升序、Release 按 tag 字典序；同 host+repo+kind+编号/tag 全局去重（`artifactKeyOf`）。Track 跨关联 session 聚合去重。
- **点击行为**：原生 `<a target="_blank" rel="noopener noreferrer">`；标签自身与 `.sa-artifact-tags` 容器均 `stopPropagation`，因此点击不触发卡片详情跳转；中键/Cmd 点击等原生行为保留。
- **数据来源可靠性**：不猜分支名；只识别明确的 PR/MR/Release URL 与已有的 GitLab related MR / deliverables 数据。GitHub/GitLab 查询复用现有客户端与 token 存储，`glab` 认证模式也可用；来源 host 必须与配置 host 一致才发请求。
- **缓存策略**：报告文件按 `mtime+size` 缓存；状态查询在 `snapshotAsync` 后台触发（不阻塞 5 秒轮询），Open/Draft 60s、Merged/Closed/Released 300s、失败 120s 负缓存，单次最多 24 个 PR/MR 分 3 批、6 个 related MR、3 个事件回填会话，避免打满 GitHub/GitLab API。

## 已知限制 / 风险

- 仅识别 GitHub `/pull/<n>`、GitHub `/releases/tag/<tag>`、GitLab `/-/merge_requests/<iid>`、GitLab `/-/releases/<tag>` 明确 URL；`/issues/`、Release 列表页、非 http(s) 链接不产生产物标签。仅存在于 branch 名或自定义文本中的关联不会被猜测。
- 未配置对应 token（或使用 GitHub 但来源 host 不匹配 `githubHost`）时，PR/MR 状态保持 `Unknown`（accent 色）但标签仍准确可点；GitLab related MR 需要配置 GitLab（token 或 glab）。API 失败时沿用上次已知状态（若有），否则保持 `Unknown`，120 秒后才重试。
- 事件回填依赖宿主 `sessionController.resolveAgent(id)` 返回 `agent.session.readEvents()`；宿主不提供该接口时仍可从 `reportFile`、`lastSummary` 与实时事件流提取。
- 产物 URL 在会话记录中最多保留 30 条（`artifactUrls`），超出的以 `artifactStatusCache` 的 TTL 为限不再追踪。
- 本验证的 GitHub/GitLab provider 为本地 mock HTTP 服务（真实 token 校验与真实 JSON 形状），未连接公网 GitHub/GitLab；真实 API 字段形状由 `fetchGitHubPull`/`fetchMergeRequest`/`fetchIssueRelatedMrs` 的单元测试 mock 响应覆盖。
