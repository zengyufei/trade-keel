# #69 已知问题与「本版不做」— 账户模式只读兼容核对

## 一、已知问题 / 待确认

1. **契约 §7 与 §5.1 的冲突：已裁定 —— 以 §5.1 为准**。
   裁定口径（R2 / R3）：首版受支持组合按**两个独立兼容场景**表达，不得混放——
   ①现货账户（`account_level='spot'`）+ 现货产品；②合约账户（`account_level='contract'`）+ 永续产品；
   `multi_currency_margin` / `portfolio_margin` / `other` 一律判**账户级不兼容**
   （全部产品拒，并列出**恰好一条**账户级差异说明原因，`kind='unexpected'`）。
   兼容 fixture 即按此拆为两个场景（`live-account-mode-compatible.json` 的 `cases` 数组），
   规则表与判定规则逐字未改。**本版不存在待裁定的口径冲突。**
2. **wire→语义映射缺失**：真实 OKX 的 `acctLv` / `posMode` / `tdMode` 实际取值未验证。
   本票只用语义枚举；映射缺失按 `unknown` 处理（fail closed）。映射表属后项
   （需 owner 授权读真实凭证）。
3. **真实账户结论未知**：本票只证明核对流程与 fail-closed 语义，不证明任何真实账户兼容。
4. **账户级判定的作用范围**采用「账户级独立判定失败 ⇒ 全部产品不兼容」
   （契约 §3.1 R3 / §3.2 / A-05、A-15 口径），比「仅该产品不兼容」更保守；
   账户级**兼容**时，产品级不符只影响该产品（见 `A-05 产品级不兼容只影响该产品`）。
   说明见 `IMPLEMENTATION-REPORT.md` §4.2。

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
