# bugfix-1185: 修复 Windows 文件流未捕获错误、关闭竞态、锁重试与技能迁移半成品问题

## Relations

- Related: `bugfix-1050-desktop-windows-solo-im-lan-and-ipc`, `bugfix-1097-windows-esm`

## 原始报告

> 汇总自本轮全仓 Windows 扫描（P1-7、P2-9/10/11/12/19/20）与外部缺陷汇总（06、09）：
> - 06 / P1-7：附件下载 `WriteStream` 无持续 `'error'` 监听，写盘失败（如 `ENOSPC`）抛出 `Unhandled 'error' event` 导致整个 Node 进程退出；Node 下载与 IM 媒体上传均在 `'finish'`（句柄尚未 `'close'`）即调用无重试 `rename`/`renameSync`，Windows 下易撞 `EBUSY`/`EPERM`，且 `media.ts` `finally` 无保护 `unlinkSync` 抛错会跳过 DB 与配额回滚。
> - 09 / P2-10：`agent-home-migration.ts` 直接向目标目录 `cp` 技能，中途 `EBUSY` 失败留下半成品；重试时 `exists(target)` 直接跳过并归档旧源导致 Skill 残缺；`cp` 缺 `verbatimSymlinks: true` 令相对符号链接指向已归档的旧路径；`moveDirectory`/`atomicWriteJson` 缺少 Windows 锁重试。
> - P2-9 / P2-11 / P2-12：`model-probe.ts` `finally` 无重试 `rm(home)` 覆盖探测结果；`lifecycle.ts` 死锁清理先删 `ownerPath` 再裸 `rename(lockDir)` 并吞错；`configuration.ts` 删除 Agent 清理 stash 无 `maxRetries`。
> - P2-19 / P2-20：`install.ts` 下发 `/install.sh` 未转 LF；`windows-private.ts` 使用 `process.env.SystemRoot!` 缺少兜底。

## 现象 / 复现

1. **下载写失败令 Node 进程退出**：`downloadAttachment()` 在 `WriteStream.write()` 返回 `true` 后等待慢网络块期间，若磁盘写入异步触发 `ENOSPC`/`EBUSY`，因未注册持续 `'error'` 监听，Node 直接以未捕获异常退出；正常完成路径在 `'finish'` 后立即 `rename`，在 Windows 上与异步 `fs.close(fd)` 句柄释放及杀软扫描竞态。
2. **IM 媒体上传竞态与配额泄漏**：`apps/im-server/src/media.ts` 同样未给 `WriteStream` 绑定持续 `'error'` 监听，且在 `'finish'` 后同步执行无重试 `renameSync`；失败回滚时 `finally` 中 `unlinkSync` 若撞 Windows 临时文件锁会中断执行，跳过 `DELETE FROM attachment_storage` 与 `usedBytes`/`ownerBytes` 回退。`user-avatars.ts` `renameSync` 同样无 Windows 锁重试。
3. **技能迁移中断导致半成品与断链**：`migrateAgentHomes()` 复制技能直接落入最终 `target` 目录，中途遇 `EBUSY` 留下部分文件；再次运行误将半成品当作已完成而跳过并归档源目录；同时 `fs/promises.cp` 默认 `verbatimSymlinks: false` 将相对软链改写为指向旧目录的绝对路径，归档后断链。
4. **Windows 临时锁导致探测/删锁/删除 Agent 报错，及 `/install.sh` CRLF / `SystemRoot` 缺失**：`model-probe.ts`、`lifecycle.ts`、`configuration.ts` 的 `rm`/`rename` 缺少重试或顺序颠倒；Windows 检出的 `/install.sh` 含 `\r\n` 导致 Linux/macOS 客户端执行报错；精简环境下 `process.env.SystemRoot` 缺失使 `join(undefined, ...)` 抛 `ERR_INVALID_ARG_TYPE`。

## 根因

1. **Node.js `WriteStream` 生命周期误用**：`'finish'` 仅表示用户态缓冲刷出，早于 libuv 异步 `fs.close(fd)`（`'close'` 事件）；且 `once(stream, 'drain')` 仅在背压窗口内挂载 `'error'` 监听，非背压阶段异步写错会变为未捕获异常。
2. **缺少统一的 Windows 瞬时句柄重试与原子暂存**：Windows 强制文件锁与 Defender 实时扫描会触发瞬时 `EPERM`/`EBUSY`/`EACCES`；`agent-home-migration.ts` 直接向最终目标目录复制而非先写同级隐藏暂存目录再原子 `rename`，破坏了中断可恢复不变量（须保留用户原有同名技能，同时绝不把迁移半成品当成已完成）。
3. **跨平台防御遗漏**：`/install.sh` 未规范化 `\r\n`；`windows-private.ts` 直接断言 `process.env.SystemRoot!`。

## 本次审查安排

| 审查编组 | 必须回答的问题 | 能力 | 验证方法与已有证据 |
|---|---|---|---|
| 代码与回归审查 | 流错误传播、`'close'` 等待、Windows 锁重试、迁移原子性与软链保留、死锁清理与配额回滚是否正确且不破坏既有不变量 | `change-code-review` | 冻结提交 diff + Node/IM 新增与既有单测结果 |

**关键旅程录屏**: 不录（纯后端 Node/IM 文件 I/O、流错误处理与迁移逻辑修复，无 UI 改动）。

## 修复

<!-- 实施完成后回填 -->

## 验证

<!-- 实施完成后回填 -->
