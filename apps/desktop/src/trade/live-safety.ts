/**
 * T7 人工急停 / 解除与保护只读呈现（REQ-T7-04 / #67）—— **领域层**。
 *
 * 本模块交付的是「只读模式下的安全演练与闸门就绪件」，不是托管、不是自动交易、
 * 也不是生产级急停入口（生产入口与恢复策略归 #74 / #224）。它只做三件事：
 *
 * 1. **闸门切换**：在 `TradingArmGate` 上做 `disengage` / `reengage`。急停后新增风险
 *    （`increase_risk`）一律被拒；只减风险动作（`reduce_risk` / `cancel` /
 *    `protection_maintenance` / `reconcile`）不受影响。
 * 2. **保护只读呈现**：交易所侧既有保护单**只读**展示，端口类型上没有任何写方法；
 *    本模块不撤销、不修改任何保护。
 * 3. **fail-closed 的解除**：状态未知或保护有缺口时解除被拒，闸门保持 disarmed。
 *
 * 三条硬纪律：
 *
 * - **纯 TypeScript**：只 import 同目录相对模块，不联网、不读环境变量、不读凭证
 *   （受既有 `scripts/scan-trade-boundary.mjs` 静态锁定）。
 * - **不落库**：本模块不写任何行（审计编排在主进程层，见 `src/main/live-safety-service.ts`）。
 * - **`new_risk_allowed` 只来自 `evaluateRiskGate`**：`RecoveryReport.new_risk_allowed`
 *   恒为 `false`，拿它当闸门结论会掩盖「已解除」这一事实，因此禁止使用。
 */

import { Decimal } from './decimal';
import { TradeError } from './errors';
import type { LiveSnapshot } from './live-sync';
import { makeScope, scopeEquals, type TradeScope } from './modes';
import {
  evaluateRiskGate,
  TradingArmGate,
  type RecoveryGateReasonCode,
  type RecoveryReport,
} from './recovery';

// ============================================================ 急停与保护类型

/** 人工闸门切换的两个方向。 */
export type HaltToggle = 'disengage' | 'reengage';

/** 保护单类型（与契约 §7 冻结的三种保护类型同义，本模块独立声明、不复用 #65 类型）。 */
export type LiveProtectionKind = 'stop_loss' | 'take_profit' | 'trailing_stop';

/** 保护单状态：`live` 为交易所侧在挂；`unconfirmed` 表示未取得确认。 */
export type LiveProtectionState = 'live' | 'triggered' | 'canceled' | 'unconfirmed';

/**
 * 交易所侧保护单的**只读**表示。
 *
 * 价格 / 数量一律十进制字符串（契约 §2），不得用 `number` / `bigint`。
 */
export interface LiveProtectionOrder {
  readonly entity_id: string;
  readonly protection_id: string;
  readonly position_id: string;
  readonly instId: string;
  readonly kind: LiveProtectionKind;
  readonly trigger_price: string;
  readonly quantity: string;
  readonly state: LiveProtectionState;
  readonly updated_at: string;
  readonly confirmation: 'confirmed' | 'unconfirmed';
}

/**
 * 保护单只读端口。
 *
 * **类型上不存在任何写方法**：没有下单 / 撤单 / 改单 / 保护写入口。
 * 这是「急停后保护仍保留」在类型层面的保证：本模块根本拿不到写能力。
 */
export interface LiveProtectionReadOnlyPort {
  readonly name: string;
  readonly writable: false;
  queryProtectionOrders(scope: TradeScope): Promise<LiveSnapshot<LiveProtectionOrder>>;
}

/** 端口「无写方法」的类型级断言：新增任何写方法都会让它变成 `false`。 */
export type LiveProtectionPortIsWriteFree = Exclude<
  keyof LiveProtectionReadOnlyPort,
  'name' | 'writable' | 'queryProtectionOrders'
> extends never
  ? true
  : false;

/** 运行时同义的只读断言（供宿主层装配端口时校验）。 */
export const LIVE_PROTECTION_PORT_IS_WRITE_FREE: LiveProtectionPortIsWriteFree = true;

// ============================================================ 闸门快照

/** 一次闸门判定的完整快照（只读，不触发状态变更）。 */
export interface LiveHaltSnapshot {
  readonly mode: string;
  readonly account_id: string;
  readonly armed: boolean;
  /** `halted` 只是 `!armed` 的等价表达，不是新的停机语义。 */
  readonly halted: boolean;
  /** **只来自** `evaluateRiskGate(report, 'increase_risk', armed)`。 */
  readonly new_risk_allowed: boolean;
  readonly new_risk_reason_code: RecoveryGateReasonCode | null;
  readonly protection_orders: readonly LiveProtectionOrder[];
  /** 保护结论为 `confirmed` 才为真；`unconfirmed` / `unread` 一律 false（fail-closed）。 */
  readonly protection_confirmed: boolean;
}

/** 切换结果：成功带快照；失败带既有原因码并保持 disarmed。 */
export type LiveHaltResult =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly snapshot: LiveHaltSnapshot;
    }
  | {
      readonly ok: false;
      readonly reason_code: 'unknown_state_reconcile_required' | 'protection_unconfirmed';
      readonly snapshot: LiveHaltSnapshot;
    };

/**
 * 保护快照的读取结论（R2）：`unread` 表示端口失败 / 返回未知，必须按未确认
 * fail-closed 处理，不得当成「没有保护单但一切正常」。
 */
export type LiveProtectionStatus = 'confirmed' | 'unconfirmed' | 'unread';

/** 保护快照报告：结论与只读保护单一起交给闸门判定。 */
export interface LiveProtectionReport {
  readonly status: LiveProtectionStatus;
  readonly orders: readonly LiveProtectionOrder[];
}

/** 急停 / 解除的纯评估结果：审计成功后才允许 `commit` 落到闸门。 */
export interface LiveHaltProposal {
  /** `result.snapshot` 反映**切换前**的 armed。 */
  readonly result: LiveHaltResult;
  /** 审计成功后应置的 armed；`result.ok:false` 时等于当前 armed。 */
  readonly next_armed: boolean;
}

// ============================================================ 急停控制

/**
 * 人工急停控制（R2 拆分：纯评估 + 审计后提交）。
 *
 * - `snapshot` **只读**：不改 gate 状态；
 * - `propose` **纯评估**：算出切换结论与 `next_armed`，不改 gate；
 * - `commit` 只置 `armed = next_armed`，调用方必须**先确认审计已成功写入**；
 * - `disengage` 幂等：已 disarmed 时 `changed:false`，恒 `ok:true`；
 * - `reengage` **fail-closed**：状态未知、保护未读 / 未确认或保护有缺口时拒绝，
 *   且**不 arm**。
 */
export class LiveHaltControl {
  readonly scope: TradeScope;
  private readonly gate: TradingArmGate;

  constructor(scope: TradeScope, gate?: TradingArmGate) {
    this.scope = makeScope(scope.mode, scope.account_id);
    this.gate = gate ?? new TradingArmGate(this.scope);
    if (gate !== undefined && !scopeEquals(gate.scope, this.scope)) {
      throw new TradeError('trade_scope_violation', '急停闸门与命名空间不一致', {
        expected_mode: this.scope.mode,
        actual_mode: gate.scope.mode,
      });
    }
  }

  /** 当前是否 armed（新进程默认 disarmed，fail-closed）。 */
  get armed(): boolean {
    return this.gate.isArmed;
  }

  /**
   * 只读快照：不改变闸门状态。
   *
   * 判定顺序（R2 收紧 fail-closed）：未 armed → `risk_trading_disarmed`；armed 但
   * 保护未确认（含 `unread`）→ `protection_unconfirmed`；否则取 `evaluateRiskGate`。
   */
  snapshot(
    report: RecoveryReport,
    protection: LiveProtectionReport,
  ): LiveHaltSnapshot {
    this.assertReport(report);
    assertProtectionReport(protection);
    const orders: readonly LiveProtectionOrder[] = protection.orders.map(order => ({ ...order }));
    const armed = this.gate.isArmed;
    const protectionConfirmed = protection.status === 'confirmed';
    let newRiskAllowed = false;
    let reasonCode: RecoveryGateReasonCode | null;
    if (!armed) {
      reasonCode = 'risk_trading_disarmed';
    } else if (!protectionConfirmed) {
      reasonCode = 'protection_unconfirmed';
    } else {
      const decision = evaluateRiskGate(report, 'increase_risk', armed);
      newRiskAllowed = decision.allowed;
      reasonCode = decision.reason_code;
    }
    return {
      mode: this.scope.mode,
      account_id: this.scope.account_id,
      armed,
      halted: !armed,
      new_risk_allowed: newRiskAllowed,
      new_risk_reason_code: reasonCode,
      protection_orders: orders,
      protection_confirmed: protectionConfirmed,
    };
  }

  /**
   * 纯评估急停 / 解除（不改 gate）。
   *
   * `result.snapshot` 反映切换前的 armed；只有审计成功写入后才允许 `commit`。
   */
  propose(
    report: RecoveryReport,
    protection: LiveProtectionReport,
    toggle: HaltToggle,
  ): LiveHaltProposal {
    this.assertReport(report);
    assertProtectionReport(protection);
    const armed = this.gate.isArmed;
    if (toggle === 'disengage') {
      return {
        result: { ok: true, changed: armed, snapshot: this.snapshot(report, protection) },
        next_armed: false,
      };
    }
    if (toggle !== 'reengage') {
      throw new TradeError('trade_invalid_argument', '未知闸门切换方向', { field: 'toggle' });
    }
    if (report.unknown_state) {
      return {
        result: {
          ok: false,
          reason_code: 'unknown_state_reconcile_required',
          snapshot: this.snapshot(report, protection),
        },
        next_armed: armed,
      };
    }
    const uncovered = report.positions.find(position =>
      Decimal.parse(position.uncovered_quantity).isPositive(),
    );
    if (protection.status !== 'confirmed' || uncovered !== undefined) {
      return {
        result: {
          ok: false,
          reason_code: 'protection_unconfirmed',
          snapshot: this.snapshot(report, protection),
        },
        next_armed: armed,
      };
    }
    return {
      result: { ok: true, changed: !armed, snapshot: this.snapshot(report, protection) },
      next_armed: true,
    };
  }

  /** 审计成功后才置闸门；只认 `next_armed`，不做任何再判定。 */
  commit(proposal: LiveHaltProposal): void {
    if (proposal.next_armed) this.gate.arm();
    else this.gate.disarm();
  }

  /** 报告必须与闸门命名空间一致，否则闸门结论不可信（fail-closed）。 */
  private assertReport(report: RecoveryReport): void {
    if (report.mode !== this.scope.mode || report.account_id !== this.scope.account_id) {
      throw new TradeError('trade_scope_violation', '恢复报告与闸门命名空间不一致', {
        expected_mode: this.scope.mode,
        actual_mode: report.mode,
      });
    }
  }
}

// ============================================================ 合成只读端口

/** 保护报告形态校验：结论未知或结构不合法一律拒绝（fail-closed）。 */
function assertProtectionReport(protection: LiveProtectionReport): void {
  if (typeof protection !== 'object' || protection === null || !Array.isArray(protection.orders)) {
    throw new TradeError('trade_invalid_argument', '保护报告必须包含只读保护单数组', {
      field: 'protection',
    });
  }
  if (
    protection.status !== 'confirmed' &&
    protection.status !== 'unconfirmed' &&
    protection.status !== 'unread'
  ) {
    throw new TradeError('trade_invalid_argument', '保护报告结论不可识别', {
      field: 'protection.status',
    });
  }
}

/** 合成快照的来源标记：只用于演练，不声称来自真实交易所。 */
const STATIC_PROTECTION_SNAPSHOT_SOURCE = 'live_readonly_protection_static';

/** 端口允许被读取的成员；其余成员一律计为「写调用」。 */
const STATIC_PORT_MEMBERS = new Set(['name', 'writable', 'stats', 'queryProtectionOrders']);

/**
 * 合成只读保护端口。
 *
 * - 只回放调用方给的合成保护单，**没有写方法**；
 * - 统计「任何非 `queryProtectionOrders` 的成员访问」为写调用，供断言 `write_calls === 0`；
 * - 跨命名空间查询按 `trade_scope_violation` 拒绝。
 */
export function createStaticProtectionPort(
  scope: TradeScope,
  orders: readonly LiveProtectionOrder[],
  observedAt: string,
): LiveProtectionReadOnlyPort {
  const bound = makeScope(scope.mode, scope.account_id);
  const entities: readonly LiveProtectionOrder[] = Object.freeze(
    orders.map(order => Object.freeze({ ...order })),
  );
  const stats = { query_calls: 0, write_calls: 0 };
  const target = {
    name: 'okx-live-static-protection-readonly',
    writable: false as const,
    stats,
    queryProtectionOrders(queryScope: TradeScope): Promise<LiveSnapshot<LiveProtectionOrder>> {
      if (!scopeEquals(queryScope, bound)) {
        return Promise.reject(
          new TradeError('trade_scope_violation', '跨交易模式的读写一律拒绝', {
            expected_mode: bound.mode,
            actual_mode: queryScope.mode,
          }),
        );
      }
      stats.query_calls += 1;
      return Promise.resolve({
        mode: bound.mode,
        account_id: bound.account_id,
        source: STATIC_PROTECTION_SNAPSHOT_SOURCE,
        observed_at: observedAt,
        entities: [...entities],
      });
    },
  };
  const guarded = new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === 'string' && !STATIC_PORT_MEMBERS.has(property)) {
        stats.write_calls += 1;
        throw new TradeError('trade_invalid_argument', '只读保护端口不存在写方法', {
          field: property,
        });
      }
      return Reflect.get(object, property, receiver);
    },
    set(object, property, _value) {
      if (typeof property === 'string') stats.write_calls += 1;
      throw new TradeError('trade_invalid_argument', '只读保护端口不可修改', {
        field: String(property),
      });
    },  });
  return guarded as unknown as LiveProtectionReadOnlyPort;
}
