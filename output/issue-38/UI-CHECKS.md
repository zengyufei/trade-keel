# UI 检查（#38）

**N/A：本票无界面变更，#188 负责。**

依据（契约 G-05、G-07 与 §3.2）：

- 本票只保证 `trade:snapshot.time_gate` 按 G-05 接口 8 项（A11 计数表述差异见 KNOWN-ISSUES）与后端启用/关闭 API 可用。
- 不新增 IPC 通道，不改 `ipc-manifest.ts` 通道集，不派 DesignBot / FrontendBot。
- 渲染进程不展示、不确认、不复算时间窗口；界面展示与关闭确认交互由 #188 按 ADR-0009 决定。
- 因此本票无截图、无交互脚本、无视觉回归基线可交。
