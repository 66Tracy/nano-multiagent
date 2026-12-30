# 节点凭据保护设计审查

## Round 1

- reviewer / target 为独立审查者 `/root/credential_review`，`904988681` 上 feat-1252 首稿 spec、design 与 M1 骨架。
- review_mode 为 full，mode_reason 为 Gate 2 首轮，覆盖 S1–S5 及全部跨端边界。
- started_at 2026-12-30T22:57:45+09:00
- completed_at 2026-12-30T23:00:00+09:00，duration 135s

### Verdict

Issues Found，3 CRITICAL / 1 WARNING。无历史问题。

### Coverage 与证据

- S1、S2 的入口成立。Web `model-services-panel.tsx:389,444,509`、iOS `ModelServiceModels.swift:273–284`、Desktop `im_proxy.rs:237` 对应 IM `onboarding.ts:80–108,184–194`、`node-control-helpers.ts:347–354,414–424` 与节点 `node-command-handlers.ts:156–197,293–297,376–445`。在构造请求前封装、节点按用途解封，保留模型同源和确认规则、聊天卡片独立门槛，符合职责。公钥登记核对见 `gateway-registration.ts:75–77`，密钥及用途分离见 `channel-credentials.ts:158–194`。复用合理，首次信任、HTTP 会话与本机边界已说明。
- S3–S5 的产品保证及 delta 主要落点正确，通道、恢复与事件源的差异见下。单一 M1 无并行冲突，双读未要求生产批量改写。保留现有布局和明确文字替换无需原型。真实包、非回环 HTTP、录屏及跨层合成标记观察与影响相称，Google 外部验证仍是发布前置。未改变模型工具语义。此轮只审设计，不作实现、画面或实网验收。
- 用户新增的管理员重置链接约束与 IM 身份另案相容。现行 `docs/specs/im/auth-tenancy.md:351–365`、`apps/im-server/tests/auth-email-recovery.test.ts:330–369` 可承接回归，冻结首稿未载该澄清。

### Issues

- **R1-C1 · CRITICAL**　spec:30–32、design:47,69,102,123 将飞书视为可离线新写。现行 `docs/specs/im/agents-nodes.md:655–666`、`apps/im-server/src/channels.ts:875–901`、`apps/im-server/tests/agent-settings.test.ts:191–215` 明确拒绝全部离线变更。应保留离线只读和在线受理后断线续用，分别验收。否则将放开原权限条件，且与要求保留的 Scenario 正面冲突。
- **R1-C2 · CRITICAL**　design:67–71 只保留上次密文，以解密确认生效，无法兑现 S4。飞书换 App ID 后旧密文绑定的是旧 ID。即使新密文能解开，`managed-channels.ts:229–235,267–293` 已写缓存并停旧实例，之后 `packages/channels/src/feishu.ts:114–119` 才检查身份；`packages/personal-assistant/src/event-sources.ts:504–541` 对解密或启动失败也会移除实例。须明确保留完整已确认目标和版本、节点缓存及切换判据，区分已解密、已应用、已连接。验收可解密但鉴权或启动失败再断线重启，旧配置仍可用，不恢复已撤销项。
- **R1-C3 · CRITICAL**　design:63,71,81 未覆盖首次注册时仅存节点的旧通道。节点 `apps/node/src/channel-host.ts:218–229` 及 `managed-channels.ts:88–112,163–166` 从本机配置或既有缓存引导，IM `channels.ts:538–598` 可能尚无记录。此时按中心既存记录判 v1 会拒绝正常升级。明确由节点在首次 bootstrap 前将本机旧凭据按当前归属封为 v2，保留资源身份，与已有中心清单双读分开验证。
- **R1-W1 · WARNING**　design:75–77,117 未覆盖聊天提案发起 Gmail 的失败恢复。`apps/im-server/src/event-source-proposals.ts:437–487` 先建来源，后发起 OAuth，最后标记提案已确认。增加节点往返后，若取得 challenge 时断线，重试同一卡片可能重复建源。应明确同一提案沿用同一来源，从设置或卡片续办，并覆盖失败后重试与正常授权两种旅程。

### Recommendations

无额外要求。

### Author Resolutions

- R1-C1 accepted。agents-nodes.md 的离线只读和已受理续办具有不同条件。已改 S3、取钥、持久清单与 M1。
- R1-C2 accepted。核实 managed-channels.ts 与 event-sources.ts 后删除了仅靠旧密文回滚的假设。S4 与“切换边界”明确保护完整旧条目的时点，保留当前已受理后外部连接失败与换绑停旧语义，避免突破用户指定的现状。
- R1-C3 accepted。按 channel-host.ts 与 channels.bootstrap 的现有本机首引导增加 v2 封装与双路径验收。
- R1-W1 accepted。按 event-source-proposals.ts 创建顺序规定了异步授权前的原子确认、重入与续办。
- 另依用户明确补充，增加 S6 管理员生成和复制一次性重置链接的回归，不改登录或重置协议。

## Round 2

- reviewer / target 为独立审查者 `/root/credential_review`，`904988681` 上 feat-1252 修订稿及 Round 1 Author Resolutions。
- review_mode 为 full，mode_reason 为 S3、S4 受理边界调整及 S6 新增用户约束，重核核心流程、契约与 M1。
- started_at 2026-12-30T23:01:17+09:00
- completed_at 2026-12-30T23:01:58+09:00，duration 41s

### Verdict

Approved，0 CRITICAL / 0 WARNING。

### Coverage 与证据

- S1、S2、S5 的 Web、Desktop、iOS、IM、Node 与运行时组装见 Round 1 Coverage。对照 design:14,29–33,41–65,81–90，客户端封装、注册公钥、用途隔离、敏感回执、无明文降级、同源沿用与原卡片门槛仍匹配。部署不需批量改写。无法独立确认网页来源、旧端首次明文请求及 Google PKCE 发布前置均已标明。
- S6 沿用 `company-members-page.tsx:51–53,129–175` 的生成和复制入口，`identity-routes.ts:1181–1189` 由管理员发起，`identity.ts:1496–1529,1563–1585` 负责成员条件、摘要、15 分钟期限、单次消费和旧会话撤销。design:25,112,125 保留 IM 自身责任，节点离线可用，符合 `auth-tenancy.md:351–365`。保留 `auth-email-recovery.test.ts:272–369` 与独立浏览器角色实测安排，未扩大保密声明。
- design:96–131 按现有产品入口与实际包验证，录屏和敏感信息遮挡适当，未新增布局决定或模型工具语义。单 M1 覆盖 S1–S6 及下面的恢复路径。delta 归属与现行条件相容，身份协议保持不变。本轮只审设计，尚无产品实测结论。

### 历史问题闭环

- **R1-C1 · closed**　Author accepted。spec:32–34、design:49,71,125 已区分离线新写拒绝与在线受理后续办。符合 `agents-nodes.md:655–667` 及 `agent-settings.test.ts:191–215`。
- **R1-C2 · closed**　Author accepted，按保留现有体验校准失败承诺。spec:38–40、design:73,125 分开未受理、本地验证、实际运行。保护完整旧条目及缓存，已换绑或撤销的不复活。已应用后第三方鉴权或启动失败按现行规则报告和重启，不自动恢复旧身份。符合 `external-channels.md:441–473` 及 Round 1 查明的实际启动顺序。
- **R1-C3 · closed**　Author accepted。design:75,125 对应 `managed-channels.ts:88–112,163–166` 与 `channels.ts:538–598`，仅中心要求首次引导时在节点本地重封，保留通道身份，禁止旧缓存覆盖已有权威清单或删除记录。
- **R1-W1 · closed**　Author accepted。design:79,125 针对 `event-source-proposals.ts:411–429,437–487` 的建源与确认分离，在网络请求前原子关联提案与唯一来源，重复确认复用，删除后终止，断线可从原来源续办。

### Issues 与 Recommendations

无。

### Author Resolutions

复核通过，R1 四项已闭环，R2 无新增问题。设计完成，实施与跨端验收尚未执行。
