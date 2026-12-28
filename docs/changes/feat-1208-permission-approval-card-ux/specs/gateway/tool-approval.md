# Delta: Gateway - Tool Approval

Target: `docs/specs/gateway/tool-approval.md`

## MODIFIED Requirements

### Requirement: Auto默认采用Codex规则且可配置为CC或DSH规则

#### Scenario: 外部 worker 的 Auto 请求
- **WHEN** 外部 Worker（Codex、Claude Code、Antigravity 或本地自定义 ACP v1 引擎 `acp:<slug>`）发起交互提问
- **THEN** 原请求取消，问题与选项交回原父级；父级可以补充业务信息。
- **WHEN** 任意外部 Worker 或外部主运行引擎（Codex、Claude Code、Antigravity 或本地自定义 ACP v1 引擎 `acp:<slug>`）向宿主升级一项可单次放行的具体工具权限动作
- **THEN** 所有第三方外部引擎遵循统一规则：常规工具权限由对应引擎自身管控，宿主不对其中任何一类外部 Worker 叠加第二层工具 LLM 审核；有人值守时，宿主透传标准 ACP 字段（动作类别、目标位置、可读标题）与脱敏结构化目标参数（不在源头拼接原始 JSON 作为用户正文），仅在宿主确切判定目标越界或存在显式说明时提供原因，使根会话绑定的主人在与该 Agent 的 Nano IM 私聊看到清晰的来源、动作、目标及原因，只有主人答卡可放行该次调用；本地自定义 ACP v1 引擎不要求必须存在 `auto` 会话模式，也不提供跳过全部宿主审批的配置开关
- **AND** 审批请求按统一 `askTimeoutSec` 时限在节点侧与 IM 中心端同源超时：超过有效期无人答复时，节点自动以超时拒绝回执（标准 ACP `reject_once` 或对应 CLI 拒绝协议）结束该挂起请求，目标动作不被执行、工具调用与账本正常收尾，同时向 IM 同步 `timed_out` 终态；节点离线或重启后由 IM 中心端到期兜底收敛
- **AND** 无人值守按所属 Agent 配置的 fallback 处理，外部事件轮次一律 fail-closed 拒绝；终局拒绝、仅支持持续授权的请求、取消和过期均不能以迟答或父级消息放行。拒绝或无人值守决策向父级回报。宿主绑定的内部通信与受控工具经严格身份核验后直接可用。
