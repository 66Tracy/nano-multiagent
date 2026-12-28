# Delta: IM - Agent Work

Target: `docs/specs/im/agent-work.md`

## MODIFIED Requirements

### Requirement: 工作轨迹保留可检查的执行明细

#### Scenario: Work 权限记录以区分活跃与历史的只读状态条呈现，不再渲染禁用审批按钮
- **GIVEN** 某条工作记录中包含权限审批条目（活跃待确认、历史残留未结算或已结束）
- **WHEN** 用户在 Web、Desktop（`/settings/agents/:id?view=work` 或聊天右侧只读 Work 栏）或原生 iOS 工作视图中查看该轮记录
- **THEN** 界面以紧凑清晰的只读审批状态条展示自然语言动作标题、目标概要（兼容标准 ACP 嵌套参数与 `locations` 结构，不退回显示裸 JSON）与统一终态徽章（区分等待审批、历史未结算、已允许、已拒绝 · 未执行、已超时 · 未执行、已取消 · 未执行与已失效 · 未执行），不渲染灰掉不可点击的「允许 / 拒绝」按钮与原因输入框；所有真实运行时的工具授权请求均在对应聊天内交互处理
- **AND** 仅当节点在线且该轮处于活跃 `running` / `waiting_permission` 态的未结案 `pending` 记录，才展示待审批提示：对助手 Owner 提供「前往聊天处理 →」跳转入口（优先 `request.conversation_id`，否则定位当前用户与该助手的 1:1 原生私聊；尚无对应私聊时提示前往 1:1 私聊而不展示失效按钮）；对非 Owner 访客展示「等待管理者确认」
- **AND** 历史已结束或节点离线轮次残留的 `pending` 记录以中性「历史未结算审批记录」只读呈现且不提供跳转按钮；全部已结束终态均以中性只读状态清晰呈现，不出现英文原始枚举（如 `timed_out`）
- **AND** IM 后端仍保留旧客户端的兼容拒绝端点（对外部 Worker 返回 `worker_owner_chat_required`，对历史记录返回 `request_ended`），不新建 Work 侧活跃审批流程
