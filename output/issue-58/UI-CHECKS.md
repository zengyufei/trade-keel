# #58 界面检查

**N/A：本票无界面变更。**

理由（契约 G-07 / §7.3）：

- 本票只做后端领域切片：`auto_open_owner` 表、`AutoOpenOwnerStore`、`StrategyBEntry` 与 A 侧 owner 闸。`owner` 状态与 `display_only` 原因只是领域结果字段，供后续 T8 托管 UI 消费。
- 未改 `apps/desktop/src/main/ipc-manifest.ts`、preload、renderer 或任何组件/样式文件；未新增 IPC 通道（保持 10 条），未新增界面规范或文案。
- `StrategyBReplayOutput.rejection_reason` 与 `decision_reasons` 字段沿用 #57 只读信号证据面板，未扩字段。
- 若后续要求界面显示「当前自动开仓所有者 / 本策略仅观察」，按契约需回 PMBot 转 DesignBot 另立界面事项，本票不扩围。
