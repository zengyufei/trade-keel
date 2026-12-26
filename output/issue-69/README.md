# #69 证据包 — 账户模式只读兼容核对（REQ-T7-06）

本包交付的是**只读兼容性核对与差异清单**：只读取得账户模式与产品模式的**语义值**，与首版受支持组合（现货现金交易 / USDT 永续两条规则）逐字段比对，列出差异。

它**不是**「已支持实盘托管」，也**不是**「真实账户兼容已验证」：live 只读从不授予新增风险（`new_risk_allowed` 恒 `false`）、不开启托管（`managed` 恒 `false`）。真实 OKX 账户配置只读适配器与真实兼容性结论属后项（需 owner 授权读真实凭证）。

口径来源：实现契约 v1 + 修订 **R3**（437 行，sha256 `1e2036d9be49109e3a6ca669f392278397b147ad08f2513adec59531eab04e42`）。

## 本包内容

| 文件 | 内容 |
| --- | --- |
| `README.md` | 本索引与证据等级说明 |
| `verification.md` | 十二条门禁退出码与计数、A-01…A-16 逐条结论、N-01…N-08 负向验证与还原证明 |
| `IMPLEMENTATION-REPORT.md` | 实现说明、契约身份、本轮返工（F1 / O1 / O3 / O4）说明、**偏差与未验证项**、「本版不做」清单 |
| `differences-samples.md` | 八种场景的差异清单样例（兼容 ×2 / 不兼容 / 未知 / 信封不符 / 不支持产品 / 账户级不受支持 / 重放一致性） |
| `audit-summary.md` | 演练审计摘要（action / entity_type / event_id / request_id / reason_code / occurred_at） |
| `table-counts.md` | 六个业务表与 `audit_events` 行数前后对比 |
| `known-issues.md` | 已知问题与「本版不做」清单 |
| `logs/` | 十二条门禁原始输出、演练产物、负向验证日志与还原证明 |
| `logs/negative/` | N-01…N-08 变红日志、还原后 sha256 对照与复跑结果 |

## 演练产物（`logs/`）

- `drill-account-mode-compat.out.txt`：演练 stdout 证据（十步顺序，契约 §7 R3）
- `drill-scenarios.json`：10 个场景的结论（兼容 2 + 不兼容 + 未知 + 信封不符 + 不支持产品 + 账户级不受支持 3 + 重放一致性）
- `drill-differences.json`：各场景差异清单
- `drill-audit-summary.json`：10 条审计事件（`event_id` 唯一）
- `drill-table-counts.json`：六个业务表与 `audit_events` 行数前后对比

## 证据等级

- **直接证据**：门禁退出码与原始输出、测试用例通过 / 失败清单、演练审计行、表行数、sha256 还原对照。
- **推断**：由命令输出推导的覆盖结论（例如「只读端口类型上无写方法」由类型断言 + 运行时成员守卫 + 静态扫描三者共同支撑）。
- **未知（本版未验证）**：真实 OKX 侧账户模式 / 持仓模式 / 保证金模式的 wire 形态与真实账户兼容性结论、真实凭证读取、任何交易所写接口、托管任务、生产 GUI / 打包验证。详见 `IMPLEMENTATION-REPORT.md`。

## 硬边界

- 不联网（所有命令在 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下执行）。
- 不读真实凭证；只使用合成语义值，证据与审计摘要对账户号明文与凭证形态字面量零出现。
- 无下单 / 撤单 / 改单 / 保护单写 / 账户配置写 / 设置杠杆 / 提币 / 划转调用；`scan:compat` 对新源与产物零命中。
- 不新增 IPC 通道、不做 renderer / preload / UI、不改既有审计 action、不新增 `TradeErrorCode`。
- 只增 `audit_events`；六个业务表行数 0→0。

