# ADR-0004: Electron + TypeScript/Node 桌面路线验证

- **状态**：Proposed
- **日期**：2026-12-04
- **决策者**：人类管理员 / ArchBot
- **关联 Issue**：#1

## 1. 背景与问题（Context）

这是仓库初始化基线逆向记录中的路线提案。交易桌面端计划首发 macOS，并考虑以 Electron、TypeScript/Node、SQLite 和精简 Cordis 式宿主形成模块化桌面应用。M0-S2 Electron 最小样机尚未运行，因此本记录不表示该路线已验证或已冻结为最终实现。

## 2. 关键权衡因素（Decision Drivers）

- Node 宿主、WebSocket、SQLite 与桌面 UI 可以共享 TypeScript 生态。
- 需要实测安装包、启动时间、空闲与峰值内存、睡眠恢复和代理能力。
- 交易桌面端必须保持受限 IPC、本机凭证隔离和独立生命周期。

## 3. 备选方案（Considered Options）

1. **Electron + TypeScript/Node 最小样机**：先验证目标能力，再决定是否继续。
2. **Tauri + Node sidecar**：仅在样机资源或能力验收不满足目标时重新评估。

## 4. 最终决策（Decision Outcome）

暂以 **Electron + TypeScript/Node 作为 M0-S2 验证路线**，不把它写成已验证的生产架构，也不在样机完成前扩大桌面实现范围。

## 5. 影响与代价（Consequences）

- **正向收益**：可以用最小可丢弃样机验证窗口、宿主、SQLite、WebSocket、代理和睡眠恢复的组合行为。
- **已知代价 / 约束**：样机未通过前，不能宣称 Electron 路线成功，也不能以该路线为依据创建生产依赖或实盘权限。

## 6. 重新评估触发条件（Revisit Trigger）

M0-S2 完成后，以实际包体、内存、启动、代理和恢复结果决定接受、修订或替换本提案；任何结论必须另行记录。
