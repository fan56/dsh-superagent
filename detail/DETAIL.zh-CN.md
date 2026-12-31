所有工作区的统一入口。Router 把你输入的需求转成任务，Worker 并行执行（默认开启 Orchestrator），Worker 的每个提问都进入队列，不会丢失。

## 亮点

- **一个看板。** 侧边栏的 SuperAgent 页面：左侧需求流入，中间 Router 转化与派单，右侧是各 Worker 与会话。
- **照顾你的注意力。** 技术细节由 Worker 自行决定，只有安全与真实需求澄清才会找你；提问进入队列，等待中的会话带「举手」标记。
- **需求澄清在 Issue 里闭环。** Issue 是持久业务载体，绑定主执行会话与澄清消息流；运行中/待回答的 session 直接显示在 Issue 列表与详情中，点选项或直接回复即可把答案送回执行会话。
- **默认 Orchestrator。** Worker 走 Planner → Executor → Review 闭环，可在配置里选择组合。
- **模型用下拉选。** Router、Worker、Decision 的模型都从当前可用的 Provider 目录中选择，无需手输。
- **可选 Decision 层，默认关闭。** 可用快速决策模型预筛需求与提问；关闭时零决策调用。
- **自带监控。** 按天滚动的脱敏埋点、监控页与 CSV / JSONL 导出，帮助你降低被打扰的频率。

## 配置位置

- **配置 → Router 与执行：** 并发、Router 模型、Orchestrator 组合、Worker 模型。
- **配置 → 提问与注意力：** Worker 提问如何过滤，以及预筛超时（秒）。
- **配置 → Decision 决策层：** 后端、模型与超时（秒）。
