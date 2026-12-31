# feat-1267: 独立审批的紧凑摘要与逐项回查 — 技术方案

> 对齐 [spec.md](spec.md) v1 · [交互原型](prototype.html) · 基线 origin/develop@e3c0bf186

## Changelog

## 现状分析

### 涉及范围

用户的 Desktop 截图里，主聊约 666 CSS px 宽。三条已允许记录各有外气泡、同一句来源、动作标题、目标框、跨行路径和查看详情。按钮已经消失，但聊天上下文仍被挤出屏幕。截图取自本轮附件，未操作用户真实会话。

- `packages/personal-assistant/src/worker-approvals.ts` 的 open/publish 区分 Worker 与主引擎，后者使用会话 ID 并带 isMainAgent。独立 Worker 的 workerId 表示派工来源，可以多次接收指令，不能据此声称工具执行完成或统计出具体几项业务任务。
- `apps/im-server/src/worker-permission-cards.ts` 的 create 按请求创建独立私聊消息，重投返回同一消息。不是单卡内部的长列表。summary 历史由 `message-records.ts` 保留 Worker 信息，`packages/product-contracts/src/im-chat-http.ts` 保留 worker、agent_id 和审批字段，不保证返回 run_id。
- `src/IM/frontend/src/features/chat/components/` 中，message-pane.tsx 排列时间线及分隔，message-bubble.tsx / message-frame.tsx 持有单条定位与消息操作，message-contents.tsx 判定独立卡并隐藏替代正文。permission-card.tsx 的终态仍渲染标题及目标。仅改卡片 padding 会留下每条消息的外壳和间距。

### 既有约束

遵循 [审批卡契约](../../specs/im/tool-timeline.md) 的五类结果、旧卡、拒绝说明和脱敏要求，以及 [主聊天体验](../../specs/im/web-chat-ux.md) 的定位与阅读连续性。只改 Web 主时间线视图，不改变消息实体、权限判断、既有传输和模型所见信息。随包 Skill 无需修改，现有逐项批准与拒绝语义和入口不变。

### 可复用能力

复用 presentPermissionRequest、formatWorkerRuntimeName、原详情及 i18n，使用 terminalOutcome 区分状态。沿用 workspace-timeline 的 REST/WS 合并和 chat-stream-reducer 的 request_id 更新。复用原 MessageBubble 的单项操作与主聊滚动，不在服务端汇总或拼接正文。

### 相关历史

[feat-1208](../archive/feat-1208-permission-approval-card-ux/design.md) 已统一终态和单线程内嵌卡边界。本次保留它的待审批体验，只在 Web 私聊主流改变终态默认展开层级。

## 架构总览

在 MessagePane 已排序且带分隔信息的 rows 上一次线性扫描，给符合条件的行附加临时展示信息。独立终态显示一行。同一来源连续允许的首行承载摘要，展开时逐条恢复原消息对应的紧凑行。单项仍用原 message.id 和 request_id，数量按当前加载到且连续可见的独立请求计。无新 API、缓存表或后台状态。单个 M1 交付整个交互。

## 关键决策

1. **同一派工按同一 Worker 的连续片段理解。** 必须同会话、同发送者、同非空 agent_id、同非空 worker.workerId、同 runtime 和 label，且非 isMainAgent。运行时或标题相同不足以判同源。连续主引擎请求、来源缺失的旧卡均只收成单项。摘要只声称「已允许 N 项操作」。
2. **审批时完整，确认后降为记录。** 收起态去掉外层大气泡、常驻路径框和重复来源。薄边浅底，结果图标配文字，次要信息弱化，尾部箭头表示整行可点。单项一步到详情，多项先查看清单。拒绝说明默认一行，长说明从详情看全。拒绝、超时、取消、失效保留准确文案和「未执行」。无批量操作。
3. **保持原来正在看的内容。** 摘要默认合上，用户展开过的组在追加时保持展开。定位某项主动揭示，切换会话或刷新回默认。折叠不改已读数据、顺序、引用与操作对象。

## 接口与数据流

- 从 MessageContents 抽出共用独立卡判断。在主聊天渲染点显式开启紧凑外观，避免影响 Work、ThreadColumn 和单线程过程。只聚合单条纯独立审批消息，且 status=resolved、terminalOutcome=allow_once。带话题入口、引用、附件、其他卡片、可见过程或额外内容的行保留原消息布局，多个请求不跨消息归组。text 历史、配置分隔、时间、首未读、普通消息、其他来源和所有非候选行都截断，分隔后的首项可以开始新组。先分段再渲染，不按时间猜测同源。
- 输出按 message.id 索引的组首、成员顺序与短摘要。无额外空行，组头不套用第一条的右键操作。展开后每个成员仍走自身消息操作、时间与目标。详情使用原结构化数据：文件仅在摘要取末段，命令等用现有人话动作和截断目标，无目标只写动作。长路径与参数可换行，保留原有来源、原因、工具名和脱敏参数。中英文沿用语义键，键盘 Enter/Space、aria-expanded、可见焦点和结果播报可用。
- 决策仍由 PermissionCard 逐条处理，保留禁用、失效和只读校验。发送中、submitted、未确认、失败都不能按用户刚点的按钮计数。明确失败保留说明与重试入口。HTTP 已确认 resolved 时卡片先原位收紧，聚合由时间线确认数据驱动（permission.resolved 或重新读取历史）。HTTP 先到且 WS 未达时通过原消息刷新入口对账，不能一直等下一次进聊天。重复事件只替换原请求。确认拒绝保留说明，非允许始终单列。
- 展开选择用会话内消息 ID 表达，合组或前插历史后按成员归属恢复；单项转组时正在查看的详情继续显示。折叠后焦点回摘要。用组首与成员 ID 映射保留滚动锚点，避免插入空白隐藏行。关闭时阅读位置指向成员则按组首恢复，底部阅读进度按组尾的原消息处理，不把组首当最后一条。仅在用户跟底时跟随下一项，翻历史时以原可见行补偿高度变化。覆盖 use-message-scroll 及其已读观察路径。
- `use-chat-location.tsx` 的 locatorMessageId 已经由 chat-workspace-page 传入 focusMessageId。定位目标首次渲染时同步揭示所属组与目标项，保留原 chat-message-<id> 和 data-message-id 后再滚动。MessageBubble 的引用、原地跳转及其他直接查 DOM 的主聊入口先经同一揭示动作，提交 DOM 后复用原有滚动和高亮；不要把用户之后的收起操作反复覆盖。

## 前端原型

[prototype.html](prototype.html) 可离线打开。判断点为正常聊天还剩多少空间、找到某个文件要点几次、是否能看清下一项和异常。场景切换、定位第 18 项、失败注入、标注和重置仅演示。聊天背景按图重建，姓名、路径和对话为演示数据，周边不可操作。提交等待及倒计时文案模拟，无文件读写。

### 现有 UX grounding

| 当前产品入口 | 画面与操作基线 | 沿用或改善的体验及原因 | 本次设计 |
|---|---|---|---|
| /chat/ 私聊主栏，右侧话题打开 | spec 引用的用户原图，三卡占满可读区；原型「原卡片」复现，不代替产品实测 | 复用 global.css 的米黄主按钮、消息气泡、浅紫选中、绿色允许和 480px 审批宽度；保留待决完整目标 | 对齐消息正文左沿，结果只用紧凑行，文件名先于长路径 |
| 同一聊天窄栏 | 原组件小屏宽度随容器，原图仅有桌面 | 保留目标核对和按钮，不压缩状态文字 | 短目标可省略，详情换行；展开清单共用聊天滚动 |

### 原型对齐契约

| 原型区域 / 状态 | 对齐级别 | 产品入口 | 必验 viewport / 状态 | 下游验收投影 |
|---|---|---|---|---|
| A 单项、3/30 项默认一行，带结果和箭头，清单再到详情，无重复大壳 | must-match | 私聊主栏及刷新 | 1368×840 话题打开、390×844，长路径 | M1 A |
| B 逐项允许后更新计数、拒绝说明、未执行单列、失败恢复和分隔 | must-match | 同上 | 1100×720 和 390×844，待决与五终态 | M1 B |
| C 展开读详情、定位组内成员、收起恢复阅读 | must-match | 搜索或引用回主栏 | 1368×840、390×844，长组 | M1 C |
| 具体图标、时间格式、窄屏次要文字截断 | may-adapt | MessageFrame | 按产品主题及语言调整，不隐藏结果 | M1 A |
| 外层演示栏、原卡片切换、静态两侧栏及模拟事件 | out-of-scope | 真实客户端沿用已有导航、时间和真实事件 | 不新增演示控件 | N/A |

### 原型走查

作者在 Chromium 走查以上三档。桌面原型三张旧卡连间距约 695px，3/30 项摘要均为 40px；窄屏均为 44px。去掉重复路径和来源后，上下句可以同时读到。已修正窄屏演示栏换行和详情重复来源。实点标注开关保留展开状态、定位第 18 项、失败重试保留拒绝说明、重置后允许第四项。原型截图在本机 `~/.codex/visualizations/2026/12/31/01a2ca58-fbf1-76f0-8ddc-be8883ed6443/`，见 before.png、review.png、list.png、details.png、mix1100.png、pending390.png、failure390.png、locate390.png。仅为交互设计取证，真实消息定位、后端时序、滚动锚点、跨语言和产品效果待实施验证。

## 五端对齐矩阵

| 平台名称 | 处置方式 | 验证投影 |
|---|---|---|
| Web | shared | 主时间线宽窄屏实际操作 A/B/C |
| Desktop (macOS) | shared | WebView 同一聊天组件，Web 同宽双栏复核，无原生改动 |
| Desktop (Windows) | shared | 复用同一 UI，Web 另测反斜杠路径，无宿主行为改动 |
| iOS | platform-exempt | 只调 Web 主聊布局，原生独立卡、消息结构与状态不变 |
| Node (macOS / Windows / Linux) | platform-exempt | 不改审批生产、权限与执行 |

## 本次审查安排

| 审查编组 | 必须回答的问题 / 对应目标 | 能力与使用阶段 | 证据方法、范围与共享定位 |
|---|---|---|---|
| 设计 | 现有消息能否判同源并保留定位，收起后能否扫读、核对 | change-design-reviewer + frontend-experience-review，Gate 2 | 本目录、原型实操和上列接线，记录 design-review.md |
| 代码与契约 | 分组、原始消息身份、确认时序、已读和其他卡片是否安全 | change-code-review，实施后 | diff、窄测、契约归并及组内定位与阅读回归记录 |
| 体验与旅程 | A/B/C 在真实聊天是否成立，逐条批准和结果是否一致 | frontend-experience-review + product-journey-review，实施后 | 同一隔离 Web IM 与真实审批链路、截图、录屏及跨刷新记录，汇入 review.md |

**关键旅程录屏**　实施后录一条最终 Web 1368×840，原版与新版本同场景对照，真实私聊待决到连续允许、展开回查，另含一次拒绝单列。窄屏补截图。无模型输入或行为引导变动。

## 契约层增量 (delta-spec)

[IM tool-timeline 增量](specs/im/tool-timeline.md) 修改独立审批条款，原有五终态与历史保证保留，增加 Web/Desktop 同源摘要与单项揭示。归并至 docs/specs/im/tool-timeline.md，Requirement 数量不变。

## 风险与回退

误合并会掩盖待处理动作；跨分界、来源不全与非纯卡均不聚合。成员折叠后可能丢定位，按 C 做真实跳转与阅读回归。可回退展示改动并恢复逐卡渲染，原消息始终完整。

## 一次性部署迁移

无。

## Runbook for Reviewer

设计期无常驻服务。实施期只用本 unit 的独立 worktree，真实验收复用存活且版本匹配的现场。

| 服务 | 停止命令 | 启动命令 | 健康检查 |
|---|---|---|---|
| 隔离 IM、Web 和 Node | `./scripts/e2e-down.sh` | `pnpm -r --if-present build && ./scripts/e2e-up.sh --profile daily` | `source .e2e-ports.env && curl -fsS "$IM_URL/health" && curl -fsS "$UI_URL/" >/dev/null`，核对 .e2e-daily.json 和节点在线 |

**Review 驱动方式**　主人登录 UI_URL，打开禅的真实私聊与侧栏话题。让同一 Worker 连续请求三个不同的隔离测试文件操作，每次只点允许本次；下一次输入说明并拒绝。核实原始消息 ID、处理结果、刷新保真与文件副作用，回查第二项，打开历史再定位成员。测试文件限独立临时目录。参照 apps/im-server/tests/e2e/worker-permission-cards.test.ts 的帧序列在隔离 IM 补种长组、旧卡、时间分隔、异常终态与不同 Worker，真实前端操作；明确提交失败用测试浏览器一次性阻断发送，恢复后重试。分别检查跟底与翻历史、中文及英文、开关右栏。收集者交接实际入口、版本和证据，最后一位审查者完成后回收。

**验收前置**　实施现场按 [daily 运行指引](../../development/worktree-runtime.md) 检查登录、禅及可用外部 Worker；可用隔离自定义 ACP 进程按标准权限请求驱动真实 Worker→Node→IM→浏览器和回执，工作目录外的目标仅指向同一隔离临时根内测试文件。无生产数据、真实对外消息或新增付费订阅依赖。预检首个待决请求和回执，缺真实过程须记录阻塞，原型和补种不能替代。

## Milestones

| ID | 标题 | 依赖 | 并行组 | 范围 | 退出标准 |
|---|---|---|---|---|---|
| M1 | approval-fold | 无 | A | src/IM/frontend/src/features/chat 下主聊天列表、气泡、审批、定位和滚动相关组件与测试，styles/global.css、i18n 中英文，IM tool-timeline 归并 | [reviewer] A 单项、3/30 项、刷新和详情密度对应 S1/S2；B 决策、分隔和未放行对应 S3/S4；C 定位、收起、跟底和翻历史对应 S2/S4。核对原型三项与实际画面并独立操作。[worker] 对 A/B/C 各存真实截图或录屏与对照结论；覆盖同名不同源、主引擎、旧数据、多请求、分隔、确认乱序与去重、只读、原消息菜单、定位、已读、分页锚点及非目标回归；执行前端相关 Vitest、pnpm --dir src/IM/frontend build、./scripts/docs-check 并归并契约。 |
