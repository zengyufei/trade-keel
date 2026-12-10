/**
 * T2 交易领域的稳定错误码。
 *
 * 与 `src/storage/errors.ts` 的 `StorageError` 分层：
 * - `StorageError` 描述**存储层**故障（打开失败、迁移失败、敏感值拦截…）；
 * - `TradeError` 描述**领域**故障（口径非法、命名空间越界、标的参数不完整…）。
 *
 * 错误消息只描述「哪个字段 / 哪个模式」，**不回显原值**：
 * `account_id`、价格、数量都可能是被误粘进来的凭证或路径。
 */

export type TradeErrorCode =
  | 'product_unauthorized'
  | 'whitelist_denied'
  | 'short_not_supported'
  /** 入参不满足领域约束（枚举取值、缺字段、重复标识…）。 */
  | 'trade_invalid_argument'
  /** 十进制字面量非法或超出标度。 */
  | 'trade_invalid_decimal'
  /** 未知交易模式。 */
  | 'trade_invalid_mode'
  /** `account_id` 不是逻辑标识形态（疑似密钥 / UID 明文 / 路径）。 */
  | 'trade_invalid_account_id'
  /** 跨模式 / 跨账户读写（命名空间越界）。 */
  | 'trade_scope_violation'
  /** 标的参数不完整：交易单位 / 最小量 / 最小价格变动不可核实时不发单（契约 §2）。 */
  | 'trade_instrument_incomplete'
  /** 数量低于最小交易量（对齐契约原因码 `risk_below_min_qty`）。 */
  | 'trade_below_min_qty'
  /** 部分成交计划与订单数量不一致。 */
  | 'trade_fill_plan_mismatch'
  /** reduce-only / 现货仅卖归属可卖数量的执行保护被触发。 */
  | 'trade_reduce_only_violation'
  /** 实体存在但当前状态不允许该操作（撤销已成交委托、重复平仓…）。 */
  | 'trade_state_conflict'
  /** 持仓归属或同币互斥冲突（手动单并入策略仓、已有非手动持仓…）。 */
  | 'trade_position_conflict'
  /** 实体不存在。 */
  | 'trade_entity_not_found'
  /** 标识重复（本作用域内）。 */
  | 'trade_duplicate_id'
  /** 本阶段该模式不可执行（只允许 sandbox 本地模拟）。 */
  | 'trade_mode_not_executable'
  /** 交易所通道未启用（沙盘路径不应触发，仅用于兜底断言）。 */
  | 'trade_transport_disabled';

export interface TradeErrorDetail {
  readonly [key: string]: string | number | boolean;
}

export class TradeError extends Error {
  readonly code: TradeErrorCode;
  readonly detail: TradeErrorDetail;

  constructor(code: TradeErrorCode, message: string, detail: TradeErrorDetail = {}) {
    super(message);
    this.name = 'TradeError';
    this.code = code;
    this.detail = detail;
  }
}

export function isTradeError(value: unknown): value is TradeError {
  return value instanceof TradeError;
}
