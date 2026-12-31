One entry for all your workspaces. A router turns what you type into tasks, Workers run them in parallel (with Orchestrator on by default), and every question a Worker asks is queued so nothing is lost.

## Highlights

- **One dashboard.** A SuperAgent page in the sidebar: requests flow in on the left, the router's hand-off in the middle, Workers and their sessions on the right.
- **Attention-aware.** Workers decide technical details on their own. Only security and real requirement questions reach you, as a queue with a raised-hand marker on the session that is waiting.
- **Clarifications stay inside the Issue.** An Issue is a durable LocalTrack carrier bound to its primary execution session and a clarification message stream; running/pending sessions show up in the Issue list and detail, and picking an option or replying sends the answer back to the waiting session.
- **Orchestrator by default.** Workers use a planner → executor → review loop; pick the combination in Settings.
- **Pick models from lists.** Router, Worker and Decision models are chosen from your live provider catalog, not typed by hand.
- **Optional Decision layer, off by default.** A fast decision model can pre-screen requests and questions; when off, no decision calls are made.
- **Built-in monitoring.** Redacted daily telemetry, a metrics tab and CSV / JSONL export help you tune how often you get interrupted.

## Where things are

- **Settings → Router & Execution:** concurrency, Router model, Orchestrator combination, Worker model.
- **Settings → Questions & Attention:** how Worker questions are filtered, and the pre-screen timeout (seconds).
- **Settings → Decision:** backend, model and timeout (seconds).
