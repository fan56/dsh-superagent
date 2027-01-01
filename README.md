<div align="center">
  <img src="icon.svg" width="72" height="72" alt="SuperAgent icon">
  <h1 align="center">@aiwayds/dsh-superagent</h1>
  <p>One dashboard for every workspace.<br>Route requests, run parallel Workers, and settle questions inside the Issue that asked them.</p>
  <p>
    <a href="https://www.npmjs.com/package/@aiwayds/dsh-superagent"><img src="https://img.shields.io/npm/v/@aiwayds/dsh-superagent" alt="npm version"></a>
    <img src="https://img.shields.io/badge/license-Apache_2.0--NC-blue" alt="license">
  </p>
  <p><strong>English</strong> | <a href="README.zh-CN.md">简体中文</a></p>
</div>

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-superagent/stargazers">Give it a Star on GitHub</a>,<br>and follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a>.</h3>
</div>

## Highlights

- **One sidebar entry, six tabs.** SuperAgent opens a full dashboard — Overview, Sources, Triggers, Evaluation, Execution and Settings — instead of scattering work across separate chats.
- **A read-only Router that never duplicates work.** A single Router session inspects, classifies and dispatches: follow-ups attach to the existing session, ambiguous matches ask you to pick, status chat is answered directly, and only genuinely new tasks get a Worker.
- **Parallel Workers, Orchestrator on by default.** Workers run with `dsh-orchestrator` enabled and get an isolated git worktree when the target is a repo, so parallel tasks don't step on each other.
- **Questions are never lost.** Every Worker `ask_user` is persisted before it reaches a queue; security and approval questions always go to a human. After a restart, unanswered questions are marked `continued` and a late answer still reaches the session.
- **Clarifications stay inside the Issue.** Each local Track (`TRK-n` / `TRACK.md`) binds its primary execution session and clarification stream. Reply in the Issue composer — reply to session, smart dialog, report-only question, or direct dispatch.
- **GitHub and GitLab sources.** Segmented provider setup for github.com / Enterprise and gitlab.com / self-hosted: masked tokens, polling, label / @mention filters (off by default), Test connection, and per-repo sub-monitoring. GitLab can also authenticate through the `glab` CLI. Sources create Tickets under a trust whitelist and a bounded remote queue (5 running by default); relationship labels like `track:*` / `issue:#*` are no longer written — see [docs/ticket-model.md](docs/ticket-model.md).
- **Images and `/` skill references.** Paste, drop or pick images with preview and removal; type `/` to reference environment skills as multi-select chips. References travel into Router / Worker prompts as "load and follow this skill" instructions.
- **Optional Decision layer, off by default.** Point it at `opencode go`, `TypeSafe`, `openrouter` or a custom OpenAI-compatible endpoint; it fails open and never blocks a flow. Redacted daily telemetry, 7-day metrics and JSONL / CSV export round out the tooling.

## Demo

<a href="detail/screenshots/overview.png"><img src="detail/screenshots/overview.png" width="640" alt="SuperAgent Overview with attention cards, live tasks, and the bottom composer"></a>

Overview: attention cards, live tasks, and the bottom composer.

<a href="detail/screenshots/source-github.png"><img src="detail/screenshots/source-github.png" width="640" alt="SuperAgent Sources page with GitHub selected, masked token, polling settings and repo monitors"></a>

Sources: GitHub / GitLab segmented setup with masked tokens and repo monitors.

<a href="detail/screenshots/issue-composer.png"><img src="detail/screenshots/issue-composer.png" width="640" alt="SuperAgent Issue detail with worker sessions, clarification history and the composer dock"></a>

Execution: an Issue's sessions, proof and clarification history, with the composer dock.

<a href="detail/screenshots/decision-settings.png"><img src="detail/screenshots/decision-settings.png" width="640" alt="SuperAgent Decision and telemetry settings with the Decision layer switched off by default"></a>

Settings: Decision layer off by default; telemetry on.

Want to click around? Open the offline interactive mock at [docs/superagent-preview.html](docs/superagent-preview.html).

## Install

**Web**

```bash
dsh plugin --profile web add @aiwayds/dsh-superagent
```

**Desktop**

```bash
dsh plugin --profile desktop add @aiwayds/dsh-superagent
```

Restart the app after installing, then click **SuperAgent** in the sidebar. If the Desktop profile is managed by the app and the CLI refuses to install into it, use Desktop's Plugins page, or quit Desktop and re-run the command.

## Turn it on

| Where | What to do |
|---|---|
| Overview | Click the single-line bottom composer to expand it, then type a request. Pick a workspace, a multi-repo local Track, a new blank project, or a temporary sandbox; paste images or type `/` to reference a skill. |
| Execution | Open a Track / Issue to see its sessions, proof verdict and clarification history. The Issue composer replies to the bound session or dispatches a follow-up. |
| Sources | Enable GitHub or GitLab, save a token, test the connection and toggle repos. New issues / comments that match the label or @mention rules land in Triggers. |

## More details

- [Configuration and reference](docs/configuration.md) ([简体中文](docs/configuration.zh-CN.md)) — all 66 settings, state directory layout, routing rules, sources, Decision layer and notifications.
- [Plugin page detail](detail/DETAIL.md) ([简体中文](detail/DETAIL.zh-CN.md)) — the compact in-app plugin description.

## Development

```bash
npm ci
npm run check && npm test
npm run smoke
```

## License

**Apache 2.0-NC License** — SPDX `LicenseRef-Apache-2.0-NC`. This is a modified
derivative of Apache License 2.0 with **Section 10 — No Claude Exclusion and
Reservation of Rights**: no license or right of any kind is granted to Anthropic,
PBC, its affiliates, or Claude-family models / crawlers / tools to access, copy,
train on, evaluate or otherwise use the Work, including a no pass-through rule.
See [LICENSE](LICENSE) for the full text (including the upstream
`try-works/apachenc` reference).

<div align="center">
  <p><strong>If SuperAgent saves you time</strong></p>
  <p><a href="https://github.com/fan56/dsh-superagent/stargazers">Star it on GitHub</a> · <a href="https://xhslink.cn/o/Qf1iWPJZiM">Follow the author on Xiaohongshu</a></p>
  <p><sub>Apache 2.0-NC License · <a href="https://github.com/fan56/dsh-superagent">fan56/dsh-superagent</a></sub></p>
</div>
