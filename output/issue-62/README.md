# Issue #62 虚拟盘原生保护、部分成交与账簿隔离（REQ-T6-04 / REQ-T6-06）— 验证记录

> 本文件是**证据产物**，不是规范。契约文字由 ArchBot 另案以「契约补充说明 v1.4」落库
> （分支 `docs/arch-issue-62`），本分支不直写 `docs/architecture/`。

## 1. 基线与交付

- 授权基线 / PR base：`main` = `293fcd8c22bccc8483e4da65c617fba77f09ba7e`（#197 合并后）。
- 实现工作区：`/Users/Zhuanz1/orca/workspaces/trade-keel/paddlefish`（**不是** `/Users/Zhuanz1/orca/trade-keel` 的 detached 陈旧检出）。
- 分支：`feat/be-issue-62-native-protection`（不 rebase、不强推、不改 PR base）。
- 冻结实现 SHA：`6b4ff73166749a7d28af5b178fe762393998bcec`；证据提交 SHA：见 §2；PR：`https://github.com/zengyufei/trade-keel/pull/199`。
- **本票不含合并授权**：不合并、不部署、不发布。

## 2. 冻结实现与证据提交

| 项 | 值 |
|---|---|
| base SHA | `293fcd8c22bccc8483e4da65c617fba77f09ba7e` |
| 冻结实现 SHA | `6b4ff73166749a7d28af5b178fe762393998bcec` |
| 证据提交 SHA | `5a3b97bb24cc5d33ab6de106867d7e68499a7118` |
| PR URL | `https://github.com/zengyufei/trade-keel/pull/199` |

本 README 所在的提交即最终证据 head，其完整 SHA 无法自引用写入本文件，由交付回报与远端分支 `refs/heads/feat/be-issue-62-native-protection` 给出。上表「证据提交 SHA」是本 README 与 REQ-G-06 验收包定稿的那次提交；其后仅有回填该 SHA 的 README-only 提交。冻结实现 SHA 到最终证据 head 的净差异仍只落在 `output/issue-62/` 目录内。

## 3. 实现范围

### 3.1 裁定一：保护确认来源与数量口径（REQ-T6-04）

| 改动点 | 文件 | 口径 |
|---|---|---|
| 确认来源三值 | `src/trade/protection.ts` | `sandbox_sim`（沙盘）/ `demo_sim`（虚拟盘，#62 新增）/ `exchange`（真实 OKX 回报，本票不可达） |
| 模式 → 来源映射 | `protection.ts` `localConfirmationSourceForMode()` | 沙盘 → `sandbox_sim`；虚拟盘 → `demo_sim`；实盘 → `null`（拒绝写保护，不得标成沙盘来源） |
| 方向矩阵 | `protection.ts` `resolveProtectionDirection()` | 品种类型（现货 / USDT 永续）× 持仓方向 → 触发价必须在成交价的哪一侧；方向由矩阵决定，**不得由调用方自由指定** |
| 状态三态白名单映射 | `src/trade/position-view.ts` `assessProtectionStatus()` | `exchange` → `confirmed`；`sandbox_sim` → `local_only`（文案含「沙盘本地模拟确认（sandbox_sim），未获交易所确认」）；`demo_sim` → `local_only`（文案含「虚拟盘本地模拟确认（demo_sim），未获交易所确认」）；其余（`pending` / `failed` / `canceled` / `triggered` / 无行 / 未知来源） → `unknown` |
| 迁移 | `src/storage/migrations.ts` 版本 5 | `protections.confirmation_source` 的 CHECK 从 `('exchange','sandbox_sim')` 扩到 `('exchange','sandbox_sim','demo_sim')`；Up / Down 均为「建新表 → 搬数据 → 换名」，Down 带 `demo_sim` 行守卫（有数据时不静默丢数据） |

### 3.2 裁定二：命名空间隔离的判定层级（REQ-T6-06）

| 层 | 实现 | 证据 |
|---|---|---|
| L1 凭证分槽 | `src/config/credential-profile.ts` / `credential-vault.ts`：profile 升级到 **version 2**，`connectors.okx.demo` / `connectors.okx.live` 两个槽；沙盘不引用凭证（`sandbox` 不是合法槽位，直接拒绝）；两个槽位**不得互相回退**（缺失即拒绝，不回退到另一槽）；legacy **version 1 扁平结构不绑定任何模式 → 在 demo / live 下一律拒绝**（`credential_config_version`，fail-closed，需用户显式迁移） | `test/credential-boundary.test.mjs` + `test/trade-issue-62.test.mjs` 用例 7 |
| L2 订单 / 成交 | `orders` / `fills` 主键与查询均带 `(mode, account_id)`；同 `client_order_id` / `fill_id` 在两个作用域各一份、互不可见 | 用例 7 |
| L3 持仓 / 保护 | `positions` / `protections` 同上；`protection_id = sha256(mode\|account_id\|position_id\|kind\|epoch)[:32]`（纯 TypeScript 实现，不引入 `node:crypto`）；跨作用域复制保护行被拒 | 用例 7 |
| L4 账本 | `ledger_entries` 主键带 `(mode, account_id)`；手续费条目 `entry_id = <fill_id>-fee`、`reference_id = <fill_id>`，落在本作用域内，跨作用域不可引用 | 用例 7 补充 |
| L5 判定层 | 任何写入路径先 `repository.assertScope(scope)`；作用域与注入端口不一致 → 拒绝（`trade_scope_violation`），不得猜测、不得迁移数据 | 用例 7、附加用例 |
| L6 展示 / 日志 | 模式中文名 `MODE_LABELS`（沙盘 / 虚拟盘 / 实盘）；`scopeLabel()` 改为 `${中文模式名}/acct#<账户号长度>`，**只带长度不带内容**；`describeModeAccount().namespace` 改用同一标签（原先回显完整 `account_id`）；虚拟盘文案不含「已由交易所确认」「已确认」 | 用例 10、`test/trade-mode-account.test.mjs` |

### 3.3 裁定三：未知态与新增风险（REQ-T6-06「保护未确认不发新开仓」）

- `#60 admitIntent` 新增「保护覆盖事实」输入 `AdmissionSnapshot.protection_coverage`（每个持仓的**已对清成交量**与 `active` 的 `stop_loss` 覆盖量），**只对 `increase_risk` 类生效**，作为**闸门 7** 排在既有闸门之后（既有判定顺序与既有拒绝码语义不变）。
- 缺口 > 0 → `protection_unconfirmed`（既有 §9.2 领域码，**未新增任何领域码**）。
- 输入缺字段 / 不可核实 / 覆盖量大于已对清成交量（保护过量）→ `unknown_state_reconcile_required`。
- 三个码互不顶替：未 arm 仍是 `risk_trading_disarmed`（闸门 6 在闸门 7 之前）。
- 保护维护（建 / 改 / 撤保护）不经过准入闸门，arm 之前允许——`ProtectionManager` 全程不读 `armed`。
- **demo 通道本阶段仍不可执行**：`executable` 只在 `sandbox`；`FakeDemoTransport` 未改。

### 3.4 裁定四：不扩展适用范围

- 规则 2 / 规则 3 的适用对象**未变**（仍只对 `ownership='strategy'` 持仓）：未改 `recovery.ts` / `demo-sync.ts` 的规则判定。
- `order_fee_mismatch` 的严格判据**未动**（`demo-sync.ts` 未改）。
- 受保护路径（`docs/architecture/`、`docs/requirements/`、`docs/adr/`、`contracts/`、`AGENTS.md`、`GLOSSARY.md`）**零改动**。
- 未新增渲染侧 IPC 通道、未改 `ipc-manifest.ts`。

## 4. 必测用例 → 实测断言映射

用例编号沿用契约 §7。测试文件：`apps/desktop/test/trade-issue-62.test.mjs`（新增，14 个用例）。

| # | 用例 | 实测断言（测试名 / 关键断言） |
|---|---|---|
| 1 | 现货 long | `用例 1：现货 long —— 止损在成交价下方、止盈在上方、覆盖量 = 已对清成交量`：`stop.direction_decision === 'ok'`、`quantity === '2.00000000'`、`coverage.filled_quantity === '2.00000000'`、`uncovered_quantity === '0.00000000'`；落库行 `stop.trigger_price < 100 < take.trigger_price` |
| 2 | 永续 short | `用例 2：永续 short —— 止损在成交价上方、止盈在下方`：`BTC-USDT-SWAP` 空仓，`stop.trigger_price > 100`、`take.trigger_price < 100`、两行 `quantity === '2.00000000'` |
| 3 | 部分成交 | `用例 3：部分成交 —— 按实际成交量建保护、后续部分成交上调、减仓同步下调`：第一笔部分成交后 `quantity === '1.00000000'`；第二笔后 `'2.00000000'` 且 `protection_id` 不变、行数仍 1；减仓 1.5 后 `'0.50000000'` 且 `quantity ≤ filled_quantity`、`uncovered_quantity === '0.00000000'` |
| 4 | 覆盖缺口 > 0 | `用例 4：覆盖缺口 > 0 → 新增风险被拒（protection_unconfirmed），新增风险写入数为 0`：`decision.reason_code === 'protection_unconfirmed'`、`safe_reason === '存在未受止损保护的仓位，禁止新增风险'`；`orders` 行数 0、`order_intents` 行数 0、拒绝事件恰好 1 条；同快照满覆盖时 `result === 'allowed'`（证明闸门只拦缺口）；缺字段 / unknown / 覆盖过量 → `unknown_state_reconcile_required` |
| 5 | 方向错误的候选 | `用例 5：方向错误的候选 —— 拒绝、不写库、原保护行逐字段不变`：候选 105 落在错误一侧 → `direction_decision === 'wrong_side'`、`created === false`、`trigger_price === '95.00000000'`；落库行数仍 1 且 `deepEqual(after, before)`；另附现货 short → `short_not_supported`、未知品种 → `instrument_incomplete` |
| 6 | 幂等 | `用例 6：幂等 —— 同一快照重复同步不新增保护行、不重复加量`：三次 `ensure` 的 `protection_id` 相同、`quantity` 恒为 `'2.00000000'`、`created` 仅首次为真、落库行数 1 |
| 7 | 命名空间隔离 | `用例 7：命名空间隔离 —— 同 id 并存互不影响、跨作用域读写被拒、凭证槽位不混用`：同 `client_order_id` / `fill_id` 在 sandbox 与 demo 各一份且数量互不影响；保护 id 不碰撞；`getOrder(DEMO)` / `listFills(SANDBOX)` / `assess(DEMO)` / 跨作用域复制保护行 → `trade_scope_violation`；demo 槽与 live 槽值不同、`sandbox` 槽被拒。`用例 7 补充`：L4 账本条目 id 绑定作用域内 `fill_id` |
| 8 | 故障注入 | `用例 8：故障注入 —— 查询端口抛错 → 未知态 fail-closed、零写入`：保护证据端口抛错 → `ensure` 抛错且保护行数 0；虚拟盘只读端口抛错 → `status === 'unknown'`、`new_risk_reason_code === 'unknown_state_reconcile_required'`、`applied` 四项全 0、`orders`/`fills`/`positions`/`ledger_entries` 行数全 0 |
| 9 | 重启 | `用例 9：重启 —— 关闭后重开、重复回报不重复写`：关库重开后重复 `ensure` → `protection_id` 相同、`quantity === '2.00000000'`、`created === false`、行数 1 |
| 10 | 状态三态 | `用例 10：状态三态 —— demo_sim → local_only（虚拟盘文案）、sandbox_sim → local_only、exchange → confirmed`：`demo_sim` → `local_only` 且文案含「虚拟盘」「demo_sim」且**不含**「已确认」；`sandbox_sim` → `local_only` 且文案含「沙盘本地模拟确认（sandbox_sim）」；`exchange` → `confirmed`（仅用例构造，不落库）；未知来源 → `unknown`；`pending`/`failed`/`canceled`/`triggered`/无行 → `unknown` |

附加用例：

- `附加：虚拟盘路径产出的确认来源只能是 demo_sim，产不出 exchange` —— demo 作用域 `ensure` 后 `confirmation_source === 'demo_sim'`，落库行同样为 `demo_sim` 且 `!== 'exchange'`；`MODE_LABELS` 三值互不相同。
- `附加：现货做空与品种不可核实都不建保护（不发单、不写库）`。
- `附加：跨账户作用域同样隔离（同名订单互不可见）`。

## 5. 边界核对

- **未新增渲染侧 IPC 通道**：`apps/desktop/src/main/ipc-manifest.ts` 零改动；`src/renderer/` 零改动。
- **未新增下单 / 撤单写入口**：本票只新增「保护维护」侧的既有 `ProtectionManager.ensure` 语义扩展（数量对齐 + 方向矩阵），没有新增写路径；`FakeDemoTransport` 未改。
- **未接真实数据源 / 交易 API / 外网 / 真实凭证**：全程本地合成数据；`output/issue-62/network-probe.mjs` 在 OS 级禁网下建连得到 `EPERM`。
- **未实盘 / 资金 / 提币划转**；未建 T7 / T8 / AI；未部署、未发布。
- **`src/trade` 纯 TypeScript**：`scan:trade` 0 违规（无 `node:crypto`；`protection_id` 的 SHA-256 在 `protection.ts` 内自实现）。
- **凭证值不落库 / 不进日志 / 不进证据**：证据目录只含合成标记与结构化计数。

## 6. 禁网验证命令与退出码

全部在 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 下执行（工作目录 `apps/desktop`）。

| 命令 | 退出码 | 结果 |
|---|---|---|
| `npm run typecheck` | 0 | 无类型错误 |
| `npm run build` | 0 | 产物构建成功 |
| `npm test` | 0 | `tests 595 / pass 595 / fail 0 / skipped 0 / todo 0`；`scan:ipc` / `scan:storage` / `scan:trade` 均 0 违规 |
| `npm run evidence:marker` | 0 | 合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中 |
| `node output/issue-62/network-probe.mjs` | 0 | `network_probe_result=EPERM`（期望 EPERM） |

原始验证输出摘要：`typecheck=0`、`build=0`、`npm test=0`、`evidence:marker=0`、`network-probe=0`；测试计数 `tests 595 / pass 595 / fail 0 / skipped 0 / todo 0`；`scan:ipc`、`scan:storage`、`scan:trade` 均为 `0 违规`；探针输出 `network_probe_result=EPERM`。

## 7. 已知问题与未验证项

- **未启动真实 Electron**：本机无显示环境，界面渲染路径（`npm start` / `smoke:app`）未验证；本票也无界面交付。
- **`node_modules` 为临时符号链接**：为遵守「不下载依赖」，验证时把本机既有离线工具链（`/Users/Zhuanz1/orca/wt-qa-191c/apps/desktop/node_modules`）临时软链到 `apps/desktop/node_modules`；验证完成后已移除，**不进提交**。
- **既有测试的两处口径更新**（随契约 v1 的必然结果，已在 §8 列明）。
- 未验证：真实 OKX 虚拟盘 / 实盘的任何行为（本票 fake-only，不接交易 API）。

## 8. 对既有测试的改动（契约 v1 的必然结果）

| 文件 | 改动 | 原因 |
|---|---|---|
| `test/trade-protection.test.mjs` | `#145` 用例的 ETH 品种由 `ETH-USDT`（现货）改为 `ETH-USDT-SWAP`（永续） | 契约 §1.3 规定「现货不支持做空」，现货空仓不再建保护；该用例本意是「两个品种并存时保护互不影响」，改用永续品种保留该意图 |
| `test/trade-intent-admission.test.mjs` | `makeSnapshot()` 增加 `protection_coverage`（默认 BTC-USDT 满覆盖） | #62 新增准入闸门 7：新增风险的快照必须带保护覆盖事实，缺字段按 unknown 拒绝 |
| `test/credential-boundary.test.mjs` + `test/fixtures/credential-profile-*.json` | 凭证 fixture 升级到 version 2 分槽；新增 legacy v1 fixture | 契约 §2 L1：profile 分槽 + legacy v1 在 demo / live 一律拒绝 |
| `test/trade-migration.test.mjs` / `test/sqlite-storage.test.mjs` | 迁移版本断言 4 → 5 | 新增迁移版本 5（保护确认来源三值） |
| `test/trade-mode-account.test.mjs` / `test/trade-same-coin-priority.test.mjs` | 命名空间标签断言改为中文模式名 | 契约 §2 L6：展示 / 日志用模式中文名，标签只带账户号长度 |

## 9. 本版不做清单

- 不接真实 OKX 虚拟盘 / 实盘交易 API，不放通 demo 下单（Q2 按契约默认：虚拟盘原生止盈止损按**本地模拟语义**实现，落 `demo_sim`）。
- 不开放虚拟盘下单入口；`executable` 只在 `sandbox`。
- 不新增风险参数；不扩展实盘退出能力。
- 不扩展规则 2 / 规则 3 的适用范围到 `external` 持仓。
- 不改 `order_fee_mismatch` 判据（不放宽、不加容差、不加例外分支）。
- 不新增渲染侧 IPC 通道、不引入任何 UI 交付。
- 不建 T7 / T8 / AI；不部署、不发布；**不合并**（合并授权在 PMBot / owner 手里）。
