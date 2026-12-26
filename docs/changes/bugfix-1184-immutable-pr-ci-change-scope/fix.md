# bugfix-1184: 固定 PR CI 不可变变更范围并统一共享变更清单

## Relations

- Related: `perf-879-ci-path-filtering`, `refactor-800-multi-platform-parity`, `perf-1089-cloud-desktop-ci`

## 原始报告

> P1：CI 的测试范围会随着 develop 分支移动而失真。
> 昨天 #947 实际修改了45个文件，涉及 IM 后端、Web 和 iOS。但它的最后一次 PR CI 在合并后执行时，竟然判定为0个文件发生变化，跳过了本应运行的多端测试，最终显示绿色；#953 则出现反向错误，明明修改了对应客户端，却被门禁判定缺少三端同步。 [#947 实际日志](https://github.com/Mrchen116/nano-multiagent/actions/runs/51717241438/job/159875470431) · [#953 实际日志](https://github.com/Mrchen116/nano-multiagent/actions/runs/51719712464/job/159883184688)
> 根因是 [CI 工作流](https://github.com/Mrchen116/nano-multiagent/blob/d09e4bf7be5fba7a17ae47d259c952611cfb1d21/.github/workflows/ci.yml#L45-L70) 用实时的 develop 分支计算变更，而非 PR 事件发生时的固定提交。我用两次实际 Git 提交对照验证，变更范围确实会从45变成0。这个逻辑至今未修。
> 建议让 Agent 统一所有门禁的不可变变更范围：固定 PR 的 base/head SHA，另记录实际被测提交，并共享同一份变更清单。用 Git 历史回归测试保证同一个 PR 在目标分支推进、合并后重跑时，原本必须运行的测试仍然会运行。无需把所有 PR 都改成全量 CI。此次 develop 后续集成测试已通过，不代表产品已经坏了，问题在于 PR 验证机制不可靠。
>
> agent说发现这个bug，你看是个bug吗？是的话立个unit修

## 现象 / 复现

在 PR 触发的 `CI`（`.github/workflows/ci.yml`）中，当目标分支（如 `develop`）在 PR 合并前后推进时，多个依赖 Git diff 的门禁出现双向失真：

1. **假绿漏测（PR #947，run `51717241438`）**：
   - PR #947（`baseRefOid=9467ea0a770fd281fceaf745195203506522f54b`，`headRefOid=a108f2ba6da1272afbd4cfccebe9350f73c19507`）实际改动 **45 个文件**（`git diff --name-only 9467ea0a...a108f2ba | wc -l == 45`），覆盖 `apps/im-server`、`src/IM/frontend`、`src/IM/ios` 等多端源码。
   - Run `51717241438` 创建于 `2026-12-25T03:29:11Z`，PR 于 `03:29:30Z` 合并至 `develop`（合并提交 `cc70a2f3e03eb880eac5c51160d1cd992cfb2963`）；`changes` 与 `tooling` 作业在 `03:30:03Z`–`03:30:06Z` 启动并 `fetch-depth: 0` 拉取了已推进到合并后的实时 `origin/develop`。
   - `ci_change_scope.py` 输出 `{"repo_contracts": false, ..., "reasons": ["empty diff -> skip heavy jobs"]}`，跳过全部后端/前端/Desktop/iOS 重型作业；`check_platform_parity.py` 输出 `0 changed file(s) verified against origin/develop`；`check_desktop_acceptance.py` 输出 `涉及操作 无`；整条 PR CI 显示绿色。
2. **反向误报（PR #953，run `51719712464`）**：
   - PR #953（`baseRefOid=ff85df95f8162f622c1f2425f00e46b37fc46aef`，`headRefOid=89c09326279132cef4e26f76c0076a0aae15569b`）实际改动 **48 个文件**，包含 Web 与 Desktop 源码。
   - Run `51719712464` 检出的合成合并提交 `HEAD` 为 `073cd697d`（`Merge 89c09326... into 3aebd1c0...`，其中 `3aebd1c0` 比事件 `base.sha=ff85df95` 多出两条无关 `develop` 提交 `49ce59c86`、`3aebd1c02`），作业在合并（`03:49:03Z`，合并提交 `a8eaa7d1`）1 秒后启动并拉取实时 `origin/develop`。
   - 由于 `origin/develop` 已同时包含 `3aebd1c0` 与 `89c09326`，`git diff origin/develop...HEAD` 的三点合并基落到 PR head `89c09326`，diff 结果反转为 `89c09326..073cd697d`——仅包含那 2 条无关 `develop` 提交的 6 个 CI 文件，**完全遗漏 PR #953 自身的 48 个文件**。
   - 结果 `ci_change_scope.py` 因误看到 `.github/workflows/ci.yml` 触发全量 CI；`check_platform_parity.py` 则因为看不见任何 Web/Desktop 改动而误报 3 条 `[NATIVE_SYNC_MISSING]` 失败；`ci_mac.py` 使用两点 `git diff PR_BASE GITHUB_SHA`（`ff85df95..073cd697d`）同样混入了那 2 条无关 `develop` 提交的 CI 文件，导致 `mini_safe=false`。

## 根因

1. **多处 PR 门禁使用可变远端分支名 `origin/<github.base_ref>` 与 `HEAD` 计算差异，而非事件固定的不可变提交 SHA**：
   - `.github/workflows/ci.yml` 向 `scripts/check_change_unit_archived.py`、`scripts/ci_change_scope.py`、`scripts/check_platform_parity.py`、`scripts/check_desktop_acceptance.py` 传入可变分支名 `GITHUB_BASE_REF`（默认解析为实时 `origin/develop`），并向 `tooling` pytest 传入 `NANO_TEST_BASE_REF=origin/${{ github.base_ref }}`（由 `tests/contract/test_test_naming_and_size_contract.py` 执行 `origin/<base>...HEAD`）。
   - `scripts/ci_mac.py` 虽使用 `PR_BASE`（`github.event.pull_request.base.sha`），却执行两点 diff `PR_BASE GITHUB_SHA`；当 GitHub 合成的 `refs/pull/<N>/merge`（`GITHUB_SHA`）的第一父 `HEAD^1` 领先于事件 `base.sha` 时（如 #953），两点 diff 会混入 `PR_BASE..HEAD^1` 的无关主干提交。
2. **各门禁各自重复调用 `git diff` / `git log`，缺少单一权威的不可变 PR 变更清单**：
   - 同一作业和并行作业中的归档门禁、CI 选路、Mac 选路、五端对齐、桌面原生验收、新增测试 400 行门禁各自独立拼装 Git diff 参数，既无法保证变更集合一致，也没有统一记录事件 `base_sha`、`head_sha`、`merge_base` 与实际被测提交 `tested_sha`（`GITHUB_SHA` / `HEAD`）。
3. **原始设计意图与必须保住的不变量**：
   - `perf-879-ci-path-filtering`：PR 保持按变更影响面精准触发 CI（不退化为全量 CI），`jobs.changes` 保持纯 Python 标准库（无 `pip install`），`jobs.tooling` 保持与 `jobs.changes` 并行（无 `needs`），未知路径或 Git diff 失败一律 fail-safe 全量，重命名/复制同时覆盖源路径和目标路径，非 PR（`push` / `merge_group` / `workflow_dispatch`）既有策略不变。
   - `refactor-800-multi-platform-parity` 与 `feat-877-workflow-enforcement`：五端双向门禁、关键场景检查、桌面原生验收、非 unit PR 极窄豁免（含 commit messages 读取）与新测试 400 行上限均须基于 PR 完整真实变更集判定，不得因目标分支移动或合并后重跑而静默漏检或误报，且保留本地 CLI 手动运行（`--base-ref`）的向后兼容性。
   - `perf-1089-cloud-desktop-ci`：`ci_mac.py` 必须继续保护重命名两侧路径并扫描变更源码中的原生平台分支（覆盖合并基、PR head 与实际被测提交），同时不被无关 `develop` 提交污染。

## 本次审查安排

| 审查编组 | 必须回答的问题 | 能力 | 验证方法与已有证据 |
|---|---|---|---|
| 代码审查 | (1) 共享不可变 PR 变更清单 `scripts/ci_pr_diff.py` 是否纯 Python 标准库、以固定 `base_sha...head_sha` 计算变更并记录 `tested_sha`，在无效/缺失 SHA 时 fail-safe/fail-closed 而不静默归零；(2) `ci.yml` 中 `changes` 与 `tooling` 下的 6 处门禁（归档、选路、Mac 选路、五端对齐、桌面原生验收、新增测试 400 行）是否全部消费同一份不可变变更清单且不破坏 `tooling` 并行与本地 `--base-ref` 兼容；(3) 真实 Git 历史回归测试是否稳定覆盖目标分支推进、合并后重跑、合成合并提交第一父领先（#953 型）与重命名/提交说明场景 | `change-code-review` | 独立代码审查 + 新增 Git 历史回归测试 + 既有 CI 契约测试集（`test_ci_change_scope_contract.py`、`test_change_skill_archive_contract.py`、`test_ci_mac.py`、`test_desktop_acceptance.py`、`test_client_contract_parity.py`、`test_test_naming_and_size_contract.py`、`test_source_file_size_contract.py`）+ `ruff` / `docs-check` / 归档门禁 |

**关键旅程录屏**: 不录 — 本修复仅调整 CI 变更范围解析、GitHub Actions 门禁接线与 Python 契约测试，无产品前端/桌面/iOS 界面或交互变更。

## 修复

<!-- 待实施完成后回填。 -->

## 验证

<!-- 待实施与验证完成后回填。 -->
