# bugfix-1210-windows-security-dacl-and-short-paths

## 1. 背景与问题

在 Windows 真机（尤其是多用户 SID 继承的 `%TEMP%` 环境与启用 8.3 短文件名的 NTFS 卷，以及编译出 `WindowsJobRunner.exe` 的 Windows CI 环境）上存在 4 类安全与回归缺陷：

1. **BUG-W04（凭据路径守卫 8.3 短路径绕过）**：`packages/dsh-integration/src/credentials/guard.ts` 的 `resolveWithExistingAncestor()` 使用 `realpathSync(cursor)`，在 Windows 上不会调用 `GetFinalPathNameByHandleW` 展开 8.3 短路径（如 `C:\Users\ADMINI~1\...\CREDEN~1.YAM`），导致 `.credentials.yaml`、`channel-credentials-v1.pem` 与 `acp-worker-secrets.json` 可被 8.3 别名绕过。
2. **BUG-W05（CC 文件审批 8.3 短路径绕过）**：`packages/dsh-integration/src/policy/file-approval.ts` 的 `workspaceFileAllowed()` 仍使用非 native `realpath`，而未像 `codexFileAllowed()` 一样使用 `nativeRealpath`，导致 CC 模式下保护文件与目录（如 `.gitconfig` -> `GITCON~1`、`AGENTS.md.bak` -> `AGENTS~1.BAK`、`.vscode` -> `VSCODE~1`）可被 8.3 短名绕过。
3. **BUG-W06（多用户 Windows NTFS DACL 泄露）**：在 `%TEMP%` 等继承了额外用户 SID 的 Windows 环境中，Node 的 `mode: 0o600` / `0o700` 无法剥离继承 ACE，导致以下路径创建出的敏感文件泄露给额外用户 SID 并触发 `expectPrivateFile` / `expectPrivateWindowsFile` 失败：
   - `apps/node/src/file-transfer.ts`（`downloadAttachment` 的托管下载目录与外部/HTTP 临时下载文件）；
   - `apps/node/src/lifecycle.ts`（`atomicPrivate`，负责 `.credentials.yaml`、`config.yaml`、`acp-worker-secrets.json` 等原子私密落盘）；
   - `packages/cli-runtime/src/drivers/drivers.ts`（Claude CLI `--mcp-config` 临时目录及 `mcp.json` / `prompt.txt`）。
4. **BUG-W07（PR #988 与 #986 合入回归）**：当 `tests/integration/windows/build-helpers.ps1` 编译出 `WindowsJobRunner.exe` 后，`CliProcess` 会用 `WindowsJobRunner.exe` 包装已解包的 `.cmd` shim 启动规格；`packages/cli-runtime/tests/windows-cmd-shim.test.ts` 原测试硬编码期望直接 `spawn(node.exe)`，导致在已编译 `WindowsJobRunner.exe` 的 Windows CI 上必挂。

## 2. 根因修复方案

1. **展开 Windows 8.3 短路径（BUG-W04 & BUG-W05）**：
   - `packages/dsh-integration/src/credentials/guard.ts`：`resolveWithExistingAncestor()` 改用 `realpathSync.native(cursor)`，确保已存在文件与不存在兄弟路径的现有祖先均通过 Win32 `GetFinalPathNameByHandleW` 规范化展开后再做受保护凭据匹配。
   - `packages/dsh-integration/src/policy/file-approval.ts`：`workspaceFileAllowed()` 与 `resolvedTarget()` 统一改用 `nativeRealpath`（与 `codexFileAllowed()` 一致），封堵 CC 模式下的 8.3 短名绕过。
2. **新增跨包可复用的 Windows 私密 NTFS DACL 助手并接入三处落盘点（BUG-W06）**：
   - 新增 `packages/cli-runtime/src/drivers/windows-private-acl.ts` 并经 `@nano/cli-runtime` 导出（严格遵守 `test_runtime_dependency_contract.py` 包边界）：通过 `%SystemRoot%\System32\whoami.exe` 解析并进程内缓存当前用户 SID，通过 `%SystemRoot%\System32\icacls.exe`（`/inheritance:r /grant:r *<sid>:(F)` 与 `*<sid>:(OI)(CI)(F)`）在非 POSIX 路径上仅授予当前用户 `FullControl` 并剥离所有继承 ACE；非 Windows 平台零开销空操作。
   - `packages/cli-runtime/src/drivers/drivers.ts`：在向 `mkdtemp` 临时目录写入 `mcp.json` / `prompt.txt` 之前先调用 `protectWindowsPrivateDirectory(directory)`，保证凭据文件从首字节起即仅当前用户可读。
   - `apps/node/src/lifecycle.ts`：`atomicPrivate()` 在以 `wx` 创建空 `.tmp` 文件后、写入任意内容前调用 `protectWindowsPrivateFile(temporary)`，并在异常路径清理句柄与临时文件。
   - `apps/node/src/file-transfer.ts`：`downloadAttachment()` 在新建下载目录时调用 `protectWindowsPrivateDirectory(destDir)`，并在 `external:` 与 HTTP 流式两条下载路径的 `O_CREAT | O_EXCL` 空临时文件上先调用 `protectWindowsPrivateFile(temporary)` 再写入数据（HTTP 流式路径保持使用标准 `createWriteStream(temporary, { flags: 'r+' })` 以兼容 `WriteStream` 错误处理路径）。
3. **修复 `windows-cmd-shim.test.ts` 与 `WindowsJobRunner.exe` 协同验证（BUG-W07）**：
   - 更新 `packages/cli-runtime/tests/windows-cmd-shim.test.ts` 中 `CliProcess` 用例，显式同时验证两种模式：
     - `NANO_DISABLE_WINDOWS_JOB_RUNNER=1` 时直接 `spawn(node.exe, [cli.js, ...args])` 且 `windowsVerbatimArguments: false`；
     - 启用 `WindowsJobRunner` 时 `spawn(WindowsJobRunner.exe, ['--spec-env', 'NANO_JOB_RUNNER_SPEC'])` 且环境载荷中的 `application` / `commandLine` 为已解包的 `node.exe` 命令而非 `cmd.exe`。

## 3. 验证计划

- 单元测试与回归测试：
  - 新增 `packages/dsh-integration/tests/windows-short-path-guards.test.ts`（覆盖 BUG-W04 与 BUG-W05 真机 NTFS 8.3 短路径拦截）；
  - 新增 `packages/cli-runtime/tests/windows-private-acl.test.ts`（覆盖 SID 解析、跨平台空操作、`icacls` 参数与真机 Windows NTFS DACL 验证）；
  - 扩展 `apps/node/tests/file-transfer.test.ts` 验证 HTTP 流式与 `external:` 下载文件的 `expectPrivateFile`；
  - 回归 `apps/node/tests/solo-bridge-models.test.ts`、`apps/node/tests/bootstrap.test.ts`、`apps/node/tests/windows-file-io-and-migration.test.ts`（`WriteStream` `ENOSPC` 用例）、`packages/dsh-integration/tests/local-worker-computer.test.ts`、`packages/cli-runtime/tests/windows-cmd-shim.test.ts`、`packages/cli-runtime/tests/windows-job-runner.test.ts`。
- 构建与仓库门禁：`pnpm build`、`./tests/integration/windows/build-helpers.ps1`、`pnpm typecheck`、`scripts/check_source_size.py`、`tests/contract/test_runtime_dependency_contract.py`、`tests/contract/test_test_naming_and_size_contract.py`。
