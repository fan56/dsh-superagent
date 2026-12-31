# @aiwayds/dsh-superagent

Single-entry multi-workspace **SuperAgent** dashboard plugin for **DeepSeek Harness Desktop**.

- **左侧栏 `SuperAgent` 入口 & 四分页 Dashboard**：指挥台（需求卡片流 → Router 转化/待拍板 → Workers/Sessions 实时卡片 + 底部输入栏）、🙋 提问队列、📊 监控与效能、Workspace & 设置。
- **双 Preset 架构**：`superagent-router`（只读协调与派单，绝不写代码）+ `superagent-worker`（10s 短超时 shell 便于插话，**默认开启 `dsh-orchestrator`**）。
- **持久化 🙋 `ask_user` 队列**：先落盘再路由，接入 `dsh-ask-router` 多端竞答（先答先得），安全/审批问题硬闸门强制转人工，重启自动恢复为 `continued`。Worker 消息以用户来源进入 Orchestrator，需要澄清时按 `grilling` / `wayfinder` 纪律发问，问答与「回复会话」统一收敛在 Issue 详情内完成（Issue 为持久业务载体，绑定主执行 session 与澄清消息流）。
- **可选 Decision 快速决策层**：默认关闭（纯 LLM）；提供方限定为 `opencode go` / `TypeSafe` / `openrouter` / `自定义`（OpenAI 兼容，可选 SystemOne 协议），兼容 legacy `small-llm`（宿主 `ctx.llm`），严格 Fail-Open。配置保存在 `<stateDir>/settings.json`，API Key 单独保存在 `<stateDir>/decision-keys.json`（0600 权限），界面仅显示掩码、不回显明文。
- **来源配置（GitHub / GitLab）**：紧凑分段标签页，支持 GitHub.com / GitHub Enterprise、GitLab.com / 自建 GitLab、Token（0600 独立存储，仅显示掩码）、仓库/组织/群组范围、轮询开关与间隔、Test connection 与内联状态提示；GitHub Issue 拉取与状态映射同 GitLab 一并持久化，存量 GitLab 配置平滑保留。
- **输入框图片与 Slash 引用 skill**：支持粘贴 / 拖入 / 选择图片并缩略图预览、移除，随需求经宿主 attachment store 传入执行会话；输入 `/` 弹出环境可用 skill 选择器（模糊搜索、上下键、Enter 插入、Esc 关闭、多选 chip），作为需求正文中的 `/skill-name` 引用提交并在 Router / Orchestrator / Worker 上下文注入「需求指定使用 skill：…（请加载并使用该 skill 完成需求）」提示。
- **全链路埋点与监控**：按天滚动脱敏 NDJSON（`<stateDir>/telemetry/events-YYYY-MM-DD.jsonl`），内置注意力成本、拦截/推翻率、延迟 P50/P95 与 Workspace 效能看板，支持导出 CSV/JSONL。

## Install (Beta)

```bash
dsh plugin --profile desktop add @aiwayds/dsh-superagent@beta
```

Restart DSH Desktop after installing. Click **SuperAgent** in the left sidebar.

## Development

```bash
npm run check   # tsc --noEmit
npm run lint    # repository static check (tsc --noEmit)
npm run build   # tsc + classic-script client check
npm test        # unit + integration tests
npm run smoke   # host boot smoke against scratch dir
```

## License

Apache-2.0
