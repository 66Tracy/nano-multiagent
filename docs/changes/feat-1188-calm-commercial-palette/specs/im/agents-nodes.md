# Delta Spec: IM - Agents & Nodes (`docs/specs/im/agents-nodes.md`)

## MODIFIED Requirements

### Requirement: 设置 detail 页工具勾选态按存储真值渲染

Agent 创建与设置 detail 页的工具区域默认处于折叠状态并显示当前启用工具计数摘要；展开后完整展示当前已启用运行时的全量工具（包含静态可选工具、`cordis_inspect_list` 与 `cordis_inspect_query`、当前模式基础固定工具，以及当前已启用工作区插件提供的工具）。静态可选工具按存储的 `tool_allowlist`（含升级前存量配置对 `plugin_management` 的平滑承接）渲染勾选态：合法空名单不按默认值回填，运行模式固定项与已启用插件工具按当前有效运行态渲染，不再按 capabilities `default_on` 显示为默认全开；用户勾选或取消静态可选工具只读写纯净的静态 `tool_allowlist`（不混入模式固定工具名或工作区插件工具名）。空名单在 single_thread 且无开启 Feature 依赖业务工具时合法；有固定项或开启 Feature 时不能借空集绕过依赖保护。全量工具列表中，全部三类不可直接单切解除的受控工具（基础固定工具「基础」、已启用 Feature 依赖工具「特性依赖」、工作区插件工具「插件」——含开启锁定与 `plugin_manager` 关闭时的关闭锁定态）均以浅紫柔和底色的锁定视觉样式与锁标呈现（不使用深紫或高饱和紫实心填充），与普通可自由开关工具清晰区分。

#### Scenario: 默认折叠摘要与展开查看全量现役工具及三类受控锁定视觉态
- **WHEN** 用户在 Web 或原生 iOS 打开 Agent 创建或配置页
- **THEN** 工具区域默认折叠并展示当前有效启用工具计数摘要
- **WHEN** 用户展开工具区域
- **THEN** 完整展示当前已启用运行时的全部工具，包括静态可选工具、`cordis_inspect_list`、`cordis_inspect_query`、运行模式基础固定工具与当前已启用插件（含系统内置可选插件及工作区自装插件）注册的工具；已关闭插件的工具不出现在列表与计数中
- **AND** Web 与 Desktop 全量工具列表中，基础固定工具（「基础」）、已启用 Feature 依赖工具（「特性依赖」）与已启用工作区插件工具（「插件」）呈现浅紫柔和锁定开启态与锁标，`plugin_manager` 关闭时的工作区插件工具（「插件」）呈现柔和灰锁定关闭态与锁标；所有锁定项保持可点击反馈（不使用禁用禁行光标），搜索框同时支持按工具名、来源标签与插件名过滤

其余 Scenario 不变。
