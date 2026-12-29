# feat-1251-harness-handoff Review

## 范围与版本

- 对照 [spec](spec.md) 与 [design](design.md) 的 M1 基线、M2 主引擎接续、证据回查和消融评测。
- executed_base 与本轮 effective_base 为 fe55f589a。M2 首轮 validated_at 为 2a516515b，修复复验至 0adbe22ee，离线验证增量至 0ff6149a1。其后仅记录本次审查与证据。
- 当前整体 **Blocked (Inconclusive)**。真实旅程覆盖不足，保留 active unit，不归档、不归并 current spec。

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据 / 限制 |
|---|---|---|---|
| M1 题集与原交接 | baseline_review 独立代码与基线复核 | retained | [原始基线](M1-baseline/evidence/paired-v1.md)冻结，v1.1 重判不改变原始机械分 |
| M2 代码与契约 | m2_review 独立 change-code-review | pass | 首轮 Changes Requested，四项修复后增量 Approved，见下表 |
| 模型真实输入与交付 | m2_review 独立 agent-context-review 和 product-journey-review | pass | 仅限[已观察 PA 实例](M2-harness-handoff/evidence/journey.md)，原生输入、两端执行和 IM 逐条核对 |
| 其余必验真实旅程 | 同一独立审查者 | inconclusive | SingleThread、Global、跨目标未知投递和撤权、外部引擎组合与 ACP、故障恢复尚缺现场证据 |
| 冻结样本及离线核验 | 作者诊断，m2_review 独立复核 | pass | [单次诊断](M2-harness-handoff/evidence/paired-v1_1.md)。0ff6149a1 离线增量 Approved，独立核实 150 个请求与分数、172 次回查 |
| 接续质量 | 作者逐题复核 | fail | H07、H12 达限未完成，H38 答案正确但缺可核验来源。未满足完整连续对照要求 |

## Findings 与关闭

| ID | 首轮问题 | 0adbe22ee 修复与独立复验依据 |
|---|---|---|
| F1 | 产品记录只取最近全局 256 条和目标首尾，翻事件页找不回中间委托 | closed。按目标分页并核验同轮来源，30 条目标消息和 260 条干扰，混合轮执行不外露 |
| F2 | PA 未保存原发布轮次和正文 | closed。复用原 Work 位置，持久化来源与规范目标。私聊及同事发送测试、修复版实际 PA 回执与原生输入通过。旧库 source 为空的回执不能据此补全顺序 |
| F3 | 跨页工具结果可能误标未知 | closed。同一旧根按调用标识补查终态，校验轮次与先后，两个读取器与跨 127 条事件的分页测试通过 |
| F4 | 跨目标未知送达未核对目的地现权 | closed。产品桥检查目的地可读性，授权前后测试确认撤权后不再呈现，实机撤权仍列在旅程缺口 |

## 平台对齐

| 场景/端 | 判断 | 测试 | 理由 |
|---|---|---|---|
| settings/Web | retained | src/IM/frontend/src/features/settings/agents/agent-edit.test.tsx | 主引擎选择、试答和节点确认接口不变。交接在保存后的根会话生效，实际 Web 已验证往返，设置文件 56 项通过 |
| settings/iOS | retained | src/IM/ios/Tests/AgentContractsTests.swift | switchMainRuntime 和默认设置草稿契约保持不变，服务端增加内部历史读取，不引入客户端配置字段。本轮静态核对，未运行 iOS |

## 流程收口

- 作者自测通过 6 包构建与类型检查，99 个测试文件 696 项，Web 设置 56 项，Python 契约及评测 32 项，Ruff 与契约清单。尚未跑三系统完整 CI。
- 录屏为开发版双向随机码与修复版回执核对。旧版三条身份拒绝记录保留为待归因项。原始运行实例由独立审查读取后关闭。
- 仅记录局部通过，不将一次采样等同于跨版本模型重跑。未经用户对齐不将诊断转为正式评测账本。
