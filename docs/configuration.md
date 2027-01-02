# Configuration and reference

This page documents every setting, the UI layout, and the runtime behaviour of
`@aiwayds/dsh-superagent`. Facts here were checked against `src/config.ts`,
`src/client.ts`, `cordis.patch.yml`, and `src/runtime.ts`.

## UI map

The plugin adds a **SuperAgent** entry to the host sidebar (`sidebar.panellist`)
and a full-page dashboard (`main` slot). The dashboard has six top-level tabs:

| Tab | What it shows |
|---|---|
| 概览 (Overview) | Attention cards (clarify repo, pick session, pending questions, failed workers, review items), live orbit of routing/worker tasks, and the bottom composer dock. |
| 来源 (Sources) | GitHub / GitLab segmented provider page: host, masked token, scope, poll interval, label / @mention rules, Test connection, repository sub-monitoring. |
| 触发 (Triggers) | Request queue with filters (all / user / GitLab issue / GitHub issue / clarify), request state, router note, cancel action. |
| 评估 (Evaluation) | Evaluation log of decision / routing outcomes (`accept` / `attach` / `ignore` / `stop` / `pending`), with filter pills. |
| 执行 (Execution) | Local Track / Issue list and the selected Issue detail: question cards, worker sessions and timeline, proof verdict, report summary, and the Issue composer dock. |
| 设置 (Settings) | Five sub-tabs: `来源（GitHub / GitLab）`, `评估与模型`, `执行与沙箱`, `Decision 与遥测`, `通知与部署`. |

SuperAgent does not register slash commands. Everything runs from the sidebar
page and its composer docks.

### Composer docks

- **Overview composer**: starts as a single-line collapsed bar
  (`输入需求（点击展开，支持 / skill 与图片，Enter 提交）…`); click or focus it to
  expand, and press Esc or the collapse button to return to the compact bar.
  It takes a natural-language request, target workspace / repo
  combobox, new blank project, temporary scratch sandbox, multi-repo selection
  (creates a local Track). Supports pasted / dropped / picked images (PNG, JPEG,
  WebP, GIF; limit is the host attachment store limit, default 8 images and
  10 MB each) and `/` skill references. Images are admitted through the host
  attachment store, never stored as raw base64 in SuperAgent state.
- **Skill references**: typing `/` opens the skill picker (fuzzy filter, arrow
  keys, Enter to insert, Esc to close, multi-select chips). The chosen names stay
  in the request text as `/skill-name` and are also attached to the request card
  as `requestedSkills`; Router, Orchestrator and Worker prompts get an explicit
  "load and follow this skill" instruction. The panel never executes a skill by
  itself.
- **Issue composer** (inside Execution → selected Track/Issue): four modes —
  `回复会话` (send straight to the bound session / pending question),
  `智能对话` (answer from the report or dispatch a follow-up sub-task),
  `仅问报告` (ask only against the stored report and proof),
  `直接派单` (dispatch a follow-up task that reports back to the Track).

## How it works

- **Presets**: `cordis.patch.yml` inserts the host service plus two presets:
  `superagent-router` (read-only coordinator: `tool-fs` with `write: false` and
  `edit: false`) and `superagent-worker` (full coding worker; foreground bash /
  pwsh tool timeout 5000 ms so steered messages reach it quickly).
- **Router tools**: the singleton Router session gets 9 scoped tools —
  `superagent_list_workspaces`, `superagent_list_sessions`,
  `superagent_list_tickets`, `superagent_create_ticket`,
  `superagent_attach_ticket`, `superagent_clarify_attach`,
  `superagent_resolve_request`, `superagent_read_session_status`,
  `superagent_triage_question`. The Router never edits files itself.
- **Routing rules**: follow-up / update / nudge on an existing Ticket goes
  through `superagent_attach_ticket` (directly to that Ticket's Worker);
  ambiguous candidates clarify; status chat and stop requests resolve through
  `superagent_resolve_request` (`stop`); genuinely new tasks create a Ticket
  via `superagent_create_ticket` and dispatch its Worker.
- **Workers**: `dsh-orchestrator` is enabled by default
  (`defaultWorkerOrchestrator: true`, combo `orchestrator`). Git worktree
  isolation is on by default; worktrees live under `<repo>/.superagent-worktrees/`
  or under `worktreeRoot` when set. Dirty / unmerged worktrees are retained.
- **Local Track**: every task anchors on `<tracksDir>/<TRK-n>/TRACK.md` (a local
  durable carrier; default root `~/.dsh/superagent/tracks`). An Issue in the UI
  binds a Track to its primary execution session and clarification message
  stream.
- **Question queue**: every intercepted `ask_user` question is persisted before
  routing. Security / approval / plan-review questions carry
  `hardHumanGate = true` and always go to the human inbox. When `dsh-ask-router`
  (`ctx.askSurfaces`) is mounted, the dashboard registers as a racing surface
  (first answer wins, others settle as `settled_elsewhere`); otherwise it falls
  back to the `user-questions/request` waterfall. Unanswered questions stay in
  state and are marked `continued` after restart, so a late answer is still
  delivered.
- **Decision layer**: off by default. Four providers (`opencode-go`, `typesafe`,
  `openrouter`, `custom`), plus legacy `decisionBackend: small-llm` through the
  host `ctx.llm`. Strictly fail-open: disabled, missing key, timeout or bad JSON
  never throws into routing / question flows.

Ticket state machine, trust whitelist, remote queue and PR claim rules: [ticket-model.md](./ticket-model.md).

## Configuration keys

The plugin's Cordis `Config` schema has 77 keys. UI edits are persisted to
`<stateDir>/settings.json` and merged over the schema defaults at startup.

| Key | Default | Description |
|---|---|---|
| `stateDir` | `~/.dsh/superagent` | State directory. Only settable via Cordis config; persisted settings never override it. |
| `maxConcurrentWorkers` | `10` | Global Worker slot limit (clamped 1–64). |
| `maxConcurrentRemoteTickets` | `5` | Max remote Tickets running a Worker turn (waiting for the user does not count; chat Tickets exempt; clamped 1–64). |
| `maxRemoteIntakeQueue` | `50` | FIFO limit for remote Tickets beyond concurrency (clamped 0–1000); overflow is recorded as `remote_queue_full`. `0` is valid: nothing queues — a new remote Ticket is admitted only when a running slot is free. |
| `maxRemoteTicketStartsPerHour` | `30` | Hourly remote start rate limit (`0` = unlimited; clamped 0–10000). |
| `routerContextAwareAttach` | `true` | Page-context aware attach (plan A); turn off for strict explicit-reference attach. |
| `syncLocalTicketsToRemoteIssue` | `false` | Auto-create remote ledger Issues for chat-sourced Tickets (not a completion requirement). |
| `syncDecisionRequestsToRemote` | `true` | Mirror pending decisions to the linked remote Issue (independent of comment notify switches). |
| `autoCloseRemoteIssueOnComplete` | `false` | Close the linked remote Issue when a Ticket completes. |
| `defaultWorkerOrchestrator` | `true` | Enable `dsh-orchestrator` for new Workers by default. |
| `defaultOrchestratorCombo` | `orchestrator` | Default Orchestrator combination when Orchestrator is enabled. |
| `defaultWorktreeIsolation` | `true` | Give new Workers an isolated git worktree when the target is a git repo. |
| `worktreeRoot` | `""` | Unified worktree directory; empty means `<repo>/.superagent-worktrees/`. |
| `worktreeRetentionDays` | `14` | Worktree retention window (days, clamped 1–365). |
| `worktreeMaxCount` | `200` | Maximum retained worktrees (clamped 1–2000). |
| `routerProvider` | `""` | Provider id for the Router model (chosen from the live catalog). |
| `routerModel` | `""` | Model id for the Router. |
| `routerEffort` | `""` | Optional Router thinking effort. |
| `routerRotateTurns` | `40` | Rotate the Router session after this many turns (clamped 5–200). |
| `routerRotateTokens` | `60000` | Rotate the Router session after this many tokens (clamped 10,000–500,000). |
| `workerProvider` | `""` | Direct Worker provider (used when Orchestrator is off). |
| `workerModel` | `""` | Direct Worker model (used when Orchestrator is off). |
| `workerEffort` | `""` | Optional Worker thinking effort. |
| `questionPolicy` | `human_only` | `human_only` / `router_triage` / `router_first`: whether the Router may pre-answer non-security questions. |
| `routerTriageTimeoutMs` | `15000` | Router pre-triage timeout; on timeout the question escalates to a human (clamped 2,000–120,000). |
| `decisionEnabled` | `false` | Master switch for the Decision layer. When off, no decision model calls are made. |
| `decisionBackend` | `systemone` | `systemone` (default) or legacy `small-llm` (host `ctx.llm`). |
| `decisionSystemOneProvider` | `native` | Legacy System One provider selector (`native` / `go`); auto-mapped to `decisionProvider` on read. |
| `decisionProvider` | `opencode-go` | `opencode-go` / `typesafe` / `openrouter` / `custom`. |
| `decisionBaseUrl` | `""` | Custom provider base URL (OpenAI-compatible by default). |
| `decisionProtocol` | `systemone` | `systemone` or `openai` for the custom provider. |
| `decisionModel` | `""` | Decision model id; empty uses the provider preset default. |
| `decisionEffort` | `""` | Optional Decision thinking effort. |
| `decisionTimeoutMs` | `3000` | Per-call Decision budget (clamped 500–30,000). |
| `decisionSiteIntakeTriage` | `true` | Use Decision to pre-screen incoming requests. |
| `decisionSiteQuestionTriage` | `true` | Use Decision to classify Worker questions. |
| `decisionSiteSessionMatcher` | `false` | Use Decision to match sessions. |
| `decisionSiteDeliveryGate` | `false` | Use Decision as a delivery gate. |
| `decisionConfidenceThreshold` | `0.75` | Minimum confidence to trust a Decision answer (0–1). |
| `decisionMarginThreshold` | `0.15` | Minimum margin between top options (0–1). |
| `telemetryEnabled` | `true` | Write redacted daily telemetry NDJSON. |
| `telemetryRetentionDays` | `30` | Telemetry retention in days (clamped 1–365). |
| `gitlabEnabled` | `false` | Enable GitLab source monitoring. |
| `gitlabHost` | `""` | GitLab base URL (gitlab.com or self-hosted). |
| `gitlabAuthMode` | `token` | `token` (stored PAT) or `glab` (glab CLI login). |
| `gitlabUsername` | `""` | GitLab username used for `@mention` matching. |
| `gitlabAllowInsecureTls` | `false` | Allow insecure TLS for GitLab requests only. |
| `gitlabPollIntervalSec` | `30` | GitLab poll interval in seconds (clamped 10–600). |
| `gitlabPollConcurrency` | `5` | Max repositories polled concurrently within the GitLab source (clamped 1–50). |
| `gitlabWatchIssueCreate` | `true` | React to newly created GitLab issues. |
| `gitlabWatchIssueComment` | `true` | React to new GitLab issue comments. |
| `gitlabRequireLabelOrMention` | `false` | Only trigger when the issue/comment has the label or mentions the username. Truly enforced when true; the toggle persists to `<stateDir>/settings.json` and applies to subsequent polls. |
| `gitlabAllowedAccounts` | `['muse']` | Trusted accounts (condition 1); the repo owner is always included. |
| `gitlabIssueLabels` | `superagent` | Comma-separated labels that trigger a request. |
| `gitlabGroupScope` | `""` | Optional group scope for repository discovery. |
| `githubEnabled` | `false` | Enable GitHub source monitoring. |
| `githubHost` | `https://github.com` | GitHub base URL (github.com or Enterprise). |
| `githubUsername` | `""` | GitHub username used for `@mention` matching. |
| `githubScope` | `""` | Optional owner/org scope for repository discovery. |
| `githubAllowInsecureTls` | `false` | Allow insecure TLS for GitHub requests only. |
| `githubPollIntervalSec` | `30` | GitHub poll interval in seconds (clamped 10–600). |
| `githubPollConcurrency` | `5` | Max repositories polled concurrently within the GitHub source (clamped 1–50). |
| `githubWatchIssueCreate` | `true` | React to newly created GitHub issues. |
| `githubWatchIssueComment` | `true` | React to new GitHub issue comments. |
| `githubWatchPrCreate` | `true` | React to newly opened GitHub PRs. |
| `githubPrLabel` | `superagent` | Static label applied to PRs opened by SuperAgent. |
| `githubRequireLabelOrMention` | `false` | Only trigger when the issue/comment has the label or mentions the username. Truly enforced when true; the toggle persists to `<stateDir>/settings.json` and applies to subsequent polls. |
| `githubAllowedAccounts` | `['muse']` | Trusted accounts (condition 1); the repo owner is always included. |
| `githubIssueLabels` | `superagent` | Comma-separated labels that trigger a request. |
| `newProjectRoot` | `~/workspace/projects` | Root directory for new blank projects (git init) created from the composer. |
| `scratchRoot` | `~/.dsh/superagent/scratch` | Root directory for temporary non-git sandboxes. |
| `tracksDir` | `~/.dsh/superagent/tracks` | Root directory for Local Track folders (`TRK-n/TRACK.md`). |
| `scratchRetentionDays` | `7` | Auto-cleanup age for temporary sandboxes (clamped 1–90). |
| `prepareCommand` | `cd "$DSH_SUPERAGENT_DIR" && echo "mode=$DSH_SUPERAGENT_MODE ticket=$DSH_SUPERAGENT_TICKET"` | Stored shell snippet; not executed by the current runtime. |
| `notifyScope` | `with_done` | `attention_only` / `with_done` / `mute`. |
| `notifyDesktop` | `true` | Browser/Desktop system notification when permission is granted and scope includes done. |
| `notifyGitlabComment` | `true` | Post a completion comment back to the GitLab issue. |
| `notifyGitHubComment` | `true` | Post a completion comment back to the GitHub issue. |
| `notifyFeishuPush` | `false` | Reserved flag; no Feishu push sender is wired in the current runtime. |

## State directory layout

Paths below are relative to `stateDir` unless noted:

- `state.json` — atomic persisted state (requests, sessions, questions, tracks,
  repos, worktrees, evaluations, completions).
- `settings.json` — UI-persisted settings (secrets excluded).
- `decision-keys.json` — Decision API keys, mode 0600; the UI only shows masks.
- `github-token.secret`, `gitlab-token.secret` — Personal Access Tokens, 0600.
- `telemetry/events-YYYY-MM-DD.jsonl` — redacted daily telemetry (secrets
  replaced with `[REDACTED]`, length-bounded).
- `tracks/<TRK-n>/TRACK.md` — Local Track markdown.
- `scratch/` — temporary sandbox directories.
- Session reports and QA history live under `stateDir` as well (report/QA paths
  are derived from the ticket key).

## Sources: GitHub & GitLab

- Both providers share the same canvas: segmented provider switch, host
  (`github.com` / Enterprise, `gitlab.com` / self-hosted), masked token, owner /
  group scope, polling switches and interval, label / @mention filter
  (`Require label or mention`), Test connection and inline status.
- Pollers read open issues and comments, skip bot/self echoes via `BOT_MARKER`
  and bot user checks, and track seen note ids per provider. GitHub triggers use
  `[GitHub ...]` request prefixes, GitLab uses `[GitLab ...]`.
- Repository sub-monitoring: after discovery or manual add, each repo can be
  toggled, polled manually (`全部轮询`), and shows healthy / error status.
- GitLab additionally supports `glab` CLI authentication: detect status, install
  one-click, and login through the CLI. GitHub uses the stored PAT.
- Tokens are redacted from error messages. TLS opt-out is per request and never
  global.

## Decision layer

- Providers and default presets: `opencode go` (`jev-1.14`, SystemOne),
  `TypeSafe` (`jev-1.13.0`, SystemOne), `openrouter`
  (`typesafe/jev-1.13`, SystemOne), `自定义` (OpenAI-compatible default, optional
  SystemOne protocol).
- API keys can come from the saved key file (0600), environment variables
  (`OPENCODE_GO_API_KEY` / `TYPESAFE_API_KEY` / `OPENROUTER_API_KEY`), DSH
  credentials, or macOS Keychain. The UI only shows a mask; it never echoes the
  plaintext key.
- Settings and keys are stored separately: `<stateDir>/settings.json` and
  `<stateDir>/decision-keys.json`.
- Fail-open: when disabled or when a call fails / times out / returns malformed
  JSON, the flow continues with the normal LLM / human path. Telemetry cleanup
  and worktree GC still run on their own timers regardless of the Decision
  switch, so "off" means no Decision model calls, not zero local activity.

## Telemetry and notifications

- Telemetry events are redacted and length-bounded before writing. The
  `Decision 与遥测` settings tab can refresh 7-day attention / execution metrics
  and export JSONL (CSV is also supported by the RPC).
- Completion notifications: when `notifyScope` is `with_done` (or
  `attention_only` for attention cards) and `notifyDesktop` is on, the browser
  shows a system notification if permission was granted. GitHub / GitLab
  completion comments are posted back to the source issue when the
  corresponding flag is on and the provider is configured. Feishu push is not
  wired in this version.

## Development

```bash
npm ci
npm run check   # tsc --noEmit
npm run build   # tsc + client bundle check
npm test        # unit + integration tests
npm run smoke   # host boot smoke against a scratch dir
```

No version bump or publish is performed by these commands.
