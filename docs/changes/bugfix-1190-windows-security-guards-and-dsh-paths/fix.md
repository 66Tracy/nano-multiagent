# bugfix-1190: 修复 HALO ESM 加载、凭据/解释器/审批/技能与评估沙箱 Windows 安全边界及 DSH 文件锁问题

## Relations

- Related: `feat-932-cli-main-agent-runtimes`, `bugfix-1104-windows-dreaming`

## 原始报告

> 汇总自全仓 Windows 扫描（P0-2、P1-9(dsh)、P1-15、P1-16、P1-17、P1-18、P1-19、P1-20、P2-14、P2-15、P2-16、P3-3(mcp-apps)、P3-4）：
> - P0-2：`evaluation/halo.ts:276` 传入原始 Windows 文件路径给 Cordis ESM 插件加载器，触发 `ERR_UNSUPPORTED_ESM_URL_SCHEME`。
> - P1-15：`credentials/guard.ts:64` 对驱动器相对路径（`/foo`）误走 `isAbsolute(expanded) ? normalize(expanded) : resolve(baseDir, expanded)`，在多盘符 Windows 下按 `process.cwd()` 盘符而非 `baseDir` 盘符解析导致守卫失效。
> - P1-16：`credentials/target-binding.ts` 解释器黑名单遗漏 `.exe` 变体（`bash.exe`/`sh.exe`/`py.exe`/`wscript.exe`/`cscript.exe`/`mshta.exe` 等）、遗漏粘连 `/C...`/`/K...`，且内置 Ctrip 迁移仅匹配 `node` 而非 `node.exe` 且区分大小写。
> - P1-17：`policy/file-approval.ts` `ordinary()` 在 CC 规则下未在 Windows 忽略大小写（`.GIT/config`、`Agents.md` 可绕过保护）。
> - P1-18 / P1-19：`knowledge/files.ts` `skill_manage` 仅按 `/` 检查 `..` 且未拒绝 `\`、以 `safePath(root, path)` 替代 `safePath(directory, path)` 可跨出目标技能目录，跨盘归档 `rename` 遇 `EXDEV` 失败，旧记忆按 `\n§\n` 拆分损坏 CRLF；`knowledge/runtime.ts` `used()` 未校验 `!isAbsolute(path)` 致跨盘 `relative()` 误命中技能根。
> - P1-20 / P2-16 / P3-4：`dreaming-agent.ts`、`document-memory.ts`、`dolphinbench-runtime.ts`、`evaluation/runtime.ts`、`halo-runtime.ts`、`dreaming.ts` 的 `glob`/清单遍历仅按 `/` 拆分 `..` 且受保护文件（`_index.md`/`ROLE.md`/`proactivity-signals.md`）大小写敏感；`review-files.ts` 路径键在 Windows 区分大小写；`halo-runtime.ts` `gitMemoryLog` 缺 `windowsHide: true` 且仅按 `\n` 拆行。
> - P1-9(dsh) / P2-14 / P2-15 / P3-3：`configuration-inspector.ts` 与 `index.ts` `rm` 缺 Windows 重试；`history.ts`/`workflow/catalog.ts`/`files.ts`/`dolphinbench.ts` `rename` 缺瞬时锁重试；`evaluation.ts`/`dolphinbench.ts`/`halo.ts` 未在 Windows 用 `terminateRuntimeTree` 清理子进程树；`evaluation/mcp-apps.ts` 浅拷贝环境变量产生大小写重复键。

## 现象 / 复现

1. **HALO 评估在 Windows 必崩**：Cordis 动态 `import('C:\\...\\halo-runtime.js')` 立即抛出 `ERR_UNSUPPORTED_ESM_URL_SCHEME`。
2. **Windows 安全边界绕过**：多盘符下 `/secret` 绕过 `canonicalizeGuardPath`；绑定 `bash.exe` / `py.exe` / `cscript.exe` 或 `cmd.exe /Cwhoami` 绕过解释器约束；`.GIT/config` 或 `agents.md` 绕过 CC 文件审批；`references/..\\..\\other-skill\\SKILL.md` 绕过 `skill_manage` 路径约束；`glob` 传入 `..\\..\\secret` 绕过 Dreaming 与评估沙箱；跨盘 `relative('C:\\a', 'D:\\b')` 被误判属于该技能根。
3. **DSH 运行时 Windows 锁与进程残留**：反病毒扫描或子进程延迟退出触发 `rm`/`rename` `EBUSY`/`EPERM` 失败；跨盘技能归档报 `EXDEV`；评估中止仅杀父进程导致子进程树泄漏。

## 根因

多处路径解析、边界守卫、文件替换与进程终止仍采用 POSIX 隐含假设（`/` 分隔符、大小写敏感、单盘符 `isAbsolute`、无重试 `rename`/`rm`、POSIX 进程组 `kill(-pid)`）。

## 本次审查安排

| 审查编组 | 必须回答的问题 | 能力 | 验证方法与已有证据 |
|---|---|---|---|
| 代码与回归审查 | HALO 包名导出加载、凭据守卫/解释器/CC审批/技能/记忆与评估沙箱的 Windows 边界加固及 `rename`/`rm`/进程树修复是否直指根因且无回归 | `change-code-review` | 冻结提交 diff + `cli-runtime` & `dsh-integration` 新增与既有单测 |

**关键旅程录屏**: 不录（纯 DSH 安全边界、知识存储与评估运行时修复，无 UI 改动）。

## 修复

<!-- 实施完成后回填 -->

## 验证

<!-- 实施完成后回填 -->
