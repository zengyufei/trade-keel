# #69 实现报告 — 账户模式只读兼容核对（REQ-T7-06）

## 1. 契约身份

- 契约：实现契约 v1 + 修订 R3，`/tmp/archbot-69-implementation-contract.md`，**437 行**，
  sha256 `1e2036d9be49109e3a6ca669f392278397b147ad08f2513adec59531eab04e42`（开工前自检一致）。
  上一轮实现所依据的 R2 版本为 419 行 / `70c1fee2…`。
- 基线：`b6fd24272599377351a19ae5a9de9b57b174b467`（= origin/main，已核验）。
- 分支：`zengyufei/trade-keel-69-account-mode-compat`；未 push、未建 PR、未合并、未关 issue。
- 契约条款未改写；条款之间的冲突已由 ArchBot 裁定（见 §4.1）。
- **本轮返工（ReviewBot 复核 F1 / O1 / O3 / O4）在冻结 head `e4f90c1` 之上追加提交**，
  未 rebase、未 squash、未 amend 既有提交。

## 2. 本轮返工改了什么（契约 R3）

| 项 | 改动 | 验证 |
| --- | --- | --- |
| **F1 账户级独立判定** | 领域层新增 `LIVE_SUPPORTED_ACCOUNT_LEVELS = ['spot','contract']`；账户级判定从产品循环内提到循环**之前**独立成立：账户模式不受支持时产出**恰好一条**账户级差异（`scope_dim='account'`、`inst_id=null`、`field='account_level'`、`expected=['spot','contract']`、`kind='unexpected'`），全部产品 `compatible=false` + `reason_code='account_mode_incompatible'`，报告 `compatible=false`、`unknown_state=false`；该结论**与产品集合是否为空无关**。账户级独立判定已判不兼容时不再逐产品重复 `field='account_level'` 的差异。账户级兼容且产品集合为空 ⇒ `compatible=true`、`differences` 空。 | A-15（3 组用例）+ N-07 |
| **O1 重放以落库事件为准** | 审计 payload 形状固定为 `{status, account_level, unknown_state, products, differences}`（仍不含 `account_id`）；幂等命中时不新增审计行、返回首次 `event_id`，返回结论由**落库事件 payload 重建**（`compatible` 取落库 `action`，`account_level`/`unknown_state`/`products`/`differences` 取 payload，产品 `reason_code` 取落库 `reason_code`），不得返回与审计相反的结论；payload 缺字段按「未知」处理 | A-16 + N-08 |
| **O3 用例名与断言对齐** | 把名不副实的「A-05 产品级不兼容只影响该产品」改名（其断言实为账户级扩散），并**补一条产品级隔离用例**：同账户（`contract`）两个永续产品，坏的（`long_short`/`cross`）拒、好的（`net`/`isolated`）仍兼容，差异清单只列坏产品字段、账户级无差异 | `A-05 产品级不兼容只影响该产品（同账户两个永续产品：坏的拒、好的仍兼容）` |
| **O4 证据引用** | `verification.md` 契约引用更新为 R3（437 行 / `1e2036d9…`），A 表补 A-15/A-16、N 表补 N-07/N-08；`known-issues.md` 的冲突条改为「已裁定：以 §5.1 为准，§7 拆为两个独立兼容场景」；本报告同步 | — |
| **演练新增两场景** | 场景 7：账户级不受支持（`multi_currency_margin` / `portfolio_margin` / `other`）+ **空产品集** ⇒ `compatible=false`、`unknown_state=false`、差异恰好一条、审计 `risk.reject`+`account_mode_incompatible`（不得 `config.change`）；场景 8：同一 `request_id` 首次兼容（落 `config.change`）、重放时端口改读为不兼容 ⇒ 审计行数不变、返回 `event_id` 仍为首次事件、返回结论与落库事件一致。原第 7、8 步顺延为第 9、10 步 | 演练退出 0（10 场景 / 10 审计事件） |

**O2（`request_id` 含凭证键名）**：按 R3 口径澄清处理——契约明确「裸凭证键名单词本身不构成泄露」，
**不额外强制** `request_id` 不得含键名。本轮**未改动**该处代码。

## 3. 交付内容

| 文件 | 作用 |
| --- | --- |
| `apps/desktop/src/trade/account-mode-compat.ts` | 领域层：语义枚举、`LIVE_COMPATIBILITY_RULES`（两条）、`LIVE_SUPPORTED_ACCOUNT_LEVELS`、端口类型与「无写方法」类型断言、两层判定、差异清单、报告类型 |
| `apps/desktop/src/main/account-mode-compat-service.ts` | 主进程：端口装配（合成只读端口）、信封校验编排、审计编排、幂等重放按落库事件重建结论 |
| `apps/desktop/scripts/scan-account-mode-compat-boundary.mjs` | `scan:compat`：写接口标识 / 领域层依赖方向 / 网络能力 / `process.env` / 凭证形态扫描（17 类阳性对照） |
| `apps/desktop/scripts/drill-account-mode-compat.mjs` | `drill:account-mode-compat`：契约 §7 十步演练 + 证据产出 |
| `apps/desktop/test/account-mode-compat.test.mjs` | 领域层验收（A-02…A-06、A-09…A-11、A-15、信封不符） |
| `apps/desktop/test/account-mode-compat-service.test.mjs` | 主进程验收（A-07…A-10、A-12、A-15、A-16、审计失败、上下文校验） |
| `apps/desktop/test/fixtures/live-account-mode-*.json` | 三份合成语义 fixture（不含真实账户信息形态） |
| `apps/desktop/src/trade/index.ts` | **仅追加导出**（未改既有导出） |
| `apps/desktop/package.json` | **仅新增** `scan:compat` 与 `drill:account-mode-compat` 两个脚本（本轮返工**未再改动**） |

## 4. 判定口径（与契约 §5.1 R3 的对应）

1. **信封校验**：`mode` / `account_id` 与 scope 不符 ⇒ `unknown_state=true`、全部产品拒、
   差异 `kind='missing'`（`detectAccountModeEnvelopeMismatch`，领域层与服务层各校验一次）。
2. **账户级取值**：取账户快照中首个 `confirmation==='confirmed'` 的实体；无实体 ⇒ `missing`；
   实体未确认 ⇒ `unconfirmed`；两者都 ⇒ 全部产品 `compatible=false`、
   `reason_code='unknown_state_reconcile_required'`。
3. **账户级独立判定（R3，先于产品级）**：账户模式 ∉ `LIVE_SUPPORTED_ACCOUNT_LEVELS` ⇒
   账户级不兼容，产出恰好一条账户级差异，全部产品拒；**与产品集合是否为空无关**。
4. **产品级**：按 `inst_type` 查规则表；无规则 ⇒ `kind='unsupported_product'`、该产品拒；
   有规则 ⇒ 逐字段比对（规则为 `null` 的维度跳过），任一不符 ⇒ `kind='unexpected'`。
5. **账户级对全部产品生效**：账户级不兼容 ⇒ 该账户下**全部产品** `compatible=false`
   （契约 §3.2 裁定 2 / §8 A-05、A-15 口径）；账户级兼容时，产品级不符只影响该产品。
6. **差异不折叠、不丢弃**：每个不符字段一条；每条含
   `scope_dim` / `inst_id` / `field` / `actual` / `expected` / `kind`。
7. **只读就绪不变式**：任何路径下 `new_risk_allowed===false`、`managed===false`（字面量类型）。
8. **幂等与重放**：同 `request_id` 不重复落库；重放结论以**落库事件**为准。

## 5. 偏差与实现选择

### 5.1 契约 §7 与 §5.1 的冲突：**已裁定（以 §5.1 为准）**

R2 / R3 已把 §7 的兼容场景拆为**两个独立场景**（现货账户 + 现货产品；合约账户 + 永续产品），
并规定 `multi_currency_margin` / `portfolio_margin` / `other` 一律判账户级不兼容。
本实现与该裁定一致：兼容 fixture 即两个场景，规则表与判定规则逐字未改，**不再有口径冲突**。

### 5.2 其它实现选择（非条款改写，供复核知悉）

- **账户级判定的作用范围**：账户级独立判定失败 ⇒ 全部产品不兼容（§3.1 R3 / §3.2 / A-05 / A-15）；
  账户级兼容时，产品级不符只影响该产品（O3 补的隔离用例锁定）。
- **`field` 取值**：契约把 `field` 固定为三个兼容性维度。规则表未覆盖的产品类型
  （`futures` / `option` / `unknown`）无法给出账户模式要求，其差异记在 `account_level` 维度上，
  `actual=null`、`expected` 列出规则表已覆盖的产品类型。
- **实体缺项**：实体字段缺失（如 fixture 少一个 `margin_mode`）按 `kind='missing'` 处理，
  规则为 `null`（不适用）的维度不因缺项产生差异（与 A-03 一致）。
- **服务作用域**：只接受 `live` 命名空间，且要求与仓储绑定作用域一致（`trade_scope_violation`），
  沿用 #67 先例。
- **端口读取失败**：契约 §5.2 写「端口读取抛错 ⇒ `account=null`/`products=null`」，
  本实现按**任一读取失败即整体未知**（两快照均置空）执行，口径更保守。
- **重放重建的缺字段处理**：落库 payload 缺字段（旧事件）时按「未知」处理
  （`unknown_state=true`、`compatible=false`、产品与差异为空），不凭空造结论。

## 6. 未验证项（未知）

- 真实 OKX 侧账户模式 / 持仓模式 / 保证金模式的 wire 形态与取值映射（§15 Q1，需 owner 授权）。
- 真实账户的兼容性结论（本票只证明核对流程与 fail-closed 语义）。
- 真实凭证读取、任何交易所写接口、托管任务、生产 GUI / 打包验证。
- 真实适配器对「空产品集」与「读取失败」的区分（§15 Q1）。

## 7. 本版不做（对照契约 §14）

- 真实 OKX 账户 / 持仓 / 保证金配置只读适配器、真实凭证读取、真实账户兼容性结论。
- 任何下单 / 撤单 / 改单 / 保护单写接口；任何账户配置写接口；修改 OKX 账户设置；
  创建实盘托管任务；提币 / 自动划转。
- 模式切换、模式建议 UI、自动改配置、告警通知。
- 渲染进程 UI、桌面提示、新增 IPC 通道。
- 新增 `audit_events.action`、新增 `TradeErrorCode`、改 `docs/**`、`GLOSSARY.md`、
  `AGENTS.md`、根《交易系统技术实现方案.md》。
- 需求 / 术语落文（§15 Q2 由 ArchBot 在 doc-only 分支落文）。

## 8. 兼容性、迁移与回滚

- 无 DB 迁移（`audit_events` 结构不变；`action` 与 `reason_code` 均为自由文本列）。
- 无新 `TradeErrorCode`、无新审计 action、无新领域码枚举（`account_mode_incompatible`
  仅为审计 `reason_code` 字符串）。
- 无 IPC / UI 变更。
- 不碰 #61 / #65 / #67 契约：不 import 其写面、不改其文件、不复用其演练 / 脚本。
- 回滚：移除新增文件与两个脚本即回基线，无数据迁移回滚。

## 9. 证据包

见 `verification.md`（门禁 + A 表 + N 表）、`differences-samples.md`（八场景差异清单）、
`audit-summary.md`、`table-counts.md`、`known-issues.md` 与 `logs/`（原始输出与负向验证日志）。

