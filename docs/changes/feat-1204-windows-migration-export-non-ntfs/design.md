# feat-1204: Windows Solo Docker 迁移包支持导出到 FAT32/exFAT/SMB 与本机私有暂存隔离 — 技术设计

## 整体思路

围绕 **私有暂存隔离 → 三档安全成品发布 → 可选契约透传与成功页提醒** 三层做根因重构，彻底消除对目标目录必须为同卷 NTFS 的隐式假设，同时严守 NTFS 安全基线不回退：

1. **Windows 私有文件与目录原语扩展（`apps/im-server/src/windows-private.ts`）**：
   - 将 `createWindowsPrivate(path, kind)` 的 `kind` 扩展为 `'secret' | 'export' | 'archive'`：
     - `'secret'`：完全保持既有行为（原子 `CreateNew` + 私有 ACL + `Assert-PrivateAcl` + 写入 32 字节随机密钥；并发 `EEXIST` 返回 0）；
     - `'export'`：完全保持既有行为（创建带 `ContainerInherit,ObjectInherit` 私有 ACL 的暂存目录并在其内创建 `archive.tmp`）；
     - `'archive'`：以 `CreateNew` + `FileSecurity`（仅当前用户 `FullControl`、禁用继承）创建单个空的成品目标文件并执行 `Assert-PrivateAcl` 校验；若文件已存在（`HResult & 0xFFFF in 80, 183`）退出码 `183` 映射为 `EEXIST`，绝不覆盖已有导出包。
   - **清晰错误分类**：
     - 磁盘满（`HResult & 0xFFFF in 39, 112`）→ 退出码 `112` → 抛出 `{ code: 'ENOSPC' }`；
     - 目标已存在（`'archive'` 且 `80, 183`）→ 退出码 `183` → 抛出 `{ code: 'EEXIST' }`；
     - 目标卷不支持 NTFS ACL（`Expected private IM ACL`、`UnauthorizedAccessException` / `PlatformNotSupportedException` / `InvalidOperationException` / `NotSupportedException` 或 Win32 错误 `1` `ERROR_INVALID_FUNCTION`、`50` `ERROR_NOT_SUPPORTED`、`87` `ERROR_INVALID_PARAMETER`、`1332` `ERROR_NONE_MAPPED`）→ 退出码 `50` → 抛出带 `{ code: 'EACLUNSUPPORTED' }` 的 `Error`，便于上层精准识别非 NTFS/SMB 卷而绝不吞掉 `ENOSPC`、`EEXIST` 或路径权限异常；
   - `SystemRoot` 解析兼容 `process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'`。

2. **本机私有暂存与三档安全发布（`apps/im-server/src/docker-migration-export.ts`）**：
   - **私有暂存根解析（`preparePrivateStagingDir`）**：
     - 候选项按顺序尝试：`[join(dirname(resolvedSourceDb), ".migration-staging"), join(tmpdir(), "crewden-migration-staging")]`（若 `resolvedSourceDb` 所在目录本身位于非 NTFS 盘或只读路径，自动落到本机系统盘 `tmpdir()`）；
     - 启动前清理候选暂存根下与旧版 `resolvedOutputDir` 下残留的 `.staging-*` 目录；
     - 在 Windows 上对选中候选根内新建的 `.staging-<uuid>` 调用 `createWindowsPrivate(stagingDir, "export")`；若首候选返回 `EACLUNSUPPORTED` 则尝试下一个本地 NTFS 候选；若全部候选均无法创建私有暂存目录或遇 `ENOSPC` 则直接报错，绝不退回明文暂存到非 NTFS 卷；
     - 在 POSIX 上以 `mkdir(..., { recursive: true, mode: 0o700 })` + `chmod(0o700)` 创建私有暂存目录；
     - 导出完成或异常在 `finally` 中 `rm(stagingDir, { recursive: true, force: true })` 彻底回收，确保 `outputDir` 内全程零明文碎片。
   - **三档成品发布（`publishArchiveFile`）**：
     - `writeTarGzArchive` 始终先把完整的 `.tar.gz` 写入私有暂存目录内的 `archive.tmp`（Windows 打开预先由 `createWindowsPrivate` 建好的 `archive.tmp` 使用 `flags: "r+"`；POSIX 使用 `mode: 0o600`），流写完成后再调用 `publishArchiveFile` 将 `archive.tmp` 发布至 `destinationTarGzPath`：
       - **Windows 路径**：
         1. **档位 1（同卷 NTFS 硬链接）**：尝试 `link(tempPath, destinationTarGzPath)`。成功则返回 `{ storageAclProtected: true }`（O(1) 零拷贝，严格保留私有 NTFS ACL）；
         2. **档位 2（跨卷 NTFS 私有流写）**：若 `link` 抛出跨卷/无硬链接错误（`EXDEV` / `EPERM` / `ENOTSUP` / `EINVAL` / `EACCES` / `ENOLINK` / `EISDIR`），尝试 `createWindowsPrivate(destinationTarGzPath, "archive")` + `pipeline(createReadStream(tempPath), createWriteStream(destinationTarGzPath, { flags: "r+" }))`。成功则返回 `{ storageAclProtected: true }`；流写中途失败时 `rm(destinationTarGzPath, { force: true })` 清理半成品并抛出（`ENOSPC` 映射为 `507 disk_space_exhausted`）；
         3. **档位 3（FAT32/exFAT/SMB 非 ACL 卷降级）**：仅当档位 2 的 `createWindowsPrivate(..., "archive")` 抛出 `code === "EACLUNSUPPORTED"` 时，执行 `pipeline(createReadStream(tempPath), createWriteStream(destinationTarGzPath, { flags: "wx", mode: 0o600 }))`（非覆盖独占写入；中途异常或 `ENOSPC` 时立即 `rm(destinationTarGzPath, { force: true })` 并抛出），成功后返回 `{ storageAclProtected: false, securityNotice: NON_NTFS_SECURITY_NOTICE }`。
       - **POSIX 路径**：
         1. 尝试 `chmod(tempPath, 0o600)` + `rename(tempPath, destinationTarGzPath)`；
         2. 若遇 `EXDEV`（跨文件系统挂载点，如 macOS 导出至外接 U 盘 / SMB 卷），写入 `destinationTarGzPath` 同目录临时文件（`flags: "wx", mode: 0o600`）并 `rename` 原子落位，异常时删除临时文件。
     - **可测性设计**：`ExportDockerMigrationInput` 增加仅供单测使用的可选内部钩子/回调参数（`onBeforeArchive?: (ctx: { stagingDir: string }) => Promise<void> | void` 与可选底层原语注入 `platformOps`），确保在 macOS/Linux CI 上也能确定性全分支测试 Windows 三档发布（同卷 NTFS `link`、跨卷 NTFS `EXDEV` → 私有流写、非 NTFS FAT32/exFAT/SMB `EACLUNSUPPORTED` → 降级独占流写 + `security_notice`、`ENOSPC` 清理与 `EEXIST` 不覆盖），并在 Windows CI 上跑真实原生 NTFS ACL 校验。
   - **返回值扩展**：`ExportDockerMigrationResult` 新增可选字段 `storage_acl_protected?: boolean` 与 `security_notice?: string`（正常受保护导出不附带 `security_notice`；降级至非 NTFS/SMB 时附带明确中文清理提醒）。

3. **Desktop 契约与成功页提醒（`desktop-http.ts`、`solo_export.rs`、`solo-docker-export-dialog.tsx`）**：
   - `packages/product-contracts/src/desktop-http.ts`：在 `soloDockerExportResult` 新增可选字段 `security_notice: z.string().nullable().optional()`，运行 `pnpm exec tsx scripts/generate-desktop-http.ts --ack-shell-protocol` 同步 `apps/desktop/src/generated_desktop_http.rs` 与 `packages/product-contracts/src/desktop-shell-protocol.json`（纯增量可选响应字段，100% 向后兼容）。
   - `apps/desktop/src/host_server/solo_export.rs`：解析 CLI stdout JSON 时若存在非空 `security_notice`，写入返回 JSON 的 `security_notice` 字段并通过 `desktop_http::valid_solo_docker_export_reply` 校验。
   - `src/IM/frontend/src/features/settings/remote-access/solo-docker-export-dialog.tsx`：当 `result.security_notice` 非空时，在导出成功视图中展示醒目温和的安全提示条（`data-testid="docker-export-security-notice"`，`role="status"`），中文直接展示 `result.security_notice`，英文展示对等的明确清理提醒。

## 五端对齐矩阵

| 端 | 处置状态 | 说明 |
|---|---|---|
| `Web` | `platform-exempt` | Solo Docker 迁移包导出仅在 Desktop 本机托管团队内提供，纯浏览器 Web 端无此能力 |
| `Desktop (macOS)` | `native-sync` | 同步受益于本机私有暂存隔离与 POSIX 跨卷 `EXDEV` 导出兼容，共享 `solo_export.rs` 与 `solo-docker-export-dialog.tsx` |
| `Desktop (Windows)` | `native-sync` | 核心目标端：新增本机 NTFS 私有暂存、`windows-private.ts` `archive` 原语、三档发布与非 NTFS/SMB `security_notice` 提醒 |
| `iOS` | `platform-exempt` | iOS 客户端不托管 Solo IM 服务，无 Docker 迁移包导出功能 |
| `Node / IM Server` | `native-sync` | 更新 `apps/im-server/src/docker-migration-export.ts`、`apps/im-server/src/windows-private.ts` 与 `packages/product-contracts/src/desktop-http.ts` |

## 契约层增量 (delta-spec)

- `docs/specs/im/desktop-client.md`（锚点：`### Requirement: Desktop 本机托管团队支持一键导出 7×24 Docker 自部署迁移包` 下的 `#### Scenario: 在线导出事务一致性 Docker 迁移归档并按官方容器契约无锁死登录与保留业务数据`）：
  - **MODIFIED**：保留既有全部条款，补充跨卷与非 NTFS 导出隔离约束：导出全过程的明文数据库快照与会话密钥暂存必须限制在本机私有暂存目录内（Windows 强制受 NTFS 私有 ACL 保护、POSIX 权限 `0o700`），绝不在目标导出目录留下明文暂存碎片；最终 `.tar.gz` 成品支持导出至跨盘符或 FAT32/exFAT/SMB 等不支持 NTFS ACL/硬链接的目标目录（同卷与跨卷 NTFS 均保持成品私有 NTFS ACL；目标卷不支持 NTFS ACL 时安全独占写入成品并在导出成功视图附加清晰的安全清理提醒）。

## 本次审查安排

| 审查编组 | 必须回答的问题 / 对应目标 | 能力与使用阶段 | 证据方法、范围与共享定位 |
|---|---|---|---|
| 编组 1：私有暂存隔离、Windows 三档发布、契约透传与成功页安全提醒审查 | 1. 明文暂存是否彻底迁出 `outputDir` 并在异常/完成时清理干净，Windows 暂存候选回退是否绝不把明文落到非 NTFS 卷；<br>2. `windows-private.ts` `kind: 'archive'` 与退出码（`112`/`183`/`50`）是否准确区分 `ENOSPC`/`EEXIST`/`EACLUNSUPPORTED` 且不影响既有 `'secret'`/`'export'`；<br>3. `publishArchiveFile` 三档发布是否在跨卷 NTFS 维持私有 ACL、仅在 `EACLUNSUPPORTED` 降级独占 `wx` 写并附 `security_notice`、`ENOSPC` 清理半成品且不覆盖已有文件；<br>4. `desktop-http.ts` / `generated_desktop_http.rs` / `desktop-shell-protocol.json` / `solo_export.rs` / `solo-docker-export-dialog.tsx` 透传与前端展示是否完整兼容并通过门禁。 | `change-code-review`（Gate 4） | 核查完整 git diff、`apps/im-server/tests/docker-migration-export.test.ts`（含三档发布模拟、`ENOSPC`、`EEXIST`、零明文滞留与 POSIX 跨卷 `EXDEV` 回归）、`apps/desktop` `solo_export` 契约与宿主单测、前端 `SoloDockerExportDialog` Vitest 单测（有/无 `security_notice` 两种态）、`check:client-contracts`、`contract-inventory --check`、`docs_check.py`。 |

**关键旅程录屏**：不需要（本单前端仅在既有导出成功视图增加一行可选 `security_notice` 状态提示条，未新增交互流程或弹窗层级，由单元与组件测试完整验证渲染与文案即可）。

## 风险与回退

- **风险 1**：`windows-private.ts` PowerShell 脚本需兼容 Windows PowerShell 5.1 语法且准确捕获非 NTFS 卷错误码；须避免使用 PowerShell 7 专有语法，并在 `Assert-PrivateAcl` 失败时明确退出 `50` 以便识别不支持私有 ACL 的卷。
- **风险 2**：现有 Windows CI 用例 `apps/im-server/tests/docker-migration-export.test.ts` 原本在 `outputDir` 内查找 `.staging-*`；须同步改为通过 `onBeforeArchive({ stagingDir })` 校验私有暂存目录不在 `outputDir` 内且具备严格私有 ACL。
- **回退**：改动严格限定在迁移导出模块、可选响应字段与成功页提示条，无破坏性协议或数据库变更，可安全整包回退。

## 一次性部署迁移

无。

## Runbook for Reviewer

- IM Server 导出测试：`pnpm --filter @nano/im-server build && pnpm exec vitest run apps/im-server/tests/docker-migration-export.test.ts`
- Desktop Rust 宿主与契约测试：`cargo test --manifest-path apps/desktop/Cargo.toml solo_docker_export`
- 前端导出弹窗测试：`cd src/IM/frontend && npx vitest run src/features/settings/remote-access/__tests__/solo-docker-export-dialog.test.tsx`
- 契约与仓级门禁：`pnpm run check:client-contracts && pnpm exec tsx scripts/contract-inventory/index.ts --check && python3 scripts/check_source_size.py && python3 scripts/check_platform_parity.py && python3 scripts/docs_check.py`

## Milestones

| ID | 标题 | 依赖 | 并行组 | 范围 | 退出标准 |
|---|---|---|---|---|---|
| `M1` | 本机私有暂存隔离、Windows 三档发布与导出成功页安全提醒 | — | A | `apps/im-server/src/windows-private.ts`、`apps/im-server/src/docker-migration-export.ts`、`apps/im-server/tests/docker-migration-export.test.ts`、`packages/product-contracts/src/desktop-http.ts`、`packages/product-contracts/src/desktop-shell-protocol.json`、`apps/desktop/src/generated_desktop_http.rs`、`apps/desktop/src/host_server/solo_export.rs`、`src/IM/frontend/src/features/settings/remote-access/solo-docker-export-dialog.tsx`、`src/IM/frontend/src/features/settings/remote-access/__tests__/solo-docker-export-dialog.test.tsx`、`docs/specs/im/desktop-client.md` | `[reviewer]` 1) 暂存目录绝不落在 `outputDir` 内，异常与完成后彻底清理；2) Windows `archive` 私有 ACL 原语与三档发布准确区分同卷 NTFS / 跨卷 NTFS / 非 NTFS 降级 / `ENOSPC` / `EEXIST`；3) `security_notice` 经可选契约与 `solo_export.rs` 透传至 `SoloDockerExportDialog` 并清晰渲染；`[worker]` IM Server、Desktop Rust、前端 Vitest 与所有契约/文档/对齐门禁全绿，独立审查 `Approved` |
