# bugfix-1254-team-connection 审查

## 范围与版本

incident 两项、design M1。code_b 独立审查 e5c7f5e80..9b9cac19b，并补审随后提交为 4bba656da 的 Rust 修订。有效版本至 4bba656da，后续只改审查记录。总体结论为 **Blocked (Inconclusive)**。

## 审查结果

| 问题 | 能力与执行者 | 判断 | 证据或限制 |
|---|---|---|---|
| 连接来源、准入、跟随窗口、认证与节点证据 | change-code-review，code_b 独立 | 代码通过 | M1-fix/progress.md 中的实时流、切换、协议与 Rust 测试。Windows 构建通过。 |
| 窄栏与断线恢复 | frontend-experience-review、product-journey-review，主线操作，code_b 独立核图 | 通过 | Windows WebView2 1618×1097，隔离桌面连接测试 IM。临时截图 nano1254-test.png、nano1254-offline.png、nano1254-recovered.png，依次绿、灰、绿。UI Automation 可访问名称同步，切换器保留选中项和完整名称。 |
| 节点独立停机 | 主线实测 | 该组合通过 | 单独停止测试网关，STOPPED，原 PID 退出，IM 健康检查 200，当前团队仍显示已连接。nano1254-nonode.png。该节点由测试脚本独立管理。 |
| 跨团队与本机受管节点 | product-journey-review，主线实测 | 未确定 | 尝试切换本机团队，补齐 GatewayHost.exe 后，Windows 开发版后台启动报 Invalid active Windows release identity。使用隔离配置前台启动曾观测节点 ready 与 connected 均为真，宿主重试仍无法完成切换。缺受管节点文字、跨团队切换、英文与 macOS 实机证据。 |

## Findings 与关闭

R1-C1（确认，阻塞）桥接的 ready 仅表示未停止，不能证明执行运行时已就绪。workspaces.rs 已按相同 PID 的生命周期快照核对，补测 PID 不符和两种未就绪状态，独立静态复核与修订后 Rust 测试通过，关闭。

## 流程收口

本轮使用截图和可访问名称序列，未交付完整录屏。测试桌面、前台节点、隔离 IM 已退出，端口释放，临时数据清理完成。生成器要求 macOS 15→16、Windows 16→17，旧宿主跨版本需安装包更新。保留 active 单元，待在具有有效 Windows 发布身份的隔离宿主补验后复审，再归并 current spec。
