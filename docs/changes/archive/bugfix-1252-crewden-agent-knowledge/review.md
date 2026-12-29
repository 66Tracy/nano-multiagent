# bugfix-1252 独立审查

## 范围与版本

- validated_at: `71de333b4228f3ba7624a597a6895db9775b5eeb`

- 对照 fix.md 的产品名、操作说明、实际加载和防回归要求。executed_base 为 fe55f589a，初审 7f6769ba3，路径修复后 validated_at 为 bc5d8aa64，真实模型补验版本为 71de333b4。
- effective_base 为 e5c7f5e80，effective_through 为 23cae84cf。目标增量仅规定正式发包先核对同版 IM 镜像并同步 latest，不改变节点如何同步已安装资产。保留该规则，产品输入与 bc5d8aa64 相同。

- 整体结论为 Approved。

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据 / 限制 |
|---|---|---|---|
| 产品名、角色和命令边界 | change-code-review，independent 独立审查 | pass | 入口和八篇专题与 DSH、CLI 主身份一致，跨包规则名及生成资产同步，机器标识和历史卡片不变。 |
| 安装、路径和插件契约 | change-code-review，independent 独立复验 | aligned | bootstrap 创建连接目录，configuration.ownerRoot 决定 Agent Home。手册、专项技能和 service-lifecycle 已覆盖隔离与默认回退。 |
| 模型实际输入 | agent-context-review，independent 独立审查 | pass | 亲读 crewden-wire-final.log 首轮 system 与发现目录，第二轮 call-0 手册，第三轮 call-1 概览。脚本化 provider 仅证明装配。 |
| 用户提问会触发正确资料并得到准确解释吗 | agent-context-review，independent 真实模型补验 | pass | 亲读 71de333b4 的 live-input.log 和 live-output.log 共四轮。模型自行选择 nanoassistant-docs、overview 和 workflows，区分产品、角色、目录与审批规则，并说明未核实具体现场。测试通道的末轮 text 为私有输出，不证明生产 IM 收到消息。 |
| iOS 交互资源同步 | change-code-review，independent 增量复核 | aligned | fd9d62c64 到 a74ef3717 的生成资源仅 ComposeMessage 说明中 Nano 改为 Crewden，独立执行 pnpm check:ios-runtime 通过。既有模型输入证据有效。 |
| 网页提取回归 | change-code-review，independent 定向复核 | retained | 23cae84cf 仅更新测试桩匹配的产品名，保留提取、原文回退、来源及非可信网页断言。web.test.ts 两项通过。 |

## Findings 与关闭

F1 已关闭。初审发现旧路径会让多团队节点跨连接找错文件。bc5d8aa64 修正目录解释、生态安装与角色路径，独立复核实际请求和安装树断言通过。

## 关键场景复核

| 场景/端 | 判断 | 测试 | 理由 |
|---|---|---|---|
| creation/Web | retained | src/IM/frontend/src/features/settings/agents/cli-main-runtime.test.tsx | 仅纠正代建说明中的角色保存目录，原有主引擎选择和外部 CLI 清除 DSH 专属项的断言仍适用。 |
| creation/iOS | retained | src/IM/ios/Tests/AssistantCreationRecoveryTests.swift | 创建请求与恢复键未变化，默认 Native 和同节点恢复 pending 操作仍由现有测试覆盖。 |
| settings/Web | retained | src/IM/frontend/src/features/settings/agents/agent-edit.test.tsx | 未改保存逻辑，原有角色保存、冲突恢复和独立 Skill 切换 PATCH 断言仍适用。 |
| settings/iOS | retained | src/IM/ios/Tests/AgentContractsTests.swift | 未改序列化，原有 UTF16 角色限制、技能禁用名单和外部主引擎切换断言仍适用。 |

## 流程收口

- 重要目标和关键设计覆盖见上表。独立审查者核对创建、设置的现有 Web 组件和 iOS 契约测试，未重新执行实机 UI。
- 开放问题：无
- 最终 delta 已对齐。首轮的多团队路径问题与模型行为证据缺口均已关闭，合并发包说明后产品文件无变化。
- 关键旅程录屏不适用，本单不改变 UI 或消息投递。系统临时目录的附加 ACL 导致附件测试首次失败，改用当前用户私有临时目录后全部通过，见 private-test.log。全仓链接检查与主仓同样报告 26 项。
- 已回收临时节点、回环服务、测试目录和依赖链接。保留本机审查证据和开发 worktree，PR 合入后清理。不合入或部署。
