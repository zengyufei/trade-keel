# #37 止损距离硬上限与订单数量反算（REQ-T2-07）— 交付说明与取证

> 票号：#37（REQ-T2-07 / FN-6.2）　实施：FrontendBot 角色（`apps/desktop/**`）
> 源方案：`交易策略与产品方案.md` §3.1.1、§5.1
> 实现契约：`docs/architecture/t2-execution-contract.md` §2、§5、§10.1
> 状态：**纯函数与单测完成；`typecheck` / `build` / `npm test` / `scan:trade` 全绿；PR 未合并。**

## 1. 结论摘要

- 新增 `apps/desktop/src/trade/sizing.ts`：纯函数 `planEntry(request)`，只做尺寸与预算反算，不接交易所、不下单、不写库、不读环境变量。
- 复用现有 `decimal.ts` / `rounding.ts` / `errors.ts`：`Decimal`、`withinStopDistance`、`stopDistanceRatio`、`roundStopPrice`、`floorToLot`，没有另写定点或取整。
- 止损距离硬上限先于任何预算、费用、tick 取整和 lot/min 计算；`P_plan=100 / S=98.99` 返回 `risk_stop_too_wide`，返回值**没有 `quantity` 字段**，不是缩量到 0。
- 数量取六个上限的最小值后向下取交易单位：单笔风险、总风险余量、子预算余量、用户名义额、用户数量、可用余额；成功结果用 `budget_breakdown.binding_constraint` 摊开实际生效者。
- 永续的 `quantity` 是**张数**，`base_quantity = quantity × contract_value`；杠杆只改变 `margin_required`，不改变每单位亏损或风险预算上限。
- 新增 `apps/desktop/test/trade-sizing.test.mjs` 共 **40** 条用例；全仓 `npm test` 为 **225 tests / 225 pass / 0 fail / 0 skipped**，三个静态扫描均 0 违规。

## 2. 改动文件

| 路径 | 说明 |
| :-- | :-- |
| `apps/desktop/src/trade/sizing.ts` | 新增：`planEntry`、请求/结果/拒绝原因码/预算复算表 |
| `apps/desktop/src/trade/index.ts` | 仅追加导出 sizing 模块 |
| `apps/desktop/test/trade-sizing.test.mjs` | 新增 40 条单测 |
| `output/issue-37/**` | 本 README、typecheck/build/test/scan 日志、固定样本复算日志 |

未改数据库、迁移、transport、行情、IPC、渲染进程、共享契约、`AGENTS.md`、`GLOSSARY.md`。

## 3. `planEntry` 输入 / 输出签名

```ts
planEntry(request: EntrySizingRequest): EntrySizingOutcome
```

### 3.1 输入

```ts
interface EntrySizingRequest {
  side: 'long' | 'short';
  product: 'spot' | 'perp';
  plan_price: string;          // P_plan，IOC 最不利计划入场价
  stop_price: string;          // S，已按 tick 向不利方向取整的结构止损
  tick_size: string;
  lot_size: string;            // 订单单位：现货基础币 / 永续张
  min_qty: string;             // 订单单位
  contract_value?: string;     // 每张永续对应的标的数量；perp 必填
  taker_fee_rate: string;      // 单边吃单费率
  funding?: {
    rate_latest_settled: string;
    rate_estimated: string;
    interval_hours: number;    // 正整数小时
  };                           // perp 必填
  equity: string;              // E，源方案 §5.1
  single_trade_risk_rate?: string; // 默认 0.005，硬上限 0.01
  total_risk_remaining: string;    // 1.5%E 中尚未占用
  sub_budget_remaining: string;    // 日内/波段子预算剩余
  available_balance: string;
  user_limits?: { max_notional?: string; max_quantity?: string };
  leverage: 1 | 2 | 3;
  max_holding_hours?: number;  // perp 必填；v0.1=24、v0.2=72，由调用方传
}
```

### 3.2 成功输出（全部字段都摊开）

```ts
{
  ok: true;
  side; product;
  quantity: string;            // 订单单位
  quantity_unit: 'base' | 'contract';
  base_quantity: string;       // 标的数量
  contracts: string | null;    // 永续张数；现货 null
  stop_price: string;          // 有效 S（roundStopPrice 后）
  stop_distance_ratio: string; // abs(P-S)/P，8 位小数
  price_distance: string;      // 每单位标的价差（永续为每 1 个标的，不是每张）
  price_loss: string;          // 本单价差总损失
  entry_fee: string;           // 本单入场费总额
  exit_fee: string;            // 本单退出费总额（按 S）
  stop_slippage: string;       // 本单滑点缓冲总额
  funding_buffer: string;      // 本单资金费缓冲总额；现货 0
  per_unit_loss: string;       // 每订单单位计划亏损（现货=每基础币，永续=每张）
  planned_risk: string;        // 本单计划亏损
  notional: string;
  margin_required: string | null; // 永续逐仓保证金；现货 null
  leverage;
  taker_fee_rate; funding_rate_used; funding_settlements; max_holding_hours;
  budget_breakdown: {
    single_trade_risk_rate; single_trade_risk_limit;
    total_risk_limit; total_risk_remaining; total_risk_remaining_effective;
    sub_budget_remaining; user_max_notional; user_max_quantity;
    available_balance;
    max_quantity_by_single_trade_risk;
    max_quantity_by_total_risk;
    max_quantity_by_sub_budget;
    max_quantity_by_user_max_notional;
    max_quantity_by_user_max_quantity;
    max_quantity_by_available_balance;
  notional_per_unit; margin_per_unit; budget_margin_per_unit;
  budget_margin_per_unit; sub_budget_occupancy_per_unit;
    available_balance_requirement_per_unit;
    binding_constraint:
      | 'single_trade_risk' | 'total_risk' | 'sub_budget'
      | 'user_max_notional' | 'user_max_quantity' | 'available_balance';
  };
}
```

### 3.3 失败输出

```ts
{ ok: false; reason_code: EntrySizingReasonCode; detail: Record<string, number> }
```

`detail` 只含计数/长度（如 `limit_count`、`missing_field_count`、`lot_units`），不回显价格、数量、费率或账户内容。失败结果**没有 `quantity` 字段**。

## 4. 计算口径

### 4.1 执行顺序

1. 校验 `side` / `product` / `leverage`；现货做空直接拒绝，现货杠杆非 1 直接拒绝。
2. 解析 `P_plan` / `S`，检查止损方向。
3. **在解析 tick 之前**用 `abs(P_plan − S) / P_plan ≤ 1%` 检查距离；超限立即返回 `risk_stop_too_wide`。
4. 解析 tick / lot / min_qty / 费率 / 合约面值 / 资金费 / `max_holding_hours`；任一不可核实返回 `instrument_incomplete`。
5. 用 `roundStopPrice` 对 `S` 做防御性吸附（合规调用方无变化），对吸附后的更不利止损复验方向与距离。
6. 算每单位亏损、六个数量上限、取最小值、`floorToLot`、比较 `min_qty`。
7. 用最终数量算各项总额、`planned_risk`、`notional`、`margin_required`。

### 4.2 每单位亏损

设 `P = P_plan`、`S = 有效止损`、`f = taker_fee_rate`、`n = funding_settlements`、`r_f = 单次资金费率`：

```text
每单位标的计划亏损 =
    |P - S|
  + P × f                 // 入场吃单费
  + S × f                 // 退出吃单费
  + S × 0.001             // 止损滑点缓冲 0.1%×S
  + P × r_f × n           // 永续资金费缓冲；现货为 0

r_f = max(0.01%, |最近已结算费率|, |当前预计费率|)
n   = floor(max_holding_hours / interval_hours) + 1

每订单单位亏损 =
  每单位标的计划亏损 × 1                 // 现货
  每单位标的计划亏损 × contract_value    // 永续（per 张）
```

### 4.3 六个数量上限

```text
单笔风险上限   = (E × single_trade_risk_rate) / 每订单单位亏损
总风险上限     = min(total_risk_remaining, 1.5% × E) / 每订单单位亏损
子预算上限     = sub_budget_remaining / 子预算每单位占用
用户名义额上限 = max_notional / (P × 每订单单位标的数量)
用户数量上限   = max_quantity
可用余额上限   = available_balance / 每单位现金要求
```

占用/现金要求：

```text
现货：
  子预算每单位占用 = P
  每单位现金要求   = P + P×f + S×f

永续：
  数量风险上限使用 1x 保证金，避免 2x/3x 杠杆因保证金下降而扩大风险；
  子预算每单位占用 = P×contract_value + P×contract_value×f + S×contract_value×f + funding buffer
  可用余额每单位要求 = 同上
  `margin_per_unit` / `margin_required` 展示实际 leverage 下保证金，仅用于复核
```

最终：

```text
raw_quantity = min(六个上限)
quantity     = floor(raw_quantity / lot_size) × lot_size
若 quantity < min_qty 或取整后为 0 → 不交易
planned_risk = quantity × 每订单单位亏损
notional     = base_quantity × P
margin_required = notional / leverage        // 永续
```

所有金额/数量/费率对外固定 8 位小数；上限除法用 `floor`，最终再向下取 lot。所有拒绝都来自**输入或风险约束**，不会用默认费率、默认合约规格或默认资金费间隔猜测。

### 4.4 固定样本复算

**现货**：`P=100, S=99, f=0.1%, E=10000, 单笔 0.5%, 总风险 150, 子预算 10000, 可用 1000000, lot=0.001`。

- 每单位亏损 = `1 + 0.1 + 0.099 + 0.099 = 1.298`。
- 单笔上限 = `50 / 1.298 = 38.52080123`；向下取 lot 0.001 → `38.520`。
- `planned_risk = 38.52 × 1.298 = 49.99896`；`notional = 3852`。
- 六个上限中单笔风险最小，`binding_constraint = single_trade_risk`。

**永续**：`contract_value=0.1, P=100, S=99, f=0.1%, 资金费 0.01%/次, interval=8h, max_holding=8h, leverage=3, E=100, 单笔 0.5%`。

- 每单位标的亏损 = `1 + 0.1 + 0.099 + 0.099 + 0.02 = 1.318`（8h 持有按 `floor(8/8)+1=2` 次结算）。
- 每张亏损 = `1.318 × 0.1 = 0.1318`。
- 单笔上限 = `0.5 / 0.1318 = 3.79362670` 张；向下取 lot 1 张 → `3` 张。
- `base_quantity = 3 × 0.1 = 0.3`；`notional = 30`；`margin_required = 10`；`planned_risk = 3 × 0.1318 = 0.3954`。
- 1x / 2x / 3x 的 `planned_risk` 都是 `0.3954`，`margin_required` 分别为 `30 / 15 / 10`。

> 注：上面的 1x/2x/3x 用例是**单笔风险绑定**的固定样本（`equity=100`，单笔上限 `0.5`）。
> AC4 的杠杆不变性用例换成**子预算绑定**的样本（`equity=10000`、`total_risk_remaining=150`、
> `sub_budget_remaining=30`、`available_balance=30`），此时 `binding_constraint='sub_budget'`，
> 1x/2x/3x 的 `quantity=2`、`planned_risk=0.2636` 仍然相同，只有 `margin_required` 变成
> `20 / 10 / 6.66666667`。两组样本都能证明「杠杆只改保证金、不改风险预算」，可与
> `output/issue-37/sizing-recompute.txt` 的 `AC4_LEVERAGE_SUBBUDGET` 行逐字对照。

**止损距离**：`P=100, S=98.99` → `abs(100−98.99)/100 = 0.0101 > 0.01`，返回 `risk_stop_too_wide`，`has_quantity=false`；同一请求 `S=99` → `0.01000000` 接受，数量 `38.52`。

## 5. 四处模糊点（PM 追加要求：行号 + 原文 + 差异）

> 说明：行号均指仓库根 `交易策略与产品方案.md` 当前版本；所有引用只读，本票未修改该文件。

> 歧义 1：双边吃单费分别作用在哪个价格上。
> 读法 A：入场费按 `P_plan` 计、退出费按 `S` 计，即 `P×f + S×f`。（源：`交易策略与产品方案.md:102` 的「双边吃单费」与「止损滑点缓冲 `0.1% × S`」这半句）
> 读法 B：双边都按 `P_plan` 计，即 `P×f + P×f`。（源：同上；原文只写「双边吃单费」，未逐项指定计价基准）
> 选 A，因为退出发生在结构止损 `S`，同一句的滑点缓冲也明确按 `S` 计；契约 `docs/architecture/t2-execution-contract.md:167` 再次写「止损滑点缓冲 `0.1%×S`」，用 `S` 作为退出参考价更自洽。
> 若选 B，会差在 `P=100, S=99, f=0.1%` 时退出费从 `0.099` 变 `0.1`，每单位亏损从 `1.298` 变 `1.299`；固定样本 38.52 单位上 `planned_risk` 差 `0.03852 USDT`（约 0.077%）。

> 歧义 2：止损滑点缓冲 `0.1% × S` 是「每单位价格量」还是「名义额比例」。
> 读法 A：每单位标的的 USDT 价格量 = `S × 0.1%`，直接加到每单位亏损。（源：`交易策略与产品方案.md:102` 的「止损滑点缓冲 `0.1% × S`」这半句）
> 读法 B：按入场名义额比例 `P_plan × 数量 × 0.1%`，折成每单位就是 `P_plan × 0.1%`。（源：同上；原文把它列在「每单位标的的计划亏损」括号内，未说明是否先乘名义额）
> 选 A，因为原文明确乘 `S` 而不是 `P_plan`，且它与「价差、双边吃单费」并列构成「每单位标的的计划亏损」；契约 `docs/architecture/t2-execution-contract.md:167` 同口径。
> 若选 B，会差在 `P=100, S=99` 时每单位缓冲从 `0.099` 变 `0.1`，差 `0.001`；固定样本 38.52 单位上 `planned_risk` 差 `0.03852 USDT`。

> 歧义 3：永续资金费缓冲的最长持有期取多少。
> 读法 A：由调用方显式传 `max_holding_hours`；永续缺该字段直接 `instrument_incomplete`，不替调用方猜策略版本。（源：`交易策略与产品方案.md:102` 的「资金费按最长持有期内可能的结算次数预留」这半句）
> 读法 B：写死 v0.1 的 `24 小时`，或写死 v0.2 的 `72 小时`。（源：`交易策略与产品方案.md:113` 的 v0.1「首笔成交满 `24 小时` 市价退剩余仓位」；`:122` 的 v0.2「首笔成交满 `72 小时`」；`:308` 明确「v0.1 最长持有 24 小时，v0.2 最长 72 小时」）
> 选 A，因为同一套 sizing 要服务 v0.1 与 v0.2，而 #42 才实现自动退出时限；`交易策略与产品方案.md:308` 已把两个版本的最长持有期写成不同值，写死任一个都会对另一版本错配。
> 若选 B（写死 24h），v0.2 的 72h 在 8h 结算间隔下按本票的保守端点计数会预留 `floor(24/8)+1=4` 次而非 `floor(72/8)+1=10` 次，资金费缓冲少 6 次；以单次费率 0.01%、名义 30 USDT 为例，少预留 `30×0.0001×6 = 0.018 USDT`。若写死 72h，v0.1 会多预留 6 次，保守但会让 v0.1 数量偏小。

> 歧义 4：perp 的「折成标的数量」发生在哪一步。
> 读法 A：`quantity` / `lot_size` / `min_qty` / `max_quantity` 统一用**订单单位**（永续为张数）；每张先按 `contract_value` 折成标的数量，再算名义额、保证金、费用与风险，最后按 lot（张）向下取整。（源：`交易策略与产品方案.md:102` 的「USDT 永续先按合约面值折成标的数量，预算检查逐仓保证金与费用」这半句）
> 读法 B：先把 `quantity` 定义成标的数量，按标的数量算保证金/风险，最后再折成张数下单。（源：同上；原文「先按合约面值折成标的数量」也可读成先得到标的数量）
> 选 A，因为本模块以 lot/min/max 的订单单位（永续张数）做所有数量上限；每张对应的 base quantity 通过 contract_value 转换，最终只按 lot 向下取整。
> 若选 B，会差在 API 口径与转换位置：上述请求若用“0.3 base”定义 quantity，它等价于 3 张；`quantity` 输出会从 `3 张` 变成 `0.3 base`，且所有数量预算与 min/max 限额需在末尾额外换算一次，可能因二次取整产生小于 1 张的不可下单量。

### 5.1 额外显式裁决（不属于上述四处，但同样会影响复核）

1. **资金费结算次数取 `floor(H/I)+1`，不取 `ceil(H/I)`。** 依据 `交易策略与产品方案.md:102`「最长持有期内可能的结算次数」；时长恰好等于间隔时，按“可能结算”保守计入边界结算。差异：8h/8h 取 2 次而非 `ceil=1`；24h/8h 取 4 次而非 3 次，多预留 33%。原文未定义边界含不含端点，取 `floor+1` 并在 PR 标注待 owner 裁决。
2. **子预算 / 可用余额对永续使用 1x 保证金 + 双边费用 + funding buffer，另以实际 leverage 展示保证金。** 依据 `交易策略与产品方案.md:69`「杠杆不能扩大用户设定的亏损预算」与 `:102`「预算检查逐仓保证金与费用」；实际 2x/3x 保证金若用于放大数量，会违反杠杆不扩大风险预算。1x 保证金是保守预算占用基准，输出 `margin_required` 仍按实际杠杆。现货子预算按全额名义额，可用余额再预留双边费用。原文未定义子预算和可用余额是否同口径；按此口径，永续 3x 的保证金实际是名义额 1/3，但预算限额仍不因杠杆变宽。
3. **`total_risk_remaining` 用 `min(入参, 1.5%×E)` 封顶。** 依据 `交易策略与产品方案.md:273`「合计止损风险最多为 `1.5% × E`」。原文说入参是「尚未占用的额度」，本票仍做安全归一化；若调用方误传 1000 而 E=10000，实际按 150 计，避免突破 1.5% 硬上限。待 owner 裁决是否改为直接拒绝不一致入参。
4. **`single_trade_risk_rate > 1%` 直接拒绝，不静默压到 1%。** 依据 `交易策略与产品方案.md:272`「硬上限为 `1% × E`」与 `:278`「不允许提高 1% 单笔硬上限」。差异：2% 配置会返回 `risk_trade_limit`，而不是悄悄按 1% 下单。
5. **现货做空直接拒绝 `short_not_supported`。** 依据 `交易策略与产品方案.md:76`「现货不能执行做空信号，做空必须使用已启用的永续产品」与 `:109`「只有授权永续可做空」。尺寸模块不承担产品授权检查，但不能为现货空头生成数量；如果止损方向和距离本身也无效，先返回更上游的止损拒绝码。
6. **`max_holding_hours` 是永续必填，现货忽略。** 同歧义 3；不写死 24h/72h。
7. **8 位小数统一舍入；上限除法先 `floor`，最终再向下取 lot。** 依据 `docs/architecture/t2-execution-contract.md:17`「价格/数量/金额/费率 8 位小数」与 `:18`「数量向下取交易单位」。固定样本的每个数都能用 8 位小数精确复算；一般输入允许最后一位的舍入差。
8. **`tick_size` 仍是必填，并对 `S` 做一次防御性 `roundStopPrice`。** 依据 `docs/architecture/t2-execution-contract.md:20`「止损按 tick 向风险更不利方向取整」与 `:23`「交易单位/最小量/合约面值不可核实时不发单」。合规调用方的 `S` 已在外部取整，本函数再取整是无操作；未取整的调用方会被向更不利方向吸附，吸附后若超 1% 仍拒绝。

## 6. `reason_code` 对照表

| `reason_code` | 含义 | 触发条件 |
| :-- | :-- | :-- |
| `risk_stop_too_wide` | 止损距离超过 1% | `abs(P_plan − S)/P_plan > 1%`；不缩量、不缩窄 |
| `risk_stop_direction_invalid` | 止损在错误一侧 | 多头 `S >= P_plan`；空头 `S <= P_plan` |
| `risk_leverage_unsupported` | 杠杆不支持 | 非 1/2/3；或现货 leverage != 1 |
| `risk_trade_limit` | 单笔风险上限 | `single_trade_risk_rate > 1%`；或单笔风险上限是 binding 且数量为 0 |
| `risk_total_limit` | 总风险余量不足 | `min(total_risk_remaining, 1.5%E)` 是 binding 且数量为 0 |
| `risk_budget_exhausted` | 子预算不足 | 子预算上限是 binding 且数量为 0 |
| `risk_user_limit` | 用户额度不足 | `max_notional` / `max_quantity` 是 binding 且数量为 0 |
| `risk_insufficient_balance` | 可用余额不足 | 可用余额上限是 binding 且数量为 0 |
| `risk_below_min_qty` | 小于最小量 | 取整后为 0，或取整后 `< min_qty` |
| `short_not_supported` | 现货不能做空 | `product='spot'` 且 `side='short'` |
| `instrument_incomplete` | 费率/合约/资金费不可核实 | 缺 `contract_value`、`funding`、`interval_hours`、`max_holding_hours`、`taker_fee_rate`、`tick_size`、`lot_size`、`min_qty`，或费率负数 |
| `trade_invalid_argument` | 调用方参数形态错误 | 未知枚举、非法十进制、负数金额/额度、`user_limits` 非对象 |

`detail` 只使用数字计数：`limit_count`、`invalid_field_count`、`missing_field_count`、`unsupported_leverage_count`、`unsupported_side_count`、`direction_mismatch`、`binding_constraint_count`、`lot_units`、`below_min_qty`。没有价格、数量、费率原文，也没有账户或凭证。

> `trade_invalid_argument` 的拼写与本子系统 `errors.ts` / `rounding.ts` 已有的
> `trade_invalid_argument` 一致：同一个「调用方参数形态错误」在 `src/trade/**`
> 下只有一个领域码拼写，避免与 IPC 层的 `ipc_bad_args` 混用，也避免同一子系统
> 出现两个同义拼写。

## 7. 四条验收条件 → 测试名

> 下表是 `apps/desktop/test/trade-sizing.test.mjs` 全部 **40** 条用例的完整清单，
> 逐条可 `rg "^test\(" apps/desktop/test/trade-sizing.test.mjs` 对齐。

### AC1：止损距离硬上限

- `AC1 止损距离硬上限：P=100/S=98.99 的 1.01% 直接拒绝，且不缩量放行`
- `AC1 止损距离边界：恰好 1.00% 接受，且数量大于最小量`
- `AC1 拒绝的唯一变量是距离：同一请求把 S 从 98.99 改为 99 即通过`
- `AC1 距离校验先于预算与取整：距离超限 + 低于最小量仍报距离原因`
- `AC1 距离校验先于预算：距离超限 + 子预算/可用余额为 0 仍报距离原因`
- `AC1 距离校验先于 tick 取整/合约完整性：距离超限 + 缺 tick 仍报距离原因`
- `AC1 止损方向错误：多头止损不低于计划价，直接拒绝`

### AC2：价差 + 双边费用 + 滑点 + 资金费反算；六预算与取整

- `AC2 每单位计划亏损 = 价差 + 双边吃单费 + 0.1%×S 滑点`
- `AC2 binding_constraint：单笔风险预算生效`
- `AC2 binding_constraint：总风险余量生效`
- `AC2 binding_constraint：子预算余量生效`
- `AC2 binding_constraint：用户名义额上限生效`
- `AC2 binding_constraint：用户数量上限生效`
- `AC2 binding_constraint：可用余额生效`
- `AC2 现货子预算按全额名义额、可用余额再加双边费用`

### AC3：现货/永续换算、lot 边界、最小量、不可核实拒绝

- `AC3 现货换算：quantity 与 base_quantity 相同，contracts 为空`
- `AC3 永续换算：quantity 为张数，base_quantity = 张数 × contract_value`
- `AC3 永续风险量不随杠杆放大：预算按 1x 保证金 + 费用`
- `AC3 lot 边界：数量向下取交易单位`
- `AC3 取整后为 0：不交易且没有 quantity 字段`
- `AC3 小于最小量：不交易且没有 quantity 字段`
- `AC3 缺 contract_value：instrument_incomplete`
- `AC3 缺资金费对象 / 结算间隔：instrument_incomplete`
- `AC3 缺 max_holding_hours：永续无法确定资金费次数，instrument_incomplete`
- `AC3 缺费率 / tick / lot / min_qty：instrument_incomplete`
- `AC3 负费率不可核实：instrument_incomplete`
- `AC3 调用方参数形态错误：trade_invalid_argument`

### AC4：资金费次数/费率、0.1%×S、可复算、杠杆不扩大风险

- `AC4 资金费按持有期内可能的结算次数放大：8h 2 次，24h 4 次`
- `AC4 资金费单次按 max(0.01%, |最近已结算|, |当前预计|) 预留`
- `AC4 0.1%×S 滑点缓冲按 S 计，不按 P_plan 计`
- `AC4 杠杆 1/2/3：planned_risk 相同，只改变 margin_required`
- `AC4 超过 3x：拒绝`
- `AC4 现货不能加杠杆：leverage 2 拒绝`
- `AC4 现货不能做空：short_not_supported`
- `AC4 永续做空路径：止损在计划价上方时正常反算`
- `AC4 单笔风险默认 0.5%×E，硬上限 1%×E`
- `AC4 total_risk_remaining 按 1.5%×E 封顶，避免调用方超额`
- `AC4 零预算/零额度按对应原因拒绝`
- `AC4 同一输入两次调用逐字节一致`
- `AC4 拒绝明细不携带价格/数量原文`

### PM 追加口径

- 输入拒绝证明：`AC1 止损距离硬上限：P=100/S=98.99 的 1.01% 直接拒绝，且不缩量放行` + `AC1 拒绝的唯一变量是距离：同一请求把 S 从 98.99 改为 99 即通过`；两条都断言 `'quantity' in result === false`。
- 顺序证明：`AC1 距离校验先于预算与取整` + `AC1 距离校验先于 tick 取整/合约完整性`。

## 8. 运行命令与证据

在 `apps/desktop` 目录执行：

```sh
npm run typecheck
npm run build
npm test
npm run scan:trade
```

| 命令 | 结果 | 证据 |
| :-- | :-- | :-- |
| `npm run typecheck` | exit 0 | `output/issue-37/typecheck.txt` |
| `npm run build` | exit 0（tsc + esbuild + 静态资源） | `output/issue-37/build.txt` |
| `npm test` | exit 0；225 tests / 225 pass / 0 fail / 0 skipped；`scan:ipc` / `scan:storage` / `scan:trade` 均 0 违规 | `output/issue-37/npm-test.txt` |
| `npm run scan:trade` | 42 个目标（21 源 + 21 产物），0 违规 | `output/issue-37/scan-trade.txt` |
| 固定样本复算 | 见下方；`STOP_98_99` 为 `has_quantity=false` | `output/issue-37/sizing-recompute.txt` |

固定样本复算摘录（完整输出见日志）：

```text
SPOT_FIXED quantity=38.52000000 per_unit_loss=1.29800000 planned_risk=49.99896000
PERP_FIXED quantity=3.00000000 base_quantity=0.30000000 planned_risk=0.39540000
LEVERAGE 1/2/3 planned_risk=0.39540000 margin_required=30/15/10
FUNDING_HOLD 8/24/72 settlements=2/4/10
STOP_98_99 ok=false reason_code=risk_stop_too_wide has_quantity=false
```

## 9. NOT VERIFIED / 本版不做

- **未连接 OKX 实盘/虚拟盘**：没有真实费率、资金费、合约面值、tick/lot/min 数据；所有测试均为合成输入，不宣称任何交易所参数已核实。
- **未接入 #34**：`equity` / `total_risk_remaining` 由调用方按 §5.1 计算后传入；本模块不计算 E、不读 `risk_state`、不做日/周停机。
- **未接入 #42**：`max_holding_hours` 由调用方显式传入；本模块不实现 24h/72h 自动退出，也不验证持有期是否真的被遵守。
- **未验证 OKX 资金费时间戳边界**：结算次数用 `floor(H/I)+1` 的保守预算口径，不是交易所实际扣费时刻模拟；8h 间隔的边界（恰好落在结算时刻）未与 OKX 逐笔对账。
- **未验证真实下单单位**：假设永续 `lot_size` / `min_qty` / `max_quantity` 以张为单位、`contract_value` 为每张标的数量；若某交易所/产品用名义额或不同单位，需显式适配后再用。
- **未验证费率上限/负费率/极端资金费率**：只要求费率可解析且非负；超出常规范围的费率会通过巨大的每单位亏损自然压到不交易，但没有单独的“费率异常”原因码。
- **未验证现货可用余额的交易所实际扣费顺序**：本模块对现货可用余额预留双边费用，偏保守；实际 OKX 现货买入可能从收到的基础币扣费，需在接入 transport 时复核。
- **未实现 UI / IPC / 订单意图 / 保护单 / 对账**：本票只交纯函数与单测。
- **PR 未合并**：按任务要求面向 `main`，不合并。

## 10. 已裁决（ArchBot 2026-12-07）

本节十二条口径**全部已裁决，没有悬空项**。#40（保护与对账）的 spec 可以直接按本节实现，
不必再回头追问尺寸口径；若与本节冲突，以本节为准。

- **裁决人 / 日期**：ArchBot，2026-12-07。
- **源文档行号**：`交易策略与产品方案.md` 的行号指向该文件当前版本（未被本票修改）。契约
  `docs/architecture/t2-execution-contract.md` 的行号会随 PR #141 合并位移，故本节按**章节号**
  引用（§9.2、§9.2.1、§10.1）。
- **契约配套**：PR #141（head `9abca83`）给契约 §9.2 补了 `risk_stop_direction_invalid`、
  `risk_leverage_unsupported`、`risk_user_limit`、`instrument_incomplete` 四个尺寸入口领域码，
  并新增 §9.2.1 写明「调用方参数形态错误走参数层码 `trade_invalid_argument`，不进 §9.2 领域码表；
  不得再出现 `invalid_request` 这类同义新拼写」。**合并顺序：先合 #141（码表），再合 #138（实现）**。
- **本票实现**：本 PR（#138）已按下列裁决实现；§5 是推导过程，本节是**结论**，两者若有出入以本节为准。

### 10.1 歧义 1：双边吃单费分别作用在哪个价格上 —— 已裁决：读法 A

- **读法 A（已裁决采用）**：入场费按 `P_plan` 计、退出费按 `S` 计，即 `P×f + S×f`。
  （源：`交易策略与产品方案.md:102` 的「双边吃单费」与「止损滑点缓冲 `0.1% × S`」这半句）
- **读法 B**：双边都按 `P_plan` 计，即 `P×f + P×f`。（源：同上；原文只写「双边吃单费」，
  未逐项指定计价基准）
- **裁决理由**：退出发生在结构止损 `S`，同一句的滑点缓冲也明确按 `S` 计；契约 §10.1 同样冻结
  「止损滑点缓冲 `0.1%×S`」，用 `S` 作为退出参考价更自洽。按 `P_plan` 计等于用一个从未成交过的
  价格给退出定价。
- **若当初选 B 会差在**：`P=100, S=99, f=0.1%` 时退出费从 `0.099` 变 `0.1`，每单位亏损从 `1.298`
  变 `1.299`；固定样本 38.52 单位上 `planned_risk` 差 `0.03852 USDT`（约 0.077%）。

### 10.2 歧义 2：止损滑点缓冲 `0.1% × S` 是「每单位价格量」还是「名义额比例」 —— 已裁决：读法 A

- **读法 A（已裁决采用）**：每单位标的的 USDT 价格量 = `S × 0.1%`，直接加到每单位亏损。
  （源：`交易策略与产品方案.md:102` 的「止损滑点缓冲 `0.1% × S`」这半句）
- **读法 B**：按入场名义额比例 `P_plan × 数量 × 0.1%`，折成每单位就是 `P_plan × 0.1%`。
  （源：同上；原文把它列在「每单位标的的计划亏损」括号内，未说明是否先乘名义额）
- **裁决理由**：原文明确乘 `S` 而不是 `P_plan`，读成 `P_plan` 名义额比例会**改写源表达式本身**；
  它与「价差、双边吃单费」并列构成「每单位标的的计划亏损」；契约 §10.1 同口径。
- **若当初选 B 会差在**：`P=100, S=99` 时每单位缓冲从 `0.099` 变 `0.1`，差 `0.001`；固定样本
  38.52 单位上 `planned_risk` 差 `0.03852 USDT`。

### 10.3 歧义 3：永续资金费缓冲的最长持有期取多少 —— 已裁决：读法 A

- **读法 A（已裁决采用）**：由调用方显式传 `max_holding_hours`；永续缺该字段直接
  `instrument_incomplete`，不替调用方猜策略版本。（源：`交易策略与产品方案.md:102` 的
  「资金费按最长持有期内可能的结算次数预留」这半句）
- **读法 B**：写死 v0.1 的 `24 小时`，或写死 v0.2 的 `72 小时`。（源：`交易策略与产品方案.md:113`
  的 v0.1「首笔成交满 `24 小时` 市价退剩余仓位」；`:122` 的 v0.2「首笔成交满 `72 小时`」；
  `:308` 明确「v0.1 最长持有 24 小时，v0.2 最长 72 小时」）
- **裁决理由**：同一套 sizing 要服务 v0.1 与 v0.2，而 #42 才实现自动退出时限；`:308` 已把两个
  版本的最长持有期写成不同值，写死任一个都会对另一版本错配。调用方显式传参 = fail closed，
  也符合「不可核实即拒」的通用口径。
- **若当初选 B（写死 24h）会差在**：v0.2 的 72h 在 8h 结算间隔下按本票的保守端点计数会预留
  `floor(24/8)+1=4` 次而非 `floor(72/8)+1=10` 次，资金费缓冲少 6 次；以单次费率 0.01%、
  名义 30 USDT 为例，少预留 `30×0.0001×6 = 0.018 USDT`。若写死 72h，v0.1 会多预留 6 次，
  保守但会让 v0.1 数量偏小。

### 10.4 歧义 4：perp 的「折成标的数量」发生在哪一步 —— 已裁决：读法 A

- **读法 A（已裁决采用）**：`quantity` / `lot_size` / `min_qty` / `max_quantity` 统一用**订单单位**
  （永续为张数）；每张先按 `contract_value` 折成标的数量，再算名义额、保证金、费用与风险，
  最后按 lot（张）向下取整。（源：`交易策略与产品方案.md:102` 的「USDT 永续先按合约面值折成标的数量，
  预算检查逐仓保证金与费用」这半句）
- **读法 B**：先把 `quantity` 定义成标的数量，按标的数量算保证金/风险，最后再折成张数下单。
  （源：同上；原文「先按合约面值折成标的数量」也可读成先得到标的数量）
- **裁决理由**：交易单位、最小量、保证金倍数都定义在**订单单位**上；反过来先算标的数量会多一次
  取整，可能产出小于 1 张的不可下单量。`base_quantity` 单独给出，标的数量仍然可查。
- **若当初选 B 会差在**：API 口径与转换位置都变——上述请求若用「0.3 base」定义 quantity，
  它等价于 3 张；`quantity` 输出会从 `3 张` 变成 `0.3 base`，且所有数量预算与 min/max 限额需在
  末尾额外换算一次，可能因二次取整产生小于 1 张的不可下单量。

### 10.5 额外裁决 1：资金费结算次数取 `floor(H/I)+1` 还是 `ceil(H/I)` —— 已裁决：`floor(H/I)+1`

- **读法 A（已裁决采用）**：`n = floor(max_holding_hours / interval_hours) + 1`，时长恰好等于间隔时
  按「可能结算」保守计入边界结算。（源：`交易策略与产品方案.md:102` 的「资金费按最长持有期内可能的
  结算次数预留」这半句；原文未定义边界含不含端点）
- **读法 B**：`n = ceil(max_holding_hours / interval_hours)`，不额外计入端点。
- **裁决理由**：`floor+1` 是保守侧，多预留一次结算只会让数量偏小，不会低估风险预算；与
  §5.1 的「不可核实即保守」一致。
- **若当初选 B 会差在**：8h/8h 取 1 次而非 2 次；24h/8h 取 3 次而非 4 次，少预留 33%；
  按 `P=100`、每张 `contract_value=0.1`、单次 0.01% 计，每张资金费缓冲少 `100×0.0001×0.1=0.001`，
  3 张样本上 `planned_risk` 少 `0.003 USDT`。

### 10.6 额外裁决 2：永续的子预算与可用余额按什么口径占 —— 已裁决：1x 保证金 + 双边费用 + funding 预留

- **读法 A（已裁决采用）**：数量上限一律按**保守 1x 保证金**加双边费用与 funding 预留计算
  （`budget_margin_per_unit`），`margin_per_unit` / `margin_required` 只按实际杠杆展示。
  （源：`交易策略与产品方案.md:69`「杠杆不能扩大用户设定的亏损预算」；`:102`「预算检查逐仓保证金与费用」）
- **读法 B**：按实际杠杆（2x/3x）的保证金计算预算占用，杠杆越高可开数量越多。
- **裁决理由**：`:69` 与 `:272`「杠杆不改变亏损额度」直接排除了读法 B；用实际杠杆算预算会让
  2x/3x 放大本单风险量，与「杠杆不得扩大风险预算」冲突。
- **若当初选 B 会差在**：3x 时每张预算占用从 `10.0219` 降到约 `3.3406`（保证金部分 `10/3`），
  同一子预算下可开张数约放大 3 倍，`planned_risk` 同步放大——正是 `:69` 要禁止的效果。

### 10.7 额外裁决 3：`total_risk_remaining` 超出 `1.5%×E` 时封顶还是拒绝 —— 已裁决：封顶

- **读法 A（已裁决采用）**：实际生效值 = `min(total_risk_remaining, 1.5%×E)`，并在
  `budget_breakdown.total_risk_remaining_effective` 暴露，供审计。（源：`交易策略与产品方案.md:273`
  「现有持仓与未成交入场单预留的合计止损风险最多为 `1.5% × E`」）
- **读法 B**：直接采用调用方传入的 `total_risk_remaining`，不做上限归一化。
- **裁决理由**：封顶方向永远更安全；原文把 `1.5%×E` 写成**硬上限**，而入参语义是「尚未占用的额度」，
  两者不一致时以原文为准。生效值已暴露在 `budget_breakdown` 里，不是静默截断。
- **若当初选 B 会差在**：调用方误传 `1000`（E=10000，真实上限 150）时，本单风险上限会从
  `150` 放大到 `1000`，突破 `:273` 的硬上限。

### 10.8 额外裁决 4：`single_trade_risk_rate > 1%` 静默压到 1% 还是拒绝 —— 已裁决：拒绝

- **读法 A（已裁决采用）**：直接返回 `risk_trade_limit`，不静默压到 1%。（源：`交易策略与产品方案.md:272`
  「单笔默认计划最大亏损为 `0.5% × E`，硬上限为 `1% × E`」；`:278`「不允许提高 1% 单笔硬上限」）
- **读法 B**：把超过 1% 的配置静默压到 1% 后照常下单。
- **裁决理由**：`:278` 明确「不允许提高 1% 单笔硬上限」，静默压值会让配置错误在运行中不可见；
  fail closed 与「不可核实即拒」一致。
- **若当初选 B 会差在**：2% 配置下不会报错，而是按 1% 下单，配置层的越界意图被吞掉；
  行为差异只在拒绝与放行之间（本票返回 `risk_trade_limit`）。

### 10.9 额外裁决 5：现货做空怎么处理 —— 已裁决：`short_not_supported`

- **读法 A（已裁决采用）**：`product='spot'` 且 `side='short'` 直接拒绝 `short_not_supported`。
  （源：`交易策略与产品方案.md:76`「现货不能执行做空信号，做空必须使用已启用的永续产品」；
  `:109`「只有授权永续可做空」）
- **读法 B**：现货空头照常反算数量，由上游的产品授权检查去拦。
- **裁决理由**：尺寸模块不承担产品授权检查，但**不能为现货空头生成数量**——否则空头止损方向、
  保证金口径全是无意义的。`short_not_supported` 本身是契约 §9.2 权限/范围组既有领域码。
- **若当初选 B 会差在**：现货空头会产出一个看似可下单的数量与保证金，而它永远不该被下出去；
  拒绝码位置也从「尺寸入口」挪到「上游授权入口」，`#40` 的对账分支会少一个可预期的拒绝理由。

### 10.10 确认 1：`max_holding_hours` 是永续必填、现货忽略 —— 已裁决：确认

- **读法 A（已裁决采用）**：永续必填 `max_holding_hours`，缺失即 `instrument_incomplete`；
  现货忽略该字段。（源：`交易策略与产品方案.md:102`；持有期版本差异见 `:113` / `:122` / `:308`）
- **读法 B**：现货也要求传 `max_holding_hours`，或永续用默认值兜底。
- **裁决理由**：现货没有资金费、没有持有期时限（自动退出时限是永续的），强制现货传该字段是
  无意义的入参负担；永续用默认值兜底等于替调用方猜策略版本，与 10.3 同理。
- **若当初选 B 会差在**：现货请求会因缺一个用不上的字段被拒（行为差异是「误拒」）；
  永续默认值兜底则会在 v0.1/v0.2 之间少预留或多预留资金费——8h 间隔下 24h 与 72h 相差 6 次结算。

### 10.11 确认 2：8 位小数舍入与「先 floor 再向下取 lot」 —— 已裁决：确认

- **读法 A（已裁决采用）**：价格/数量/金额/费率对外固定 8 位小数；成本类金额（费、滑点、资金费）
  `ceil` 到 8 位，风险预算 `floor` 到 8 位；上限除法先 `floor`，最终再 `floorToLot` 向下取交易单位。
  （源：`docs/architecture/t2-execution-contract.md` §2 的「数量向下取交易单位」与 8 位小数口径）
- **读法 B**：全部用 `half_up` 四舍五入，或先取 lot 再做上限除法。
- **裁决理由**：成本向上、预算向下，保证预算/风险估算**不被舍入低估**；「先 floor 再取 lot」与契约
  §2 的数量口径一致，固定样本每个数都能用 8 位小数精确复算。
- **若当初选 B 会差在**：`half_up` 可能让实际占用比预算多半个最小刻度；先取 lot 再做上限除法会让
  最终数量在边界上多出不足一个 lot 的量，与契约 §2「向下取交易单位」冲突。

### 10.12 确认 3：`tick_size` 必填并对 `S` 做一次防御性 `roundStopPrice` —— 已裁决：确认

- **读法 A（已裁决采用）**：`tick_size` 必填（不可核实即 `instrument_incomplete`）；入参 `S` 虽已按
  tick 向不利方向取整，本模块仍用 `roundStopPrice` 再吸附一次，吸附后若超过 1% 仍拒绝。
  （源：`docs/architecture/t2-execution-contract.md` §2 的「止损按 tick 向风险更不利方向取整」与
  「交易单位/最小量/合约面值不可核实时不发单」）
- **读法 B**：信任调用方已取整，`tick_size` 只用于距离校验不再吸附，或 `tick_size` 缺失时放行。
- **裁决理由**：合规调用方的 `S` 已在外部取整，再吸附是**无操作**；未取整的调用方会被向更不利方向
  吸附，吸附后若超 1% 仍拒绝——这是「不缩窄止损」原则的兜底。`tick_size` 缺失则无法验证距离口径，
  按「不可核实即拒」处理。
- **若当初选 B 会差在**：未取整的 `S` 可能落在 tick 网格外，让距离判定与实际可下单价差一个刻度；
  `tick_size` 缺失时放行会让 `S` 的取整方向无从校验。

### 10.13 后续事项（不影响上述十二条口径）

- 1% 距离判定目前在 `sizing.ts` 里写了 `withinStopDistance(...)` 与内联 `abs > P_plan×0.01` 两遍，
  两者是 AND、取更严者，安全但有两个事实源；后续收敛为单一事实源（保留 `withinStopDistance`）。
- 尺寸入口的新增领域码进契约（PR #141）后，#40 的保护与对账分支要沿用同一套码，
  不得再出现 `invalid_request` 这类同义新拼写（契约 §9.2.1）。
- 上述两条是**实现层跟进**，不改变本节任何口径；#40 可直接按本节实现。
