# bugfix-1189: 修复 ACP 模型目录代际覆盖、Windows `.cmd`/MCP 入口与环境遮蔽、Browser 锁及后台弹窗问题

## Relations

- Related: `feat-932-cli-main-agent-runtimes`, `bugfix-1180-agy-acp-startup-and-permission-queue`

## 原始报告

> 汇总自外部报告（05、07 纯 Bug 部分）与全仓 Windows 扫描（P0-1 纯 Bug 部分、P1-6/8/9/11/12/13/14、P2-13/16、P3-3）：
> - 05：ACP 修改配置 A→B 后，`WorkerModelCatalogManager.inFlight` 仅按 `runtime` 键复用导致 B 不真正探测且 A 晚到结果/旧 worker `observe()` 覆盖 B 的模型目录。
> - 07（纯 Bug）/ P0-1（纯 Bug）/ P1-11：`probeAcpV1Models` 同步 `spawnForProbe` 抛错（如 Windows `.cmd` 拒绝非法参数）未被捕获分类，导致失败配置虚假报告 `ready_for_main: true`；`buildSafeWindowsBatchSpawn` 未转义尾部 `\` 吞掉后续参数；`findWindowsWorker` 对显式无后缀路径先命中 npm POSIX `#!/bin/sh` 包装器而非 `.cmd`；`signature.ts` 对 `claude.cmd` 内联传 `--system-prompt` 失败且 `CODEX_HOME` 大小写敏感。
> - P1-12：`host-mcp-stdio.ts` 与 `report-bridge.ts` 入口守卫严格比对 `process.argv[1] === fileURLToPath(import.meta.url)`，在 Windows junction / 8.3 短路径 / 大小写差异下静默退出 0。
> - P1-13：`HostDynamicMcpProxy` 构造的混合大小写 env（如 `Path`/`Temp`）被 `StdioClientTransport` 展开的大写 `getDefaultEnvironment()` 遮蔽，且关闭时未用 `terminateRuntimeTree` 清理 `.cmd`/`npx` 孙进程。
> - P1-14 / P2-13 / P2-16：`browser-connection.ts::seatDirectory` 假定 POSIX `SingletonLock` symlink 并无保护删锁住的 Chrome 目录；`browser.ts` `tabs.json` 并发裸 `renameSync` 崩溃且 `uploadFile` 大小写敏感校验 `privateDir`。
> - P1-6 / P1-8 / P1-9 / P3-3：`release.ts` `installedPackageManager` 注入大写 `PATH` 与 Windows `Path` 冲突；`browser-pairing.ts` 拉 `powershell.exe` 缺 `windowsHide: true` 与超时；`verify-reply`/`signature`/`cli-main-runtime`/`host-credential-vault` 清理无重试或异步 kill 残留临时凭据；`channel-host.ts` 浅拷贝 `{ ...process.env, ...env }`。

## 现象 / 复现

1. **旧探测/旧观察覆盖新 ACP 模型目录**：A 配置探测挂起期间改为 B 并 `refresh()`，B 复用了 A 的 `inFlight` 却未探测自身；或旧 worker 晚到 `observe()` 直接将当前配置 B 的 `config_fingerprint` 盖在 A 的模型列表上并标为 `ready`。
2. **Windows `.cmd` 解析与参数损坏**：显式配置 `C:\...\npm\opencode` 时返回无后缀 POSIX 脚本导致 `ENOEXEC`；参数末尾 `\`（如 `D:\`）变成 `"D:\"` 被 `CommandLineToArgvW` 吞掉后续参数；`claude.cmd` 签名内联传含引号/换行的 `--system-prompt` 必败；`probeAcpV1Models` 同步抛错逃逸，使失败配置留在 `unprobed` / `ready_for_main: true`。
3. **MCP 入口失效、环境变量遮蔽与孙进程泄漏**：8.3/junction 路径下 MCP stdio 直接退出 0；Windows 下 `env_template` 覆盖 `PATH`/`TEMP` 被 `StdioClientTransport` 大写默认键遮蔽；卸载 `npx` MCP 服务器后孙进程仍存活。
4. **Browser 与 Node 宿主 Windows 缺陷**：残留 Chrome 锁文件导致 `seatDirectory()` 抛 `EBUSY` 阻断后续所有浏览器任务；`tabs.json` 并发读写抛 `EPERM` 崩掉 Playwright 进程；每次本地状态刷新弹 `powershell.exe` 黑框；内置 `pnpm` 注入重复 `PATH`/`Path`。

## 根因

1. `WorkerModelCatalogManager` 缺少按 `(runtime, configFingerprint)` 的单飞与提交围栏，且 `runtime.workers.models.observed` 通知未携带触发该 worker 的 `configFingerprint`。
2. Windows 平台细节缺少统一边界：`findWindowsWorker` 后缀解析次序颠倒、`buildSafeWindowsBatchSpawn` 漏转义尾随反斜杠、入口守卫未经 `realpathSync` + `sameCanonicalPath`、`StdioClientTransport` 合并大写默认键未对齐、`client.close()` 未递归杀进程树。
3. 多处临时文件/目录清理与 `powershell.exe` 调用缺少 `windowsHide`、重试或锁容忍。

## 本次审查安排

| 审查编组 | 必须回答的问题 | 能力 | 验证方法与已有证据 |
|---|---|---|---|
| 代码与回归审查 | ACP 探测与 `observe()` 的指纹代际围栏、Windows `.cmd` 解析与尾部 `\` 转义、MCP 入口/env/进程树清理、Browser 锁容忍与 `powershell.exe` 隐窗是否直指根因且无回归 | `change-code-review` | 冻结提交 diff + `cli-runtime`/`dsh-integration`/`node` 新增与既有单测 |

**关键旅程录屏**: 不录（纯节点与 CLI/MCP 运行时后台修复，无 UI 改动）。

## 修复

<!-- 实施完成后回填 -->

## 验证

<!-- 实施完成后回填 -->
