# bugfix-1253-worker-policy 审查

## 范围与版本

incident 四项需求及 design 的 M1。独立审查 code_a 在 e5c7f5e80..65c08011a 执行，补审至 20805ced2。后续只更新验收文档。结论为 **Blocked (Inconclusive)**。

## 审查结果

| 问题 | 能力与执行者 | 判断 | 决定性证据或限制 |
|---|---|---|---|
| 新派工、热更新、续派 | change-code-review，code_a 独立 | 代码通过 | 受控驱动复测及补审 4 文件 12 项。主线限定 12 文件见 M1-fix/progress.md。 |
| 设置首改 | frontend-experience-review、product-journey-review，code_a 独立与主线自检 | 部分通过 | Windows Chromium 1280×800，真实隔离 IM，Codex CLI 继承两项，首改后仍为首选，最后一项不可取消，恢复继承后摘要与列表一致。独立截图见临时目录 nano1253-review-a-inherit.png 和 nano1253-review-a-custom.png。 |
| 真实模型与审批 | agent-context-review、product-journey-review，code_a 独立 | 未确定 | 受控驱动、PA 单测与管理技能静态检查不能替代模型请求、拒绝后下一轮、技能加载及异名审批界面。模板 DSH 回环 4000 无服务。 |
| 保存与原生端 | 主线自检 | 未确定 | 另在 3 个 daily 种子助手验证 DSH 主引擎下改 Codex 模型后仍首选内置。保存按钮不可用，未更改失效工具权限。未实测重开、空候选恢复。Windows 缺 Xcode。 |

## Findings 与关闭

- CLI 续派错误保留首次解析出的模型（确认，阻塞）。20805ced2 独立复测，A/low 改 B/high 后旧进程关闭，同一会话使用新参数。
- 空目录回落旧授权（受控输入可复现，未证实常规节点会发空目录）。20805ced2 已区分缺省与空，空目录阻止新派工，撤销资格后既有 Worker 仍可续发。
- 旧规范化函数会放宽范围，global-agent 首选描述冲突。20805ced2 删除旧逻辑并补齐 delta，独立补审通过。

## 流程收口

独立复核涵盖同一 Web 前端版本与最后一次运行时代码修订，真实浏览器未覆盖最新运行时代码的模型执行。截图仅用于本轮审查，未录制完整旅程。保留 active 单元，需补齐上述场景再做最终复审和 current spec 归并。

测试节点、IM、浏览器已停止，59220 端口已释放，测试身份、数据库、配置及临时网关工作区已清理。Git 差异检查通过。仓库文档检查报 27 处链接等问题，未命中本单路径。
