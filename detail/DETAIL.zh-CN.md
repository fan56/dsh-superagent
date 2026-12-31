### [给仓库点个 Star](https://github.com/fan56/dsh-superagent/stargazers) · [关注作者的小红书](https://xhslink.cn/o/Qf1iWPJZiM)

![SuperAgent 功能预览](preview.zh.svg)

所有工作区的统一指挥台。由只读 Router 分流需求、Worker 并行执行，并在提出问题的那条 Issue 里完成澄清。

## 亮点

- **一个侧边栏入口，六个页签：** 概览、来源、触发、评估、执行、设置。
- **只读 Router 派单不重复：** 跟进类需求附着到已有会话，多候选时请你点选，状态闲聊直接回答，只有新任务才派 Worker。
- **Worker 并行执行：** 默认开启 `dsh-orchestrator`；目标是 Git 仓库时自动分配独立 worktree。
- **提问先落盘再路由：** 安全与审批问题强制转人工；未答问题重启后保留，迟到的答复仍会送达等待中的会话。
- **澄清在 Issue 内闭环：** 本地 Track（`TRK-n` / `TRACK.md`）绑定主执行会话与澄清消息流，直接在 Issue 输入框回复。
- **GitHub 与 GitLab 来源：** 掩码 Token、轮询、label / @提及 过滤、连接测试与按仓库子监控。
- **输入框支持图片与 `/` skill 引用：** 随需求一起传给执行会话。
- **可选 Decision 层默认关闭：** 严格 Fail-Open；附带脱敏按天遥测与 JSONL / CSV 导出。

## 演示

![SuperAgent 概览页：待处理卡片、实时任务与底部输入框](screenshots/overview.png)

概览：待处理卡片、实时任务与底部输入框。

![SuperAgent Issue 详情：会话、Proof、澄清记录与输入框](screenshots/issue-composer.png)

执行：一条 Issue 内的会话、Proof 结论与澄清记录。

![SuperAgent 来源页：GitHub 分段、掩码 Token 与仓库监控](screenshots/source-github.png)

来源：GitHub / GitLab 分段配置，掩码 Token 与仓库子监控。

## 一键安装

**Web**

```bash
dsh plugin --profile web add @aiwayds/dsh-superagent
```

**Desktop**

```bash
dsh plugin --profile desktop add @aiwayds/dsh-superagent
```

安装后重启应用。

## 开启与入口

| 位置 | 做什么 |
|---|---|
| 概览 | 点击展开底部单行输入框后写需求；可贴图，或输入 `/` 引用 skill。 |
| 执行 | 打开 Track / Issue 跟进会话、Proof 与澄清记录；在 Issue 输入框直接回复。 |
| 来源 | 启用 GitHub 或 GitLab，保存 Token、测试连接并开启仓库监控。 |

完整文档：[配置与参考](https://github.com/fan56/dsh-superagent/blob/main/docs/configuration.zh-CN.md) · [README](https://github.com/fan56/dsh-superagent/blob/main/README.zh-CN.md) · [许可证](https://github.com/fan56/dsh-superagent/blob/main/LICENSE)
