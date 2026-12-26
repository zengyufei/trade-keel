/**
 * T7 账户模式只读兼容核对（REQ-T7-06 / #69）—— **领域层**。
 *
 * 本模块交付的是**只读兼容性核对与差异清单**：只读取得账户模式与产品模式的**语义值**，
 * 与首版受支持组合（`LIVE_COMPATIBILITY_RULES` 两条）逐字段比对，列出差异。
 *
 * 它**不是**「已支持实盘托管」，也**不是**「真实账户兼容已验证」：
 * live 只读从不授予新增风险（`new_risk_allowed` 恒 `false`）、不开启托管（`managed` 恒 `false`）。
 *
 * 四条硬纪律（契约 v1 §3 / §5.1）：
 *
 * 1. **语义枚举**：账户模式 / 持仓模式 / 保证金模式 / 产品类型一律语义取值，
 *    不写死交易所 wire 字符串；wire→语义的映射属真实适配器后项（需 owner 授权）。
 * 2. **两层判定**：账户级（账户模式）对账户下全部产品生效；产品级（持仓 / 保证金模式）
 *    按产品逐条判定，差异用 `scope_dim` 区分。
 * 3. **fail-closed**：缺项 / 未确认 / 信封不符 / 端口异常 ⇒ `unknown_state=true`，
 *    全部产品 `compatible=false`。
 * 4. **纯 TypeScript**：只 import 同目录相对模块，不联网、不读环境变量、不读凭证。
 */

import { type LiveConfirmation, type LiveSnapshot } from './live-sync';
import { type TradeScope } from './modes';

// ============================================================ 语义枚举

/** 账户模式（语义值）。`other` 是「已识别但不在首版支持组合内」的占位。 */
export type LiveAccountLevel = 'spot' | 'contract' | 'multi_currency_margin' | 'portfolio_margin' | 'other';

/** 持仓模式（语义值）。`unknown` 表示未取得可用取值（fail closed）。 */
export type LivePositionMode = 'net' | 'long_short' | 'unknown';

/** 保证金模式（语义值）。`unknown` 表示未取得可用取值（fail closed）。 */
export type LiveMarginMode = 'isolated' | 'cross' | 'unknown';

/** 产品类型（语义值）。 */
export type LiveProductType = 'spot' | 'swap' | 'futures' | 'option' | 'unknown';

/** 账户模式实体的全部合法取值（差异清单的 `expected` 取自这里）。 */
const ACCOUNT_LEVEL_VALUES: readonly string[] = [
  'spot',
  'contract',
  'multi_currency_margin',
  'portfolio_margin',
  'other',
];

/** 持仓模式实体的全部合法取值。 */
const POSITION_MODE_VALUES: readonly string[] = ['net', 'long_short', 'unknown'];

/** 保证金模式实体的全部合法取值。 */
const MARGIN_MODE_VALUES: readonly string[] = ['isolated', 'cross', 'unknown'];

/** 产品类型的全部合法取值。 */
const PRODUCT_TYPE_VALUES: readonly string[] = ['spot', 'swap', 'futures', 'option', 'unknown'];

// ============================================================ 实体与端口

export interface LiveAccountModeEntity {
  readonly entity_id: string;
  readonly account_level: LiveAccountLevel;
  readonly confirmation: LiveConfirmation;
}

export interface LiveProductModeEntity {
  readonly entity_id: string;
  readonly inst_id: string;
  readonly inst_type: LiveProductType;
  readonly position_mode: LivePositionMode;
  readonly margin_mode: LiveMarginMode;
  readonly confirmation: LiveConfirmation;
}

/**
 * 账户模式只读端口。
 *
 * **类型上不存在任何写方法**：没有下单 / 撤单 / 改单 / 保护写入口，
 * 也没有账户配置写入口（设置账户模式 / 持仓模式 / 保证金模式 / 账户配置）。
 */
export interface LiveAccountModeReadOnlyPort {
  readonly name: string;
  readonly writable: false;
  readAccountMode(scope: TradeScope): Promise<LiveSnapshot<LiveAccountModeEntity>>;
  readProductModes(scope: TradeScope): Promise<LiveSnapshot<LiveProductModeEntity>>;
}

/** 端口「无写方法」的类型级断言：新增任何写方法都会让它变成 `false`。 */
export type LiveAccountModePortIsWriteFree = Exclude<
  keyof LiveAccountModeReadOnlyPort,
  'name' | 'writable' | 'readAccountMode' | 'readProductModes'
> extends never
  ? true
  : false;

/** 运行时同义的只读断言（供宿主层装配端口时校验）。 */
export const LIVE_ACCOUNT_MODE_PORT_IS_WRITE_FREE: LiveAccountModePortIsWriteFree = true;

// ============================================================ 支持组合规则表

export interface LiveCompatibilityRule {
  readonly product_type: LiveProductType;
  readonly required_account_level: LiveAccountLevel;
  /** `null` = 该维度对本产品不适用（比对时跳过）。 */
  readonly required_position_mode: LivePositionMode | null;
  /** `null` = 该维度对本产品不适用（比对时跳过）。 */
  readonly required_margin_mode: LiveMarginMode | null;
}

/**
 * 首版受支持组合（契约 §3.1 逐字照抄，不增不删）：
 *
 * 1. 现货现金交易：账户模式 = 现货模式；持仓 / 保证金模式不适用。
 * 2. USDT 永续：账户模式 = 合约模式；持仓模式 = 单向净仓；保证金模式 = 逐仓。
 */
export const LIVE_COMPATIBILITY_RULES: readonly LiveCompatibilityRule[] = [
  {
    product_type: 'spot',
    required_account_level: 'spot',
    required_position_mode: null,
    required_margin_mode: null,
  },
  {
    product_type: 'swap',
    required_account_level: 'contract',
    required_position_mode: 'net',
    required_margin_mode: 'isolated',
  },
];

/**
 * 首版受支持的账户模式集合（R3）：账户级独立判定的唯一依据。
 *
 * 账户模式不在此集合内（`multi_currency_margin` / `portfolio_margin` / `other`）时，
 * **账户级不兼容独立于产品集合成立**（产品集合为空同样成立），差异只产出那一条
 * 账户级差异，不逐产品重复。
 */
export const LIVE_SUPPORTED_ACCOUNT_LEVELS: readonly LiveAccountLevel[] = ['spot', 'contract'];

/** 规则表已覆盖的产品类型（不支持的产品类型的 `expected` 取自这里）。 */
const SUPPORTED_PRODUCT_TYPES: readonly string[] = LIVE_COMPATIBILITY_RULES.map(
  rule => rule.product_type,
);

// ============================================================ 差异与结论
export type LiveCompatibilityDifferenceKind =
  | 'missing'
  | 'unexpected'
  | 'unconfirmed'
  | 'unsupported_product';

export interface LiveCompatibilityDifference {
  readonly scope_dim: 'account' | 'product';
  readonly inst_id: string | null;
  /**
   * 差异所属的**兼容性维度**。
   *
   * - `account_level`：账户模式维度（含「规则表未覆盖该产品类型 ⇒ 无法给出账户模式要求」）；
   * - `position_mode` / `margin_mode`：产品级维度。
   *
   * 规则为 `null`（不适用）的维度不产生差异。
   */
  readonly field: 'account_level' | 'position_mode' | 'margin_mode';
  readonly actual: string | null;
  readonly expected: readonly string[];
  readonly kind: LiveCompatibilityDifferenceKind;
}

/** 对外原因码：只用既有码集合 + 本票新增的**审计**语义码（不是 `TradeErrorCode`）。 */
export type LiveAccountModeReasonCode = 'unknown_state_reconcile_required' | 'account_mode_incompatible';

export interface LiveProductCompatibility {
  readonly inst_id: string;
  readonly inst_type: LiveProductType;
  readonly compatible: boolean;
  readonly reason_code: LiveAccountModeReasonCode | null;
}

export interface LiveAccountModeCompatibilityReport {
  readonly mode: string;
  readonly account_id: string;
  /** 账户级与全部产品均兼容才为真。 */
  readonly compatible: boolean;
  readonly account_level: LiveAccountLevel | null;
  readonly products: readonly LiveProductCompatibility[];
  readonly differences: readonly LiveCompatibilityDifference[];
  readonly unknown_state: boolean;
  /** live 只读从不授予新增风险（字面量）。 */
  readonly new_risk_allowed: false;
  /** 不开启托管（字面量）。 */
  readonly managed: false;
}

// ============================================================ 取值校验

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function accountLevelOf(value: unknown): LiveAccountLevel | null {
  return typeof value === 'string' && (ACCOUNT_LEVEL_VALUES as readonly string[]).includes(value)
    ? (value as LiveAccountLevel)
    : null;
}

function positionModeOf(value: unknown): LivePositionMode | null {
  return typeof value === 'string' && (POSITION_MODE_VALUES as readonly string[]).includes(value)
    ? (value as LivePositionMode)
    : null;
}

function marginModeOf(value: unknown): LiveMarginMode | null {
  return typeof value === 'string' && (MARGIN_MODE_VALUES as readonly string[]).includes(value)
    ? (value as LiveMarginMode)
    : null;
}

function productTypeOf(value: unknown): LiveProductType | null {
  return typeof value === 'string' && (PRODUCT_TYPE_VALUES as readonly string[]).includes(value)
    ? (value as LiveProductType)
    : null;
}

// ============================================================ 信封校验

/**
 * 信封 scope 校验（契约 §3.3 强制内建）。
 *
 * 端口返回的 `mode` / `account_id` 必须与请求 scope 一致；任一不符即判**信封不符**
 * ⇒ fail closed（`unknown_state=true`、全部产品拒）。
 *
 * 读失败（快照为 `null`）不属信封不符：由未知路径处理。
 */
export function detectAccountModeEnvelopeMismatch(
  scope: TradeScope,
  account: LiveSnapshot<LiveAccountModeEntity> | null,
  products: LiveSnapshot<LiveProductModeEntity> | null,
): boolean {
  if (account !== null) {
    if (account.mode !== scope.mode || account.account_id !== scope.account_id) return true;
  }
  if (products !== null) {
    if (products.mode !== scope.mode || products.account_id !== scope.account_id) return true;
  }
  return false;
}

// ============================================================ 判定

/** 未确认的产品实体记在哪个维度上：持仓 > 保证金 > 账户模式。 */
function unconfirmedDimension(
  rule: LiveCompatibilityRule,
): { readonly field: LiveCompatibilityDifference['field']; readonly expected: readonly string[] } {
  if (rule.required_position_mode !== null) {
    return { field: 'position_mode', expected: [rule.required_position_mode] };
  }
  if (rule.required_margin_mode !== null) {
    return { field: 'margin_mode', expected: [rule.required_margin_mode] };
  }
  return { field: 'account_level', expected: [rule.required_account_level] };
}

/**
 * 账户模式只读兼容核对（契约 §5.1 判定规则）。
 *
 * 判定顺序（fail-closed）：
 * 1. **信封校验**：`mode` / `account_id` 与 scope 不符 ⇒ `unknown_state=true`、
 *    全部产品 `compatible=false`、差异 `kind='missing'`；
 * 2. **账户级取值**：取账户快照中首个 `confirmation==='confirmed'` 的实体；
 *    缺项 ⇒ `kind='missing'`、未确认 ⇒ `kind='unconfirmed'`（均 ⇒ 全部产品拒）；
 * 2b. **账户级独立判定（R3）**：账户模式 ∉ `LIVE_SUPPORTED_ACCOUNT_LEVELS` ⇒ 账户级不兼容，
 *    产出**恰好一条**账户级差异（`inst_id=null`、`expected=['spot','contract']`），
 *    该结论**独立于产品集合是否为空**；
 * 3. **产品级**：按 `inst_type` 查规则表；无规则 ⇒ `kind='unsupported_product'`；
 *    有规则 ⇒ 逐字段比对（规则为 `null` 的字段跳过），任一不符 ⇒ `kind='unexpected'`。
 *
 * 账户级判定对账户下**全部产品**生效：任一产品的账户模式要求与实际账户模式不符 ⇒
 * 该账户下全部产品 `compatible=false`（契约 §3.2 裁定 2）。
 *
 * 差异清单**不折叠、不丢弃**：每个不符字段一条。
 */
export function evaluateAccountModeCompatibility(input: {
  readonly scope: TradeScope;
  readonly account: LiveSnapshot<LiveAccountModeEntity> | null;
  readonly products: LiveSnapshot<LiveProductModeEntity> | null;
  /** 信封校验失败标记（主进程层显式传入；本函数另行自查，不依赖调用方）。 */
  readonly scope_mismatch?: boolean;
}): LiveAccountModeCompatibilityReport {
  const scope = input.scope;
  const accountEntities = input.account === null ? [] : input.account.entities;
  const productEntities = input.products === null ? [] : input.products.entities;
  const envelopeMismatch =
    input.scope_mismatch === true ||
    detectAccountModeEnvelopeMismatch(scope, input.account, input.products);

  // ---- 1. 信封不符：整体未知，全部产品拒 ----
  if (envelopeMismatch) {
    const differences: LiveCompatibilityDifference[] = [
      {
        scope_dim: 'account',
        inst_id: null,
        field: 'account_level',
        actual: null,
        expected: [],
        kind: 'missing',
      },
    ];
    for (const entity of productEntities) {
      differences.push({
        scope_dim: 'product',
        inst_id: textOrNull(entity.inst_id),
        field: 'account_level',
        actual: null,
        expected: [],
        kind: 'missing',
      });
    }
    return {
      mode: scope.mode,
      account_id: scope.account_id,
      compatible: false,
      account_level: null,
      products: productEntities.map(entity => ({
        inst_id: textOrNull(entity.inst_id) ?? '',
        inst_type: productTypeOf(entity.inst_type) ?? 'unknown',
        compatible: false,
        reason_code: 'unknown_state_reconcile_required',
      })),
      differences,
      unknown_state: true,
      new_risk_allowed: false,
      managed: false,
    };
  }

  const differences: LiveCompatibilityDifference[] = [];

  // ---- 2. 账户级：首个已确认实体 ----
  let accountLevel: LiveAccountLevel | null = null;
  for (const entity of accountEntities) {
    if (entity.confirmation !== 'confirmed') {
      differences.push({
        scope_dim: 'account',
        inst_id: null,
        field: 'account_level',
        actual: null,
        expected: ACCOUNT_LEVEL_VALUES,
        kind: 'unconfirmed',
      });
      continue;
    }
    const level = accountLevelOf(entity.account_level);
    if (level === null) {
      differences.push({
        scope_dim: 'account',
        inst_id: null,
        field: 'account_level',
        actual: null,
        expected: ACCOUNT_LEVEL_VALUES,
        kind: 'missing',
      });
      continue;
    }
    if (accountLevel === null) accountLevel = level;
  }
  if (accountEntities.length === 0) {
    differences.push({
      scope_dim: 'account',
      inst_id: null,
      field: 'account_level',
      actual: null,
      expected: ACCOUNT_LEVEL_VALUES,
      kind: 'missing',
    });
  }

  // ---- 2b. 账户级独立判定（R3，先于产品级） ----
  // 账户模式是否属受支持集合，是**账户级独立判定**：不依赖产品集合是否非空
  // （产品集合为空时同样成立，契约 §3.1 R3）。
  const accountLevelSupported =
    accountLevel !== null && LIVE_SUPPORTED_ACCOUNT_LEVELS.includes(accountLevel);
  /** 账户级判定对全部产品生效：账户级不兼容 ⇒ 全部产品不兼容。 */
  let accountVerdictCompatible = true;
  if (accountLevel !== null && !accountLevelSupported) {
    // 账户级差异**只产出这一条**（inst_id 为空），不逐产品重复生成
    // `field='account_level'` 的差异。
    differences.push({
      scope_dim: 'account',
      inst_id: null,
      field: 'account_level',
      actual: accountLevel,
      expected: LIVE_SUPPORTED_ACCOUNT_LEVELS,
      kind: 'unexpected',
    });
    accountVerdictCompatible = false;
  }

  // ---- 3. 产品级：逐产品比对 ----
  const productResults: LiveProductCompatibility[] = [];

  for (const entity of productEntities) {
    const instId = textOrNull(entity.inst_id);
    const instType = productTypeOf(entity.inst_type);
    const rule =
      instType === null
        ? undefined
        : LIVE_COMPATIBILITY_RULES.find(item => item.product_type === instType);
    const local: LiveCompatibilityDifference[] = [];
    let productRejected = false;

    if (instId === null) {
      local.push({
        scope_dim: 'product',
        inst_id: null,
        field: 'account_level',
        actual: null,
        expected: [],
        kind: 'missing',
      });
      productRejected = true;
    }
    if (instType === null) {
      local.push({
        scope_dim: 'product',
        inst_id: instId,
        field: 'account_level',
        actual: null,
        expected: PRODUCT_TYPE_VALUES,
        kind: 'missing',
      });
      productRejected = true;
    } else if (rule === undefined) {
      local.push({
        scope_dim: 'product',
        inst_id: instId,
        field: 'account_level',
        actual: null,
        expected: SUPPORTED_PRODUCT_TYPES,
        kind: 'unsupported_product',
      });
      productRejected = true;
    }

    if (rule !== undefined) {
      if (entity.confirmation !== 'confirmed') {
        const dimension = unconfirmedDimension(rule);
        local.push({
          scope_dim: 'product',
          inst_id: instId,
          field: dimension.field,
          actual: null,
          expected: dimension.expected,
          kind: 'unconfirmed',
        });
        productRejected = true;
      } else {
        const positionRequired = rule.required_position_mode;
        const marginRequired = rule.required_margin_mode;
        // 规则为 `null` 的维度不比对（不适用 ⇒ 不产生差异）。
        const positionValue =
          positionRequired === null ? null : positionModeOf(entity.position_mode);
        const marginValue = marginRequired === null ? null : marginModeOf(entity.margin_mode);
        if (positionRequired !== null && positionValue === null) {
          local.push({
            scope_dim: 'product',
            inst_id: instId,
            field: 'position_mode',
            actual: null,
            expected: [positionRequired],
            kind: 'missing',
          });
          productRejected = true;
        }
        if (marginRequired !== null && marginValue === null) {
          local.push({
            scope_dim: 'product',
            inst_id: instId,
            field: 'margin_mode',
            actual: null,
            expected: [marginRequired],
            kind: 'missing',
          });
          productRejected = true;
        }
        // 账户模式比对（账户级差异带 `inst_id`，便于定位到产品）。
        // 账户级独立判定已判不兼容时不再逐产品重复该维度差异。
        if (
          accountLevel !== null &&
          accountLevelSupported &&
          accountLevel !== rule.required_account_level
        ) {
          local.push({
            scope_dim: 'account',
            inst_id: instId,
            field: 'account_level',
            actual: accountLevel,
            expected: [rule.required_account_level],
            kind: 'unexpected',
          });
          accountVerdictCompatible = false;
          productRejected = true;
        }
        if (
          positionRequired !== null &&
          positionValue !== null &&
          positionValue !== positionRequired
        ) {
          local.push({
            scope_dim: 'product',
            inst_id: instId,
            field: 'position_mode',
            actual: positionValue,
            expected: [positionRequired],
            kind: 'unexpected',
          });
          productRejected = true;
        }
        if (marginRequired !== null && marginValue !== null && marginValue !== marginRequired) {
          local.push({
            scope_dim: 'product',
            inst_id: instId,
            field: 'margin_mode',
            actual: marginValue,
            expected: [marginRequired],
            kind: 'unexpected',
          });
          productRejected = true;
        }
      }
    }

    for (const difference of local) differences.push(difference);
    productResults.push({
      inst_id: instId ?? '',
      inst_type: instType ?? 'unknown',
      compatible: !productRejected,
      reason_code: productRejected ? 'account_mode_incompatible' : null,
    });
  }

  // ---- 4. 汇总结论（fail-closed 优先） ----
  const unknownState = differences.some(
    difference => difference.kind === 'missing' || difference.kind === 'unconfirmed',
  );
  const products: LiveProductCompatibility[] = productResults.map(product => {
    if (unknownState) {
      return {
        inst_id: product.inst_id,
        inst_type: product.inst_type,
        compatible: false,
        reason_code: 'unknown_state_reconcile_required',
      };
    }
    if (!accountVerdictCompatible) {
      // 账户级不兼容对全部产品生效。
      return {
        inst_id: product.inst_id,
        inst_type: product.inst_type,
        compatible: false,
        reason_code: 'account_mode_incompatible',
      };
    }
    return product;
  });

  const compatible = !unknownState && accountVerdictCompatible && products.every(p => p.compatible);

  return {
    mode: scope.mode,
    account_id: scope.account_id,
    compatible,
    account_level: accountLevel,
    products,
    differences,
    unknown_state: unknownState,
    new_risk_allowed: false,
    managed: false,
  };
}
