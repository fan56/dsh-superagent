<div align="center">
  <img src="icon.svg" width="72" height="72" alt="SuperAgent 图标">
  <h1 align="center">@aiwayds/dsh-superagent</h1>
  <p>所有工作区的统一指挥台。<br>把需求分流成任务，并行跑 Worker，在提出问题的那条 Issue 里把问题解决掉。</p>
  <p>
    <a href="https://www.npmjs.com/package/@aiwayds/dsh-superagent"><img src="https://img.shields.io/npm/v/@aiwayds/dsh-superagent" alt="npm 版本"></a>
    <img src="https://img.shields.io/badge/license-Apache_2.0--NC-blue" alt="许可证">
  </p>
  <p><a href="README.md">English</a> | <strong>简体中文</strong></p>
</div>

<div align="center">
  <h3>觉得有用？欢迎 <a href="https://github.com/fan56/dsh-superagent/stargazers">给仓库点个 Star</a>，<br>也欢迎关注作者的 <a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书</a>。</h3>
</div>

## 功能亮点

- **一个侧边栏入口，六个页签。** 打开 SuperAgent 就是一个完整看板——概览、来源、触发、评估、执行、设置，不用在多个会话之间来回找。
- **只读 Router，不重复派工。** 单例 Router 会话负责检查、分类与派单：跟进类需求附着到已有会话，匹配到多个会话时请你点选，状态闲聊直接回答，只有真正的新任务才派 Worker。
- **Worker 并行执行，默认带 Orchestrator。** 新 Worker 默认开启 `dsh-orchestrator`；目标是 Git 仓库时自动分配独立 worktree，并行任务互不干扰。
- **提问不会丢。** Worker 的每个 `ask_user` 都先落盘再进队列，安全与审批问题强制转人工；重启后未回答的问题标记为 `continued`，迟到的答复仍会送回会话。
- **澄清都在 Issue 里闭环。** 每个本地 Track（`TRK-n` / `TRACK.md`）绑定主执行会话与澄清消息流。Issue 底部输入框支持四种模式：回复会话、智能对话、仅问报告、直接派单。
- **GitHub 与 GitLab 来源。** 分段配置 github.com / Enterprise 与 gitlab.com / 自建实例：掩码 Token、轮询、label / @提及 过滤（默认关闭）、Test connection，以及按仓库子监控。GitLab 还可用 `glab` CLI 认证。来源按受信任白名单与限量远端队列（默认 5 并发）建立 Ticket；不再写入 `track:*` / `issue:#*` 等关系型 label，详见 [docs/ticket-model.md](docs/ticket-model.md)。
- **图片与 `/` skill 引用。** 支持粘贴、拖入或选择图片并预览移除；输入 `/` 把环境里的 skill 作为多选 chip 引用，随需求注入 Router / Worker 提示词（「加载并遵循该 skill」）。
- **可选 Decision 层，默认关闭。** 可接 `opencode go`、`TypeSafe`、`openrouter` 或自定义 OpenAI 兼容端点，严格 Fail-Open、绝不阻塞主流程。另有脱敏按天遥测、7 天指标与 JSONL / CSV 导出。

## 演示

<a href="detail/screenshots/overview.png"><img src="detail/screenshots/overview.png" width="640" alt="SuperAgent 概览页：待处理卡片、实时任务与底部输入框"></a>

概览：待处理卡片、实时任务与底部输入框。

<a href="detail/screenshots/source-github.png"><img src="detail/screenshots/source-github.png" width="640" alt="SuperAgent 来源页：GitHub 分段、掩码 Token、轮询设置与仓库监控"></a>

来源：GitHub / GitLab 分段配置，掩码 Token 与仓库子监控。

<a href="detail/screenshots/issue-composer.png"><img src="detail/screenshots/issue-composer.png" width="640" alt="SuperAgent Issue 详情：会话、Proof、澄清记录与输入框"></a>

执行：Issue 关联会话、Proof 与澄清记录，以及底部输入框。

<a href="detail/screenshots/decision-settings.png"><img src="detail/screenshots/decision-settings.png" width="640" alt="SuperAgent Decision 与遥测设置，默认关闭 Decision 层"></a>

设置：Decision 层默认关闭；遥测默认开启。

想直接点一点？打开离线交互演示页 [docs/superagent-preview.html](docs/superagent-preview.html)。

## 一键安装

**Web**

```bash
dsh plugin --profile web add @aiwayds/dsh-superagent
```

**Desktop**

```bash
dsh plugin --profile desktop add @aiwayds/dsh-superagent
```

安装后重启应用，在左侧栏点击 **SuperAgent**。如果 Desktop 的 profile 由应用托管、命令行提示无法安装，请在 Desktop 的插件页安装，或完全退出 Desktop 后再执行命令。

## 开启

| 位置 | 做什么 |
|---|---|
| 概览 | 点击底部单行输入框展开后写需求，可选工作区、多仓本地 Track、新建空白项目或临时沙箱；可贴图，或输入 `/` 引用 skill。 |
| 执行 | 打开 Track / Issue 查看关联会话、Proof 结论与澄清记录；Issue 输入框可回复绑定会话或派出跟进任务。 |
| 来源 | 启用 GitHub 或 GitLab，保存 Token、测试连接并开启仓库监控；命中 label 或 @提及 的新 Issue / 评论会进入「触发」。 |

## 更多文档

- [配置与参考](docs/configuration.zh-CN.md)（[English](docs/configuration.md)）—— 全部 66 个配置键、状态目录布局、路由规则、来源、Decision 层与通知。
- [插件页详情](detail/DETAIL.zh-CN.md)（[English](detail/DETAIL.md)）—— 应用内插件页使用的紧凑说明。

## 开发

```bash
npm ci
npm run check && npm test
npm run smoke
```

## 许可证

**Apache 2.0-NC License** —— SPDX `LicenseRef-Apache-2.0-NC`。这是 Apache License 2.0 的修改衍生版本，加入 **Section 10 — No Claude Exclusion and Reservation of Rights**：不向 Anthropic, PBC、其关联方，以及 Claude 系列模型、爬虫与工具授予任何访问、复制、训练、评估或以其他方式使用本作品的权利，并包含 no pass-through 规则。完整条款见 [LICENSE](LICENSE)（含上游 `try-works/apachenc` 引用）。

<div align="center">
  <p><strong>如果 SuperAgent 帮你省了时间</strong></p>
  <p><a href="https://github.com/fan56/dsh-superagent/stargazers">去 GitHub 点个 Star</a> · <a href="https://xhslink.cn/o/Qf1iWPJZiM">关注作者的小红书</a></p>
  <p><sub>Apache 2.0-NC License · <a href="https://github.com/fan56/dsh-superagent">fan56/dsh-superagent</a></sub></p>
</div>
