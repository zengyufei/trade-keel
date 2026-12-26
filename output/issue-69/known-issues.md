# #69 已知问题与「本版不做」— 账户模式只读兼容核对

## 一、已知问题 / 待确认

1. **契约 §7.2 与 §5.1 的冲突（需 ArchBot 裁定）**：§7.2 描述的兼容 fixture
   （`spot` 账户 + `spot` 产品 + `swap` 产品，要求每个产品兼容）与 §5.1 的规则表
   （`swap` 要求账户模式 `contract`）不可同时成立。本版的处理见
   `IMPLEMENTATION-REPORT.md` §4.1：兼容 fixture 拆成两个场景分别覆盖两条受支持组合，
   规则表与判定规则逐字未改。
2. **wire→语义映射缺失**：真实 OKX 的 `acctLv` / `posMode` / `tdMode` 实际取值未验证。
   本票只用语义枚举；映射缺失按 `unknown` 处理（fail closed）。映射表属后项
   （需 owner 授权读真实凭证）。
3. **真实账户结论未知**：本票只证明核对流程与 fail-closed 语义，不证明任何真实账户兼容。
4. **账户级判定的作用范围**采用「任一产品账户模式不符 ⇒ 全部产品不兼容」
   （契约 §3.2 / A-05 口径），混合账户上比「仅该产品不兼容」更保守，见
   `IMPLEMENTATION-REPORT.md` §4.2。

## 二、本版不做（契约 §14）

- 真实 OKX 账户 / 持仓 / 保证金配置只读适配器、真实凭证读取、真实账户兼容性结论。
- 任何下单 / 撤单 / 改单 / 保护单写接口；任何账户配置写接口；修改 OKX 账户设置；
  创建实盘托管任务；提币 / 自动划转。
- 模式切换、模式建议 UI、自动改配置、告警通知。
- 渲染进程 UI、桌面提示、新增 IPC 通道。
- 新增 `audit_events.action`、新增 `TradeErrorCode`、改 `docs/**`、`GLOSSARY.md`、
  `AGENTS.md`、根《交易系统技术实现方案.md》。
- 需求 / 术语落文（契约 §15 Q2 由 ArchBot 在 doc-only 分支落文）。

## 三、本票为后续留的口径

- per-product 闸门口径：`report.products[].compatible` + `reason_code`
  （`account_mode_incompatible` / `unknown_state_reconcile_required`），供 T8 消费。
- 差异清单口径：`scope_dim` / `inst_id` / `field` / `actual` / `expected` / `kind`，
  可直接呈现给用户（UI 归 T8，本票不做界面）。
