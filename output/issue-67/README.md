# #67 证据包 — 密钥轮换演练与人工急停 / 解除就绪件（REQ-T7-04）

本包交付的是**只读模式下的安全演练与闸门就绪件**：占位凭证轮换演练、人工急停 / 解除的闸门切换与审计、恢复对账、交易所侧保护单只读呈现。它不是托管、不是自动交易，也不是生产级急停入口；生产入口与恢复策略归 #74 / #224。

## 本包内容

| 文件 | 内容 |
| --- | --- |
| `README.md` | 本索引与证据等级说明 |
| `verification.md` | 十条门禁退出码与计数、A-01…A-16 逐条结论、N-01…N-08 负向验证 |
| `IMPLEMENTATION-REPORT.md` | 实现说明、契约身份（R2）、偏差与未验证项、「本版不做」 |
| `audit-summary.md` | 演练审计摘要（action / entity_type / event_id / request_id / occurred_at） |
| `logs/` | 十条门禁原始输出、演练产物、负向验证与还原证明 |
| `logs/negative/` | N-01…N-08 变红日志与还原后 sha256 对照 |

## 演练产物（`logs/`）

- `drill-live-safety.out.txt`：演练 stdout 证据（八步顺序，契约 §7）
- `drill-audit-events.json`：8 条审计事件（event_id 唯一）
- `drill-table-counts.json`：六个业务表与 `audit_events` 行数前后对比
- `drill-credential-scan.json`：9 个占位凭证值的零出现计数与阳性对照

## 证据等级

- **直接证据**：门禁退出码与原始输出、测试用例通过 / 失败清单、演练审计行、表行数、sha256 还原对照。
- **推断**：由命令输出推导的覆盖结论（例如「只读端口类型上无写方法」由类型断言 + 成员断言共同支撑）。
- **未知（本版未验证）**：真实 OKX 侧旧密钥失效、真实凭证读取、真实轮换、任何交易所写接口、托管任务、生产 GUI / 打包验证。详见 `IMPLEMENTATION-REPORT.md`。

## 硬边界

- 不联网（所有命令在 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下执行）。
- 不读真实凭证；占位 profile 仅用于演练，9 个占位值在 stdout / 日志 / 证据 / 审计 payload 中零出现。
- 无下单 / 撤单 / 改单 / 保护单写 / 提币 / 划转 / 设置杠杆等写调用；`scan:safety` 对新源与产物零命中。
- 不新增 IPC 通道、不做 renderer / preload / UI、不改 `HALT_FLAGS`、不新增领域码。
