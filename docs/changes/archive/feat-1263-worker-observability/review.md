# 直属 Worker 查看能力审查

## 范围与版本

- validated_at: 0f3de5cc07c162db118666e36050d0e51ef57599
- effective_base: 44700255fe66e436b6ac992f1ae1b238a4b95892
- obs_design 设计复审通过。obs_gate 独立初审后在上述版本复审，结论 Approved。真实试用的 65bf8e462 与受审版本在产品实现上相同。详见 [M1 验收](M1-inspection/progress.md)。
- 后续 develop 至 cd9e16cf6 仅涉及桌面端口和微信扫码设置及其归档，路径与产品职责无交叉，预合并无冲突。

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据 / 限制 |
|---|---|---|---|
| S1、S2 最近交办和等待 | change-code-review，obs_gate 独立 | pass | 核对 DSH 原生、DSH 托管 CLI 和 CLI 主引擎三路。延迟错误保留旧轮次，运行中不沿用上次结果。依据有效的待批、待答和依赖信号，未知不猜测。 |
| S3、S4 证据和增量 | change-code-review，obs_gate 独立 | pass | 稳定定位，按需读有界命令、输出及可用的计划或改动。原位结算沿用记录身份，检查点绑定归属和视图，淘汰明确提示。游标消费由机制测试覆盖。 |
| S5 只读隔离 | change-code-review，obs_gate 独立 | pass | 归属与角色门禁保留。写入及旧记录投影均排除内部管理活动。保留直属 Worker 主动汇报，无法对任意业务文本做语义隔离。 |
| 工具发现、用法和消费 | agent-context-review，obs_gate 独立 | pass | 核对实际注入、摘要、按 ID 调用和到达模型的证据。收到明确结果不例行重读，用户主动追问可定向核实。 |
| 追问与复用 | product-journey-review，obs_gate 独立 | pass | 亲读 Codex 主子真实 IM 巡检与音响追问，确认各执行一次、进展一次摘要、报错与执行器一致，结果送达。DSH 是真实运行时配受控模型。 |
| corrected-delta | obs_gate 独立复核 | aligned | [契约增量](specs/gateway/global-agent.md) 归并至 gateway/global-agent.md 原有条款。保持 Super 直属只读，不改变派发、验收、授权与交付。 |

## Findings 与关闭

- S5，High，closed。初审复现 Task、invoke_subagent、define_subagent、spawn_subagent、dispatch_agent 漏出。65bf8e462 复用原生识别规则，新增与已存历史均覆盖，独立复验通过。
- S1，High，closed。初审发现托管 CLI 的延迟失败与系统补充消息可能混入后续交办。65bf8e462 保留原轮次，区分话题输入、父级交办与系统通知，无法确认时返回 unknown。独立复验通过。

## 随包内置 Skill 同步

用户追问「刚才音响检查具体报什么错，退出码是多少？」已在 nano-ongoing-work 中允许定向核对用户要求的证据，并保留克制读取规则。实测从原条目答复，无重复执行。nanoassistant-docs 的 skills-tools-memory.md 已将此工具限定在 Super，用户入口和权限不变，无需改动。五端使用原有消息协议，见[设计矩阵](design.md)。

## 流程收口

- 开放问题 / pending / inconclusive：无
- 最终结论：Approved
