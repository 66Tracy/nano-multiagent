# bugfix-1191: 修复 PA/Channels SQLite 锁超时、HEARTBEAT CRLF/BOM、事件源启动失败残留、长休眠定时调度与渠道凭据/微信 Windows 缺陷

## Relations

- Related: `feat-932-cli-main-agent-runtimes`, `feat-785-pa-proactivity`

## 原始报告

> 汇总自外部报告（17、18）与全仓 Windows 扫描（P1-21、P2-18、P2-20(wechat SystemRoot)、P2-21、P3-2(wechat)、P3-5(wechat)）：
> - 17：`ManagedEventSources.startItem` 在 `await runtime.start()` 之前将实例写入 `this.instances`，若启动抛错未移除该幽灵实例，后续同 revision 的 `applyManifest` 命中 `generation` 短路并虚假回报 `applied` 而不重试。
> - 18：`recurrence.ts::resolveDueOccurrence` 用硬编码 `10,000` 次步进循环推进周期性日程，长休眠（如 `every 60s` 超过 ~7 天）后返回过旧 `dueScheduledAt`。
> - P1-21：`heartbeat-policy.ts::heartbeatTasks` 正则不兼容 `\r\n` 且不剥离 UTF-8 BOM，Windows 编辑器保存的 `HEARTBEAT.md` 解析失效。
> - P2-18：PA 8 个 SQLite 存储与 WeChat SQLite 连接未设置 `PRAGMA busy_timeout=5000`，Windows 杀毒软件扫描或并发读取易即刻抛 `SQLITE_BUSY`。
> - P2-21 / P2-20 / P3-2 / P3-5：`channel-credentials.ts` 在 Windows 跳过 `chmod(0o600)` 且未做 NTFS ACL 保护、`ChannelKey.loading` 去重键区分大小写；`wechat/inbound.ts` 未清洗 Windows 保留设备名与尾部点/空格；`wechat/connection.ts` `purgeWeChatChannelState` 删除缺重试；`wechat/state-permissions.ts` 对 `process.env.SystemRoot!` 裸非空断言。

## 现象 / 复现

1. **事件源启动失败后永远不重试**：`local_plugin` 首次 `start()` 抛错（例如瞬时依赖或路径不可用），下次同 `source_revision` reconcile 直接跳过启动并向 IM 上报 `applied`。
2. **长休眠后定时任务触发过旧时间戳**：机器休眠超过 10,000 个周期（如每分钟任务休眠 10 天）醒来时，`resolveDueOccurrence` 返回 7 天前的 `dueScheduledAt`，而不是最近一次错过时刻。
3. **Windows `HEARTBEAT.md` 失效**：带 BOM 或 CRLF 的 `tasks:` 块与 `at:`/`cron:` 无法被正确解析，回退把整份 YAML 当普通 prompt 文本。
4. **Windows SQLite 锁、私钥权限与微信附件名缺陷**：短时并发或杀软扫描立即抛 `SQLITE_BUSY`；`channel-credentials-v1.pem` 在 Windows 继承默认宽 ACL；微信附件名为 `CON.txt` 或 `report. ` 在 Windows 写盘失败。

## 根因

1. `ManagedEventSources.startItem()` 缺少启动失败回滚（`this.instances.delete` + `runtime.stop()`）。
2. `resolveDueOccurrence()` 采用线性步进搜索而非对 `every` 闭式求解 + 对通用周期做单调二分搜索。
3. `heartbeatTasks()` 未在入口统一归一 BOM 与行尾；SQLite 初始化缺少 `PRAGMA busy_timeout=5000;`；渠道凭据与微信模块缺少 Windows ACL / 大小写 / 保留设备名 / `SystemRoot` 兜底 / 重试处理。

## 本次审查安排

| 审查编组 | 必须回答的问题 | 能力 | 验证方法与已有证据 |
|---|---|---|---|
| 代码与回归审查 | 事件源失败回滚与同 revision 重试、长休眠 `resolveDueOccurrence` 二分与闭式求解正确性、`HEARTBEAT.md` CRLF/BOM 归一、SQLite `busy_timeout` 及渠道凭据/微信 Windows 加固是否直指根因且无回归 | `change-code-review` | 冻结提交 diff + `cli-runtime`/`channels`/`personal-assistant` 新增与既有单测 |

**关键旅程录屏**: 不录（纯后台调度、存储与渠道底层修复，无 UI 改动）。

## 修复

<!-- 实施完成后回填 -->

## 验证

<!-- 实施完成后回填 -->
