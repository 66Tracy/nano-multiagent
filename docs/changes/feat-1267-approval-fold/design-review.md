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
