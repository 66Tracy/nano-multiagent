# bugfix-1236 代码与验证审查记录

## 范围与版本

- Reviewed HEAD: `e386704976447a95c5647ee92e7961bbd7ee9602`
- Validated At: `e386704976447a95c5647ee92e7961bbd7ee9602`
- Base: `origin/develop` (`4b4e800b0`)
- 范围见 [spec.md](spec.md) 与 [design.md](design.md)，覆盖审计项 R3-08、R3-19 及产品决策 D2。

## 审查结果

| 问题 / 要求 | 能力、执行者与模式 | 判断 | 决定性证据与限制 |
|---|---|---|---|
| R3-08 + D2：全量易失性本地附件（`queued` / `uploading` / `failed`）跨路由阻断后台重载 | change-code-review，定向全量核查 | pass | `composer-draft-store.ts` 导出 `hasAnyVolatileComposerUploads` / `subscribeVolatileComposerUploads` 并在 6 处变更入口触发通知；`use-desktop-unsaved-form.tsx` 将其聚合到 `useHasDesktopUnsavedForm`。`desktop-unsaved-protection.test.tsx` 验证话题与主会话 3 种易失状态在切换路由后仍保持 `has_unsaved_form: true`，转 `ready` 后恢复 `false`。 |
| R3-08：补齐 6 处未注册设置/任务表单保护且不持久化代理密码 | change-code-review，定向全量核查 | pass | 已在 `DesktopNetworkProxyEditor`、`NodeRuntimeSettingsSection`、`CustomAcpWorkerModal`、`ChannelDialog`、`TaskEditor`、`AccountSecurityCard`（仅邮箱/密码内联表单，未触碰 OAuth）注册 `useDesktopUnsavedForm`。`desktop-unsaved-protection.test.tsx` 与 9 份相关 vitest 套件（56/56 用例）全部通过。 |
| R3-19：单飞期望态/确认态注意力协调器、退避重试、事件重同步与隐藏 `keepalive` | change-code-review，定向全量核查 | pass | `use-desktop-unsaved-form.tsx` 实现模块级单飞协调器、`[300, 600, 1200, 2400, 5000]` ms 退避、事件重同步与 `hidden`/`pagehide` 尽力而为 `keepalive: true` POST；`desktop-api.ts` 仅扩展客户端 `keepalive` 选项保持 HTTP 契约兼容。`desktop-unsaved-protection.test.tsx` 验证并发上限为 1、旧 `false` 延迟返回后立即补发 `true`、退避重试与隐藏 `keepalive` 均通过。 |
| 静态类型、全量 Desktop 套件与工程门禁（源码行数/多端对齐） | change-code-review，自动门禁核查 | pass | `src/IM/frontend` 下 `npx tsc -b --noEmit` 0 错误；全量 `src/desktop/` 25 份测试套件（155/155 用例，含 `desktop-solo.test.tsx` 复跑）全部通过；`custom-acp-worker-modal.tsx` 保持 798 行（<= 800 行），`desktop-unsaved-protection.test.tsx` 378 行（<= 400 行）；`check_source_size.py` 阻断 0 份。 |

## Findings 与关闭

实施与复核期间未遗留开放缺陷；`desktop-unsaved-protection.test.tsx` 初始测试夹具缺少 `effective.protocol` 且超出 400 行已即时修正并通过 `tsc -b --noEmit` 与行数复核。

## 流程收口

- 总评: Approved
- 开放问题: 无
- 归档状态: 已按 Full Change Unit 补齐 `spec.md`、`design.md`、`design-review.md`、`review.md`。
