Gate: T-31-POLL-CONCURRENCY
Result: PASS
Assertion status: 9/9 PASS

# T-31 来源内轮询并发数支持配置（默认 5，范围 1–50）

日期：2027-01-02（Asia/Shanghai）
分支：`sa/t-31-5-1-50-main-26cb`（基于 `main` `c9218e0`）
需求原文：`改成可以配置， 默认 5 个， 范围是 1-50` / `做成 PR，合并到 main`

## 改动摘要

| 文件 | 改动 |
|---|---|
| `src/types.ts` | `SuperAgentSettings` 新增 `githubPollConcurrency` / `gitlabPollConcurrency` |
| `src/config.ts` | `DEFAULT_SETTINGS` 与 `Config` schema 默认 5；`resolveSettings` 用 `numOr` + `Math.max(1, Math.min(50, ...))` clamp 为整数 1–50（0→1，>50→50，非法值回退 5） |
| `src/panel-rpc.ts` | `config/update` 白名单加入两个新键 |
| `src/client.ts` | 来源配置页 GitHub/GitLab 分段各新增「轮询并发数（1–50）」数字输入框（`data-testid="source-poll-concurrency"`），随「保存配置」提交 `config/update` |
| `src/runtime.ts` | `pollGitHubNow` / `pollGitLabNow` 内串行 `for...of await` 改为有界 worker pool（动态读取当前来源的 `*PollConcurrency`，默认 5，范围 1–50）；保留 provider 级 `githubPolling` / `gitlabPolling` single-flight 守卫、per-repo try/catch 错误隔离与轮末 `store.save()` |
| `src/github.ts` | `githubApiRequest` 增加 429 / 限流类 403 识别、`Retry-After`（秒/HTTP-date，含 0）与 `x-ratelimit-reset` 解析（单次等待上限 60s）、按 API base 共享冷却（`githubRateLimitCooldown`），GET 最多 3 次尝试（2 次重试）；普通 403 与非 GET 429 不重试，保留 `GitHub API HTTP <status>` 错误文案 |
| `src/gitlab.ts` | `gitlabApiRequest` 对称处理：`Retry-After` / `RateLimit-Reset` 解析、按来源 host 共享冷却（`gitlabRateLimitCooldown`），token 模式 GET 有限重试；`glab` 子进程分支识别 429/rate limit 错误并写入冷却 |
| `docs/configuration.md` / `docs/configuration.zh-CN.md` | 记录 `githubPollConcurrency` / `gitlabPollConcurrency`（默认 5，范围 1–50） |
| `test/poll-concurrency.test.mjs` | 新增 6 个测试用例（见下） |

## 断言状态（9/9 PASS）

1. **PASS** — `resolveSettings({})` 两键默认 5；`0`/`-2` clamp 到 1；`51`/`999` clamp 到 50；`7.9` 取整为 7；`'abc'`/`NaN` 回退 5；GitHub 与 GitLab 互不影响（`resolveSettings` 单测）。
2. **PASS** — `config/update` RPC 接受 `githubPollConcurrency: 12, gitlabPollConcurrency: 0` → 返回 `12` / `1`；新建 runtime 实例读回同样的持久化值。
3. **PASS** — GitHub 来源默认并发峰值为 5（8 个启用仓库，mock server 统计 `/issues` in-flight 峰值）。
4. **PASS** — GitHub 来源 `githubPollConcurrency: 3` 峰值 3、`1` 峰值 1；轮询进行中再次调用 `pollGitHubNow()` 被 single-flight 跳过并返回 `{pulled:0, filtered:0, errors:[]}`，不推高并发峰值。
5. **PASS** — GitHub 单仓库 `/issues` 返回 500 时仅该 monitor `status='warn'` 且 `errors.length=1`，其余仓库 `healthy`（per-repo 错误隔离）。
6. **PASS** — GitLab 来源默认并发峰值为 5（8 个启用仓库）；`gitlabPollConcurrency: 2` 峰值 2。
7. **PASS** — GitHub GET 429 + `Retry-After: 0` 后 200 成功且共 2 次请求；403 + `x-ratelimit-remaining: 0` 后 200 成功且共 2 次请求；普通 403（`Forbidden`）仅 1 次请求并抛 `GitHub API HTTP 403`；POST 429 不重试（1 次请求，抛 `GitHub API HTTP 429`）。
8. **PASS** — GitLab GET 429 + `Retry-After: 0` 后 200 成功且共 2 次请求；两个并发 GitHub GET 命中共享冷却（首个 429 + `Retry-After: 1`），后续重试请求均在首个 429 响应后 ≥900ms 才到达。
9. **PASS** — 构建产物 `lib/client.js` 包含 `source-poll-concurrency`、`githubPollConcurrency`、`gitlabPollConcurrency`；类型检查、构建、全量单测、真实 Cordis 启动 smoke 全部通过。

## 原始日志与命令

| 命令 | 结果 | 原始日志 |
|---|---|---|
| `npm run check` | exit 0（tsc 无报错） | `.proof/T-31-poll-concurrency/check.log` |
| `npm run build` | exit 0，`build-client: OK — lib/client.js verified as classic script` | `.proof/T-31-poll-concurrency/build.log` |
| `node --test test/poll-concurrency.test.mjs` | 6 tests / 6 pass / 0 fail | `.proof/T-31-poll-concurrency/concurrency-test.log` |
| `npm test` | 220 tests / 220 pass / 0 fail（exit 0） | `.proof/T-31-poll-concurrency/test.log` |
| `npm run smoke` | exit 0，`smoke-boot: OK — plugin mounted, awaited, and disposed cleanly on real Cordis context` | `.proof/T-31-poll-concurrency/smoke.log` |

关键输出摘录：

```
ℹ tests 220
ℹ pass 220
ℹ fail 0
```

```
ℹ tests 6
ℹ pass 6
ℹ fail 0
```

```
smoke-boot: OK — plugin mounted, awaited, and disposed cleanly on real Cordis context
```

## 风险与说明

- 来源间（GitHub 与 GitLab 之间）仍各自独立并发，本次只增加「同一来源内多仓库」并发配置，默认 5；上限 50 已被 clamp 保护。
- 限流保护为最小实现：按 API base / host 共享冷却，GET 最多重试 2 次，单次等待上限 60s；未引入 ETag 条件请求（不在本 Ticket 范围）。
- `glab` 子进程分支仅记录冷却，不自动重试子进程调用。
- 全量测试与 smoke 本机全部通过；最终合并仍需 SuperAgent 的受控 `mergeAuthorization` 流程（本报告不替代用户合并授权）。
