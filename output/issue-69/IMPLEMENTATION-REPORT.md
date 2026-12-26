# #69 实现报告 — 账户模式只读兼容核对（REQ-T7-06）

## 1. 契约身份

- 契约：实现契约 v1，`/tmp/archbot-69-implementation-contract.md`，419 行，
  sha256 `70c1fee2e7ebff2439256357c3a688ea68f84dfbe1afa3d240a72ef857897523`（开工前自检一致）。
- 基线：`b6fd24272599377351a19ae5a9de9b57b174b467`（= origin/main，已核验）。
- 分支：`zengyufei/trade-keel-69-account-mode-compat`；未 push、未建 PR、未合并。
- 契约条款未改写；条款之间的冲突按下节「偏差与待确认」记录。

## 2. 交付内容

| 文件 | 作用 |
| --- | --- |
| `apps/desktop/src/trade/account-mode-compat.ts` | 领域层：语义枚举、`LIVE_COMPATIBILITY_RULES`（两条）、端口类型与「无写方法」类型断言、两层判定、差异清单、报告类型 |
| `apps/desktop/src/main/account-mode-compat-service.ts` | 主进程：端口装配（合成只读端口）、信封校验编排、审计编排 |
| `apps/desktop/scripts/scan-account-mode-compat-boundary.mjs` | `scan:compat`：写接口标识 / 领域层依赖方向 / 网络能力 / `process.env` / 凭证形态扫描（17 类阳性对照） |
| `apps/desktop/scripts/drill-account-mode-compat.mjs` | `drill:account-mode-compat`：契约 §7 八步演练 + 证据产出 |
| `apps/desktop/test/account-mode-compat.test.mjs` | 领域层验收（A-02…A-06、A-09…A-11、信封不符） |
| `apps/desktop/test/account-mode-compat-service.test.mjs` | 主进程验收（A-07…A-10、A-12、审计失败、上下文校验） |
| `apps/desktop/test/fixtures/live-account-mode-*.json` | 三份合成语义 fixture（不含真实账户信息形态） |
| `apps/desktop/src/trade/index.ts` | **仅追加导出**（未改既有导出） |
| `apps/desktop/package.json` | **仅新增** `scan:compat` 与 `drill:account-mode-compat` 两个脚本 |

## 3. 判定口径（与契约 §5.1 的对应）

1. **信封校验**：`mode` / `account_id` 与 scope 不符 ⇒ `unknown_state=true`、全部产品拒、
   差异 `kind='missing'`（`detectAccountModeEnvelopeMismatch`，领域层与服务层各校验一次）。
2. **账户级**：取账户快照中首个 `confirmation==='confirmed'` 的实体；无实体 ⇒ `missing`；
   实体未确认 ⇒ `unconfirmed`；两者都 ⇒ 全部产品 `compatible=false`、
   `reason_code='unknown_state_reconcile_required'`。
3. **产品级**：按 `inst_type` 查规则表；无规则 ⇒ `kind='unsupported_product'`、该产品拒；
   有规则 ⇒ 逐字段比对（规则为 `null` 的维度跳过），任一不符 ⇒ `kind='unexpected'`。
4. **账户级对全部产品生效**：任一产品的账户模式要求与实际账户模式不符 ⇒ 该账户下
   **全部产品** `compatible=false`（契约 §3.2 裁定 2 / §8 A-05 口径）。
5. **差异不折叠、不丢弃**：每个不符字段一条；每条含
   `scope_dim` / `inst_id` / `field` / `actual` / `expected` / `kind`。
6. **只读就绪不变式**：任何路径下 `new_risk_allowed===false`、`managed===false`（字面量类型）。

## 4. 偏差与待 ArchBot 确认

### 4.1 契约 §7.2 的括号描述与 §5.1 规则表互相冲突（**需确认**）

- §5.1 的规则表固定两条：`spot` 要求账户模式 `spot`；`swap` 要求账户模式 `contract`。
- §5.1 的产品级判定是「账户模式（`required_account_level` vs 实际）」——实际账户模式只有一个值。
- §7.2 描述的兼容 fixture 是「`spot` 账户 + `spot` 产品 + `swap` 产品（`net`/`isolated`）」，
  并断言「`compatible=true`、差异空、每个产品 `compatible=true`」。

三者不可同时成立：一个账户只有一个账户模式，`spot` 账户无法满足 `swap` 规则的
`required_account_level='contract'`（反之 `contract` 账户也无法满足 `spot` 规则）。
因此**任何单一账户模式口径下，§7.2 字面描述的 fixture 都不可能「每个产品兼容」**。

**本版采用的处理**：`live-account-mode-compatible.json` 拆成两个场景（`cases` 数组），
分别覆盖首版两条受支持组合——「现货账户 + 现货产品」与「合约账户 + 永续产品」，
两个场景各自满足 §7.2 的断言（`compatible=true`、差异空、每个产品兼容、审计 `config.change`）。
§5.1 的规则表与判定规则**逐字未改**。

**影响**：若 ArchBot 认为 §7.2 的意图是「一个账户同时持有现货与永续产品且两者都兼容」，
则规则表必须允许一个账户模式同时满足两条规则（例如新增 `multi_currency_margin` 兼容行
或放宽账户级比对），这属于**契约修订**，不在本票实现范围内。请在复核时确认本处理可接受，
或下发契约修订后由本分支跟进。

### 4.2 其它实现选择（非条款改写，供复核知悉）

- **账户级判定的作用范围**：采用「任一产品账户模式不符 ⇒ 全部产品不兼容」（§3.2 / A-05 口径），
  而非「仅该产品不兼容」；两者在单产品账户上等价，在混合账户上不同。
- **`field` 取值**：契约把 `field` 固定为三个兼容性维度。规则表未覆盖的产品类型
  （`futures` / `option` / `unknown`）无法给出账户模式要求，其差异记在 `account_level` 维度上，
  `actual=null`、`expected` 列出规则表已覆盖的产品类型。
- **实体缺项**：实体字段缺失（如 fixture 少一个 `margin_mode`）按 `kind='missing'` 处理，
  规则为 `null`（不适用）的维度不因缺项产生差异（与 A-03 一致）。
- **服务作用域**：只接受 `live` 命名空间，且要求与仓储绑定作用域一致（`trade_scope_violation`），
  沿用 #67 先例。
- **端口读取失败**：契约 §5.2 写「端口读取抛错 ⇒ `account=null`/`products=null`」，
  本实现按**任一读取失败即整体未知**（两快照均置空）执行，口径更保守。

## 5. 未验证项（未知）

- 真实 OKX 侧账户模式 / 持仓模式 / 保证金模式的 wire 形态与取值映射（§15 Q1，需 owner 授权）。
- 真实账户的兼容性结论（本票只证明核对流程与 fail-closed 语义）。
- 真实凭证读取、任何交易所写接口、托管任务、生产 GUI / 打包验证。
- 契约 §7.2 冲突的最终裁定（见 4.1）。

## 6. 本版不做（对照契约 §14）

- 真实 OKX 账户 / 持仓 / 保证金配置只读适配器、真实凭证读取、真实账户兼容性结论。
- 任何下单 / 撤单 / 改单 / 保护单写接口；任何账户配置写接口；修改 OKX 账户设置；
  创建实盘托管任务；提币 / 自动划转。
- 模式切换、模式建议 UI、自动改配置、告警通知。
- 渲染进程 UI、桌面提示、新增 IPC 通道。
- 新增 `audit_events.action`、新增 `TradeErrorCode`、改 `docs/**`、`GLOSSARY.md`、
  `AGENTS.md`、根《交易系统技术实现方案.md》。
- 需求 / 术语落文（§15 Q2 由 ArchBot 在 doc-only 分支落文）。

## 7. 兼容性、迁移与回滚

- 无 DB 迁移（`audit_events` 结构不变；`action` 与 `reason_code` 均为自由文本列）。
- 无新 `TradeErrorCode`、无新审计 action、无新领域码枚举（`account_mode_incompatible`
  仅为审计 `reason_code` 字符串）。
- 无 IPC / UI 变更。
- 不碰 #61 / #65 / #67 契约：不 import 其写面、不改其文件、不复用其演练 / 脚本。
- 回滚：移除新增文件与两个脚本即回基线，无数据迁移回滚。

## 8. 证据包

见 `verification.md`（门禁 + A 表 + N 表）、`differences-samples.md`（五场景差异清单）、
`audit-summary.md`、`table-counts.md`、`known-issues.md` 与 `logs/`（原始输出与负向验证日志）。
