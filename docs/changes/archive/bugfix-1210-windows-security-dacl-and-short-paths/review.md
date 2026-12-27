# Code Review: `bugfix-1210-windows-security-dacl-and-short-paths`

- **Change Unit**: `bugfix-1210-windows-security-dacl-and-short-paths` (Bugfix lite)
- **Base Ref**: `origin/develop` (`f663052a282a3b4bea09a8e47f15ea2b76f42e90`)
- **Pre-Fix Reviewed HEAD**: `ada661ce88418f95fe7c0d1021f1253bccdb5626`
- **Reviewed HEAD**: `b1805d2ab7a95b0fb067a325d37522a89434552a`
- **Validated At**: `b1805d2ab7a95b0fb067a325d37522a89434552a`
- **Reviewer**: Independent Code Reviewer (`change-code-review`, subagent `f9a0f9d8-9536-43b9-92e8-8bbfd579f12f`)
- **Spec Delta**: `no spec delta`
- **Overall Verdict**: `Approved`

## Review Results

| 维度 | 审查者 | Verdict | 关键结论 |
|---|---|---|---|
| BUG-W04 凭据路径守卫 8.3 短路径展开（`packages/dsh-integration/src/credentials/guard.ts`） | Independent Code Reviewer | Approved | `resolveWithExistingAncestor()` 改用 `realpathSync.native(cursor)`，在 Windows 真机通过 `GetFinalPathNameByHandleW` 展开 8.3 短路径，覆盖已存在凭据文件与不存在兄弟临时文件；真机回归单测 `windows-short-path-guards.test.ts` 通过。 |
| BUG-W05 CC 文件审批 8.3 短路径展开（`packages/dsh-integration/src/policy/file-approval.ts`） | Independent Code Reviewer | Approved | `workspaceFileAllowed()` 与 `resolvedTarget()` 统一改用 `nativeRealpath`（与 `codexFileAllowed()` 对齐），封堵 `.gitconfig`/`AGENTS.md.bak`/`.vscode` 等保护路径的 8.3 短名绕过，同时保持普通文件在长/短工作区拼写下均放行。 |
| BUG-W06 Windows 私密 NTFS DACL 防护（`windows-private-acl.ts`、`drivers.ts`、`lifecycle.ts`、`file-transfer.ts`） | Independent Code Reviewer | Approved | 直接通过 `execFile` 调用 `%SystemRoot%\System32\whoami.exe` 与 `icacls.exe`（无 shell 转义风险，参数 `*<sid>:(F)` 与 `*<sid>:(OI)(CI)(F)` 精确剥离继承 ACE），三处落盘均在写入凭据/敏感数据前先锁定空临时文件或新建目录并在异常路径清理句柄与临时文件；非 Windows 平台零开销空操作。复审发现并修复了 `resolveCurrentWindowsUserSid` 瞬时失败导致 `cachedUserSidPromise` 无法清除的缓存污染缺陷（`b1805d2ab`），并补齐缓存清除与复用回归测试。 |
| BUG-W07 `WindowsJobRunner.exe` 协同测试修复（`packages/cli-runtime/tests/windows-cmd-shim.test.ts`） | Independent Code Reviewer | Approved | 显式双向验证 `NANO_DISABLE_WINDOWS_JOB_RUNNER=1` 直接 `spawn(node.exe)` 与启用 `WindowsJobRunner.exe` 时经 `--spec-env NANO_JOB_RUNNER_SPEC` 传递解包后的 `node.exe` 命令，消除已编译 `WindowsJobRunner.exe` 后的 CI 回归。 |
| 隔离性、构建、类型与仓库门禁 | Independent Code Reviewer | Pass | 改动严格收敛于 Unit 1210 的 12 个文件，与并行分支（A4/A5/A6/A7）零重叠；8 个核心 Vitest 套件（35/35）+ `WriteStream` `ENOSPC` 用例（1/1）+ `approval-workspace.test.ts` 均通过（含真机 NTFS DACL 与已编译 `WindowsJobRunner.exe` / `GatewayHost.exe`）；`pnpm build`、`pnpm typecheck`、`pnpm inventory:contracts`（`publicExportErrors: []`）、`scripts/check_source_size.py`（阻断 0 份）、`tests/contract/test_runtime_dependency_contract.py`（17/17）全部通过。 |
| 契约 Delta 对齐 | Independent Code Reviewer | no spec delta | Bugfix lite Windows 安全边界与测试回归修复，新增 `@nano/cli-runtime` 内部跨包复用导出经 `inventory:contracts` 验收无违例，无外部产品契约变更。 |

## Findings

- `[MEDIUM][F1]` `packages/cli-runtime/src/drivers/windows-private-acl.ts:66-70`：`cachedUserSidPromise = promise.catch((error) => { if (cachedUserSidPromise === promise) cachedUserSidPromise = undefined; throw error; })` 将 `cachedUserSidPromise` 赋值为 `.catch(...)` 返回的新 Promise，导致 `cachedUserSidPromise === promise` 恒为 `false`；一旦 `whoami.exe` 首次发生瞬时错误（如超时），进程生命周期内后续所有私密落盘调用都会永久命中已拒绝的缓存 Promise。此外 `WINDOWS_SID_LINE_RE` 将子授权段上限收紧至 14 且缺少前缀分隔边界。已在 `b1805d2ab` 修复为先构造 `const cached = run().catch(...)` 再赋值 `cachedUserSidPromise = cached` 并收紧正则为 `/(?:^|[,"\s])(S-\d-(?:\d+-){1,15}\d+)"?\s*$/`，同时在 `packages/cli-runtime/tests/windows-private-acl.test.ts` 补齐瞬时失败清缓存与成功后复用缓存的回归单测，闭环复验确认 **closed**。

## 流程收口

- **总评**: `Approved`
- **开放问题**: 无
