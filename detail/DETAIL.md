### [Give it a Star on GitHub](https://github.com/fan56/dsh-superagent/stargazers) · [Follow the author on Xiaohongshu](https://xhslink.cn/o/Qf1iWPJZiM)

![SuperAgent feature preview](preview.svg)

One dashboard for every workspace. Route requests with a read-only Router, run
parallel Workers, and settle every question inside the Issue that asked it.

## Highlights

- **Six tabs in one sidebar entry:** Overview, Sources, Triggers, Evaluation,
  Execution and Settings.
- **A read-only Router that dispatches without duplicating work.** Follow-ups
  attach to the existing session, ambiguous matches ask you to pick, status
  chat is answered directly, and only new tasks get a Worker.
- **Workers run in parallel** with `dsh-orchestrator` on by default and an
  isolated git worktree when the target is a repository.
- **Questions are persisted before routing.** Security and approval questions
  always go to a human; unanswered questions survive a restart and late
  answers still reach the waiting session.
- **Clarifications stay inside the Issue.** A local Track (`TRK-n` /
  `TRACK.md`) binds the primary session and its clarification stream; reply
  from the Issue composer.
- **GitHub and GitLab sources** with masked tokens, polling, label / @mention
  filters, connection testing and per-repo monitoring.
- **Images and `/` skill references** in the composer, delivered with the
  request to the execution session.
- **Optional Decision layer, off by default**, strictly fail-open, plus redacted
  daily telemetry and JSONL / CSV export.

## Demo

![SuperAgent Overview with attention cards, live tasks, and the bottom composer](screenshots/overview.png)

Overview: attention cards, live tasks, and the bottom composer.

![SuperAgent Issue detail with worker sessions, clarification history and the composer dock](screenshots/issue-composer.png)

Execution: sessions, proof verdict and clarifications inside one Issue.

![SuperAgent Sources page with GitHub selected, masked token and repo monitors](screenshots/source-github.png)

Sources: GitHub / GitLab segmented setup with masked tokens and repo monitors.

## Install

**Web**

```bash
dsh plugin --profile web add @aiwayds/dsh-superagent
```

**Desktop**

```bash
dsh plugin --profile desktop add @aiwayds/dsh-superagent
```

Restart the app after installing.

## Where to start

| Where | What to do |
|---|---|
| Overview | Click to expand the single-line bottom composer, then type a request; attach images or type `/` to reference a skill. |
| Execution | Open a Track / Issue to follow sessions, proof and clarifications; reply from the Issue composer. |
| Sources | Enable GitHub or GitLab, save a token, test the connection and toggle repos. |

Full documentation: [Configuration and reference](https://github.com/fan56/dsh-superagent/blob/main/docs/configuration.md) · [README](https://github.com/fan56/dsh-superagent/blob/main/README.md) · [License](https://github.com/fan56/dsh-superagent/blob/main/LICENSE)
