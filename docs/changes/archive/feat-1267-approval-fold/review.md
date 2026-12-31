# feat-1267-approval-fold 审查记录

## 范围与版本

- [需求 S1–S7](spec.md) 与 [M1、验收 A–E](design.md)。仅限 Web 与共用该界面的桌面端私聊主栏。设计审查见 [Round 4](design-review.md)。
- 首轮 executed_base `5c9826a5b08018ed3bb7a20da59153163fbdca79`，validated_at `a729f2671547bfd2c4969960bf73377c9a97dbec`。第一次修订 `b506779ca2511d902959f49d890e201d25c57cf0`，再次定位修订 `d2b5e67217ea67a829e04e6f97b13c79502af52d`。
- 重复定位复验 executed_base `3a270cc340ed6f5068f1b95de316a6151c4243f3`，validated_at `73c493b500a4b3c2c42398501a55bd5556227256`。
- 最后集成审查 executed_base / effective_base：`db08dd31109a02a5059880db08bba08928132ac3`
- validated_at / effective_through：`4979348bb840f8f8eb05d0e3bdd1a8c489d7bd77`。之后只有契约归并、实施确认记录和归档。
- 整体结论：Approved。代码和体验分别由独立审查者核验，作者汇总。

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据 / 限制 |
|---|---|---|---|
| S1 / A 单项能否读懂 | frontend-experience-review，review_ui 独立实操 | pass | 允许第一项后显示动作与短目标，展开核对完整路径。保留原消息菜单。只呈现许可，实际文件结果另行回报。 |
| S2 / A、C 聚合与回查 | frontend-experience-review + product-journey-review，review_ui 独立实操与补验 | pass | 同派工 3 项收成一行，刷新可回查。补种 30 项点击引用定位第 18 项，收起再点，390 英文和 1368 中文均在同一视口看到详情与来源。分页 65 项可回查第 8 项。 |
| S3 / B 何时必须分开 | change-code-review，review_code 独立审查，review_ui 交叉实操 | pass | approval-runs.ts 和 approval-timeline.test.tsx。时间、未读、其他消息或不同来源均截断。回放不同 Worker、主引擎、旧卡和未放行终态。时间分界用组件测试。真实重新进入时未读边界分为 1+2，保留边界。 |
| S4 / B、C 逐项决策 | product-journey-review，review_ui 独立浏览器与回执核对 | pass | 隔离 IM、Node、DSH、自定义 ACP 测试进程，使用固定模型应答。前三项各写一文件，第四项拒绝未写。阻断一次提交再重试，延迟向浏览器交付真实终态观察提交中。浏览旧记录时新增 5 条消息，原记录纵坐标保持 399.55 px。 |
| S4 确认、已读和身份 | change-code-review，review_code 独立审查与补验 | pass | 请求按原 ID 更新。重复提交按消息详情读取权威结果。成员保留原消息身份，折叠后用末条计算已读边界。跨端说明依据测试和真实 GET 接线，未做两台设备同时提交。 |
| S5 / D 来源与范围 | frontend-experience-review，review_ui 独立对照 | pass | 私聊待决、终态及冲突样本核对。派工与引擎在操作范围之前，路径缺正文有提示，位置冲突保留两份来源。技术详情保留摘要原结构。 |
| S6 / E 跨引擎 | frontend-experience-review，review_ui 独立对照 | pass | 实际 IM 回放 Antigravity 脱敏历史、本机 Claude Code 受控采集、Codex 协议样本。多文件逐个显示，命令和说明分开。来源与采集限制见设计样本表。 |
| S7 / E 未知输入 | frontend-experience-review + change-code-review，两位独立复验 | pass | 自定义 ACP 未知工具名加明确删除动作、通用查询和缺少实际命令均按已知信息展示。仅有工作目录时不推断文件。未进入 IM 的调用没有额外卡片来源。 |
| 上游话题与书签 | change-code-review，review_code 独立集成审查 | pass | 92d042266 同步 #1067，保留 MessagePane 的话题滚动容器与审批映射。真实分界和聚合计算均消费 entryFirstUnreadId。新旧各两项，分隔前后各成一组。4979348bb 将 HTTP 回读合并移入 use-chat-history，保持会话、请求和上下文刷新语义。 |
| 最终 delta | change-code-review，review_code 独立校对 | aligned | [条款增量](specs/im/tool-timeline.md) 仅补充主聊摘要与跨引擎回查，原五种结果、旧历史和逐项权限不变。 |

## Findings 与关闭

- F1 跨设备幂等返回可能混入后提交的拒绝说明。b506779ca 改为核对原消息与同一请求的已确认记录。代码复验检查 historyProcess.load 真实调用和回归测试，关闭。
- F2 再次定位同一项。b506779ca 处理重复 URL 访问后，体验复验仍观察到原地引用已展开却停在末尾。d2b5e6721 让主动导航按展开后的高度重新记录锚点。修前模拟位置由 200 跳到 1800，修后保持 200。最终宽窄屏同一引用各连续定位两次，独立复验关闭。
- F3–F5 仅工作目录误当文件、冲突路径误报文件数、缺命令时借用说明。b506779ca 将三者分别呈现为缺少目标、位置不一致、未提供命令文本。代码独立复验三项，体验复验后两项及窄屏英文标签和网络失败本地化。均关闭。
- 无存活 findings。原实操脚本在重新进入聊天后仍要求单组 3 项，未考虑真实未读分隔。复核分隔位置与全部四项回执，另用连续同屏旅程验证单组 3 项，未删除分界断言。

## 流程收口

- 重要目标和关键设计覆盖：M1 全部。复现入口、运行限制和证据见 [验证记录](M1-approval-fold/validation.md)。
- 开放问题：无
- 最终 delta 校对：aligned。归入 [IM 工具时间线](../../../specs/im/tool-timeline.md)，独立卡条款原场景保留，Requirement 数量不变。
- 版本变化后保留 / 补验：5c9826a5b 到 3a270cc34 增加飞书、微信附件传输与节点退出管理，未改主人私聊审批消息、授权与状态更新。独立代码审查核对集成结果。3a270cc34 到 db08dd311 调整打开话题时的未读和阅读书签。保留原独立失败重试、跨端字段与范围核对。组合树重新构建并补验书签、逐项决策与重复定位。
- 随包内置 Skill：用户问“连在一起是不是一次批准了三项？”现有 nanoassistant-docs/references/web-im-and-agents.md 第 45 行已明确仅允许本次或拒绝，外部 Worker 升级到主人内部私聊。入口和权限未改变，逐项回执验证，未修改模型输入。
- 关键旅程录屏：4aec8465e 旧版对照，4979348bb 主聊逐项决策、长列表两次回查及跨引擎样本。仅向 owner 本机交付。
- 测试资源回收结果：隔离服务与受控模型已停止，测试凭据、数据和工作区已清理。保留独立开发 worktree 至 PR 合入。
- 交付范围与剩余事项：提 PR 至 develop，等待远端检查和人审。无一次性迁移，不含合入、部署或原生宿主验收。
