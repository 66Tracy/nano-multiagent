# feat-1267 独立审批折叠设计审查

## Round 1

### Metadata

- reviewer: Codex /root/approval_gate（独立审查）
- target: feat-1267-approval-fold，HEAD 317090f10（父提交 e3c0bf186），含暂存的 design.md、prototype.html、specs/im/tool-timeline.md 与 M1。设计与原型 SHA-256 前缀分别为 2fac5caa1ba1、dcaa141aca71。
- review_mode: full
- mode_reason: 首轮，核对全部需求、产品接线、交互、契约和验收安排。
- started_at: 2026-12-31T13:37:30+09:00
- completed_at: 2026-12-31T13:39:32+09:00
- duration: 122s

### Verdict

**Approved** · 0 CRITICAL / 0 WARNING。可交用户判断设计。用户尚未确认方案，本轮不授权实施，未验收真实产品。

### Coverage 与证据

**现状与架构**　核对 spec 原图。话题栏打开时三张已允许卡的目标框、来源和外气泡占满主聊，单纯再收参数无法恢复聊天上下文。PA 的 worker-approvals.ts:78–96 将真实 Worker 与 isMainAgent 区分，IM 的 worker-permission-cards.ts:46–82、106–132 以请求去重、逐条存消息并发布确认。message-records.ts:469–475 为独立卡保留结构，im-chat-http.ts:90–112 可取 worker、agent_id、结果，未承诺 run_id。同会话与发送者下按 Worker 身份并核对运行时与标签，排除主引擎和来源不足的记录，能按连续来源汇总许可数量。无需另写服务端摘要或推断工作执行结果。

**组装与交互边界**　从 src/IM/frontend/src/features/chat/chat-workspace-page.tsx:553、606 到 components/message-pane.tsx:496–556，主列表掌握时间、未读、配置与话题分界，适合在此分段。message-contents.tsx:179–202、321 与 permission-card.tsx:119–221 已具独立卡判别、呈现和单次决策能力。保留原消息及单项菜单，排除附加内容，仅在主栏启用紧凑展示，避免污染内嵌卡和话题。workspace-timeline.ts:237 起与 chat-stream-reducer.ts:362 起可复用合并逻辑。提交中不计数，HTTP 先到时通过历史刷新对账，WS 重投按原请求更新，覆盖 S3/S4。

**定位与已读**　use-chat-location.tsx:213–251、message-bubble.tsx:365、382 需要真实成员 DOM。方案先按目标揭示再定位，保留 MessageFrame 原 ID。use-message-scroll.ts:429 起的会话阅读水位与 use-visible-read-receipts.ts:46 起的逐条可见回执各有职责。组尾用于判断跟底进度，逐条回执仍仅针对实际露面的消息，适用 conversations-messages.md:154–158。M1 已包括定位、分页锚点和已读回归。

**原型独立操作**　用 Chromium 打开本 unit 的 file:// 原型，实际查看附件原图与渲染截图。以下文件均在本机 `~/.codex/visualizations/2026/12/31/01a2ca58-fbf1-76f0-8ddc-be8883ed6443/`，文件名统一加 `gate2-r1-` 前缀。浏览器已关闭，无常驻服务。

- A / S1、S2 · pass。1368×840 双栏对照 old.png、first.png、open.png、detail.png、solo.png。原卡第三条已被截断，摘要与气泡正文左沿对齐，绿色许可、数量、来源及箭头同排，前后讨论均可见。单项一步显示完整路径和来源，多项先展开再点第二项 README.md。关闭橙框后该项位置和展开内容不变。浅紫选中、浅底细边与原图相邻界面协调，收起后没有重复来源框或常驻决策按钮。
- B / S3、S4 · pass。1100×720 的 pending1100.png、exceptions.png、four.png 与 390×844 的 narrow.png、pending.png、submit.png、error.png、reject.png、allowed.png。待决完整路径、时效与米黄主按钮优先，允许记录退居上方。查看详情后附说明拒绝，注入一次失败，等待时仍为 3 项，失败保留输入，再点拒绝后说明与未执行结果单列。重置并允许后变 4 项。普通消息、未读线和四种未放行结果可辨，未混入计数。
- C / S2、S4 · pass（设计表达）。1368×840 与 390×844 走查长组，见 many.png、manual30.png、loc1368.png、loc390.png、tail390.png、close390.png。直接展开从第一项阅读，模拟定位第 18 项时高亮并展开 lookup_18.py，长路径换行，回到组头收起后恢复上下文。模拟定位仅证明目标画面。真实搜索、引用、异步追加时的阅读位置和焦点由 M1 验证。

**契约、范围与交付**　delta 准确锚定 docs/specs/im/tool-timeline.md:253，保留既有五终态和历史旧卡场景。新增条款约束用户能看到的摘要、分界和逐项回查，改用独立摘要行而非复用首行也可满足。无一次性迁移。单一 M1 的 A/B/C 同时投影到 worker 和 reviewer，依赖无冲突。共享 Web 聊天组件适用宽窄屏走查，无宿主变动或模型可见协议变化。后续 product-journey-review 与前端体验审查共用隔离 daily 的真实主人私聊、Worker 请求与回执、文件结果、刷新及录屏，异常和边界可补种。现有 e2e-up.sh 支持 daily，指定的 worker-permission-cards.test.ts 帧序列可供参考。未运行产品服务、真实审批、原生客户端或实施测试。

### 历史问题闭环

首轮，无历史问题。

### Issues

无。

### Recommendations

- R1-R1（可选）长组末尾的 tail390.png 可直接接着读聊天，若要立即收起整组则需向上滚回组头。可考虑仅在超出一屏的清单末尾补一个低权重的「收起 30 项」，不占用默认折叠行。

### Author Resolutions

- R1-R1 · rejected（本稿不采纳）。认可长组读到末尾要返回组头才能收起，见 tail390.png。当前可直接继续读后面的消息，默认状态已达到单行目标。保留组头一个开关，避免在聊天正文前额外插入一行。原型及设计保持受审版本，交付时说明此取舍。

## Round 2

### Metadata

- reviewer: Codex /root/approval_gate（独立复审）
- target: feat-1267-approval-fold，HEAD 6d0096958，含未暂存的 design.md、prototype.html、specs/im/tool-timeline.md。设计与原型 SHA-256 前缀分别为 08b7731c76bb、2e211bfea697。
- review_mode: full
- mode_reason: 用户第二次反馈新增 S5，涉及待决与历史的内容组织、共享数据来源及 M1 D。重新核对全部需求、交互、契约与验收安排。
- started_at: 2026-12-31T14:55:09+09:00
- completed_at: 2026-12-31T14:57:18+09:00
- duration: 129s

### Verdict

**Issues Found** · 0 CRITICAL / 1 WARNING。超时详情和参数关系已清楚。长组直接定位还缺审批结果与来源上下文，见 R2-W1。

### Coverage 与证据

**现状、职责与取值**　对照用户第二张截图和新版原型。首稿样例只有 replace_all，真实 permission-card.tsx:42–51 对非空输入整体格式化。cli-main-runtime.ts:3079–3097 分别脱敏输入与位置，worker-approvals.ts:78–136 分开传递，worker-permission-cards.ts:63–82、106–132 保留同一请求，im-chat-http.ts:90–112 可承载两类字段。permission-presentation.ts:209–242、384–409 将位置与嵌套输入用于目标提取。复用现有动作、目标、来源和审批逻辑，在主聊内从同一条记录提取可对应的文件预览，保留原脱敏输入，避免在服务端另造结果或读取文件。未把原型样例当成某次实际执行的输入。

**原型操作**　独立使用 Chromium 打开新版原型，看过开关标注前后画面并实点各分支。证据在本机 `~/.codex/visualizations/2026/12/31/01a2ca58-fbf1-76f0-8ddc-be8883ed6443/v2/`，以下文件名均加 `gate2-r2-` 前缀。浏览器已关闭，未启动真实服务。

- A / S1、S2 · pass。close390.png、single.png、group.png、back1368.png。三项和三十项保持一行，前后消息可同读。单项展开显示拟写入内容，三项组中先看共同来源，再点 README.md 核对改动。紫色选中与邻近导航协调，详情没有重新挤占收起空间。
- B / S3、S4 · pass。pending.png、pending390.png、busy390.png、fail390.png、fail1100.png、denied390.png、after390.png、mix1100.png。待决时看得到具体改动、时效和逐项操作。模拟失败后拒绝说明保留，重试后拒绝单列。重置并允许后由三项变四项，回查第四项内容与待决时相同。普通消息、未读分界及四种未放行结果仍可辨。
- D / S5 · 超时、写入、普通短组与参数核对 pass。1368×840、390×844 的 initial.png、timeout390.png、args.png、params390.png、missing.png、missing390.png、write390.png、nested1368.png、nested390.png。来源两行带标签，修改前后相邻并用文字和浅色区分，文件路径连续可读。点开技术层可核对路径、原文、替换文本及 false，第三项 SKILL.md 的嵌套 input 保留。切换仅位置后明确提示缺少具体改动，位置单列且未伪造路径参数。关闭标注不改变展开状态和按钮位置。
- C × D / S2、S5 · 长组定位到正确文件，确认结果和来源 fail，见 R2-W1。尾部收起通过。

**架构、契约与 M1**　从 e3c0bf186 到本轮变更仅在该 unit。复核设计涉及的主聊组装、原消息操作、定位、逐条审批、已读与分隔，沿用 Round 1 对 MessagePane、MessageBubble、PermissionCard 与定位及阅读链路的判断。仅允许已确认连续同源请求归组，原消息身份和逐项决策仍归已有模块。delta 在原独立审批条款保留旧场景，新场景允许不同形式的比较和参数展示。M1 为单一前端交付，涵盖 A–D 与 S1–S5，要求对照脱敏消息及位置冲突、缺值、长文本等。实施后安排真实私聊、文件结果与回执、历史、录屏及前端体验和旅程审查，未改模型输入或交付载体，无迁移。原型只验证设计表达。

### 历史问题闭环

- R1-R1 · Author Resolution 为首稿 rejected，本稿已增设尾部收起。实点「连续 30 项」→「定位第 18 项」→滚至末尾→「收起 30 项」，尾部控件轻量，折叠回一行，桌面焦点回到摘要。见 tail390.png、back390.png、back1368.png。closed。

### Issues

- **R2-W1** · design.md:41、prototype.html:276–287。切到「连续 30 项」后直接「定位第 18 项」，关闭标注观察 loc1368.png、loc390.png。落点只见「修改 lookup_18.py」、路径和拟改内容，组头的「已允许」、派工与执行引擎全部在屏外。再展开「工具与参数」也只有派工 ID，见 locparams390.png。由搜索或引用直接进入的人未经过组头，无法在目标位置判断许可结果或识别发起方，须反向滚动跨过十多项，再找回目标。这与 S5 的组内回查目标冲突。建议在长组展开成员处补紧凑的许可结果与有标签的来源，或让组头信息在查看成员时保持可见。保留默认一行，避免给每个收起成员重复加来源。复查宽窄屏定位后能就地辨认结果、派工、引擎与拟改内容。

### Recommendations

无其他建议。

### Author Resolutions

- R2-W1 · accepted。复核 loc390.png 及原型后确认直接定位会丢失来源与结果。在 design.md 关键决策 4、定位数据流、原型对齐 C 及 prototype.html 的长组组头与定位中修正。长清单展开后组头在本组内保持可见，定位第 18 项时避开组头，已重新验证桌面、窄屏、手动打开、技术层、两端收起。见 v2/pinned1368.png、pinned390.png、pinned-tech390.png、manual390.png。短组与默认一行保持原样。

## Round 3

### Metadata

- reviewer: Codex /root/approval_gate（独立复审）
- target: feat-1267-approval-fold，HEAD 6d0096958，含本地修订。design.md、prototype.html SHA-256 前缀分别为 4d75971ff80b、25a36f0bec88。
- review_mode: closure
- mode_reason: 仅 R2-W1 的长组来源可见性和滚动落点修订，核对 C/D 及直接影响的展开和收起。需求、数据流边界、契约和 M1 分工未改。
- started_at: 2026-12-31T14:58:36+09:00
- completed_at: 2026-12-31T14:59:10+09:00
- duration: 34s

### Verdict

**Approved** · 0 CRITICAL / 0 WARNING。仅为设计与原型评审，真实客户端定位与阅读行为仍按 M1 验收。

### Coverage 与历史问题闭环

- R2-W1 · Author Resolution accepted · **closed**。design.md:41、52、71 已明确长组内持续显示结果与来源，定位避开组头，且同屏辨认列入 C。prototype.html:99–102、291、361 将组头限于展开的长组并给成员留出位置。其余判断 retained_from: Round 2。
- 独立以 Chromium 打开本轮原型，关闭标注，在 1368×840、1100×720、390×844 逐档实点「连续 30 项」→「定位第 18 项」。同屏可见绿色「已允许 30 项操作」、派工标题、执行引擎 Antigravity、浅紫高亮的 lookup_18.py、完整路径及拟改前后文本。组头与成员有细线分隔，用户无需回滚猜来源，目标行没有被遮盖。见 loc1368.png、loc1100.png、loc390.png。
- 展开「工具与参数」后许可和来源保持可见，完整参数可读。滚至末尾点击「收起 30 项」恢复单行，三档焦点均回到摘要。重新展开、手动滚动点开第 18 项再点组头也能收起。见 tech390.png、tail390.png、closed390.png、manual390.png。
- 上述独立截图均在 `~/.codex/visualizations/2026/12/31/01a2ca58-fbf1-76f0-8ddc-be8883ed6443/v2/`，文件名统一加 `gate2-r3-` 前缀。浏览器已关闭，未启动产品服务。

### Issues

无。

### Recommendations

无。

## Round 4

### Metadata

- reviewer: Codex /root/approval_gate（独立复审）
- target: feat-1267-approval-fold，HEAD 2491dfc73（spec v3），含工作区 design.md、prototype.html、specs/im/tool-timeline.md。设计和原型 SHA-256 前缀为 2118d8ff085a、82812bc7bb3f，原型与 v3/prototype.html 一致。
- review_mode: full
- mode_reason: S5 改为核对实际收到的审批摘要，新增 S6/S7 跨引擎与扩展工具，D/E 及验收样本随之调整。重新核查需求、数据依据、产品接线、契约和全部主交互。
- started_at: 2026-12-31T15:20:11+09:00
- completed_at: 2026-12-31T15:22:11+09:00
- duration: 120s

### Verdict

**Approved** · 0 CRITICAL / 0 WARNING。可供用户评审统一卡片设计。第二版原文与替换文本预览的结论不再适用。本轮没有验证真实产品实现或实际批准任何请求。

### Coverage 与证据

**输入边界与产品职责**　cli-runtime 的 drivers.ts:139–179、311–355 筛选字段，Codex 的文件集合和命令来自不同方法。acp-driver.ts:479–494、535–552 将动作、名称、位置与筛选过的输入组装为摘要，缺少目标或入参时可直接拒绝。cli-main-runtime.ts:2582、2784 与 dsh-integration 的 policy/approval.ts:586、index.ts:233–274 交接摘要，worker-approvals.ts:98–136 传入审批。worker-permission-cards.ts 和 im-chat-http.ts 保存独立请求及其已有信息。由此不能承诺拿到原始正文、补丁或完整调用。permission-presentation.ts 的类别判定可识别 ACP 动作，replay.json 两个 Codex 方法均落入 generic_tool。主聊天在现有类别、状态和来源之上补足可核实的文件集合与命令范围即可，按引擎分别维护卡片会重复决策、失败处理和终态逻辑。

**采集与模拟边界**　查看了 v3/data.py、data.json、native.mjs、bash-cli.mjs、replay.mjs 及对应 JSON。Claude Code 两份采集记录和 Codex、示例 ACP 四份回放记录的工具、动作、位置与摘要字段逐项比对一致。Antigravity 四份为作者按历史记录整理并替换字段值的样本，文件目标可与用户截图对照。本轮未访问生产、未重跑 CLI，未独立验证原始历史字段或未生成审批卡的 CLI 试验。来源说明明确区分 IM 历史、本机受控采集、协议回放和交互模拟，未把本机未触发人工审批的请求展示为实发卡片。

**独立原型走查**　Chromium 打开本轮 HTML，实点标注、来源说明、并排对比、技术详情、审批状态与长列表。以下截图位于 `~/.codex/visualizations/2026/12/31/01a2ca58-fbf1-76f0-8ddc-be8883ed6443/v3/`，文件名统一加 `gate2-r4-` 前缀。浏览器已关闭，无常驻服务。

- D/E · S5–S7 pass。1368×840 的 initial.png、src.png、files.png、cmds.png、cmdDetail.png、ext.png。演示栏标出来源与模拟决策，产品区按相同顺序读派工、引擎和范围。文件路径下有缺失提示，多文件可逐条核对。英文说明与等宽命令分开，有工作目录时单列。陌生名称有明确删除动作时标红目标，无此依据时保留查询标题及资源。默认无需读 JSON，浅底细线、米黄主按钮与原图邻近聊天协调。
- 390×844 实点十份记录的技术详情，解析每份可见 JSON，与 data.json 中对应 tool_input 全部相等。长命令及路径折行，页面宽度保持 390。tech8.png 中 input 为空、locations 单列在摘要内，没有伪造路径参数。见 narrow1.png、narrow3.png、narrow6.png、narrow8.png、narrow9.png、tech9.png。切换标注保留已展开详情，模拟允许后仍可回看相同命令和说明，见 bashAfter.png。
- A/B/C · S1–S4 pass（设计表达）。fold.png、closed.png 呈现 3/30 项各一行，上下消息可同读。1100×720 的 mixed.png、retry.png、denied.png、confirmed.png 显示未读分界、普通消息和四种未放行结果单列。模拟第三次审批，提交失败保留说明，重试拒绝仍为两项，重置并允许后仅增为三项。折叠与定位闭环见下。

**契约与实施验证**　主列表 MessagePane 保留分隔与单项消息身份，MessageContents、PermissionCard 复用原有独立审批识别及操作。分组仅针对已确认连续同源许可，不涉及服务端聚合、模型输入或权限扩展。delta 命中 canonical tool-timeline 的独立审批条款，保留旧卡、五终态与历史要求，允许按实际数据采用不同展示形式。M1 单一范围覆盖 A–E，实际搜索、逐项回执、刷新、已读、定位与滚动仍需真实私聊及录屏验证。隔离 IM 补种输入形态只用于核对字段和分支，未替代真实链路。后续前端体验、产品旅程和代码审查安排与影响相称，无一次性迁移。

### 历史问题闭环

- R2-W1 · accepted，仍 closed。pin1368.png 与 pin.png 中第 18 项同时可见许可结果、派工、引擎、文件和缺失提示。
- R1-R1 · 首轮 rejected，后续版本采纳，仍 closed。滚至 30 项末尾实点收起，焦点回摘要，见 closed.png。

### Issues

无。

### Recommendations

无。
