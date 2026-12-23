/**
 * 唯一自动开仓所有者（REQ-T4-04 / FN-5.6，#58）。
 *
 * 同一 `(mode, account_id)` 同一时刻只允许一个策略自动开仓：
 *
 * - 存储是一张 `auto_open_owner` 表（迁移 v6，键 `(mode, account_id)`）；
 * - 行缺失时解析值固定为 `strategy_a`（A 是当前唯一已接线的自动路径，B 必须显式选择）；
 * - `owner='none'` 等价于「暂停自动开仓」，减仓 / 平仓 / 撤单不受影响；
 * - 只有所有者策略能提交 `increase_risk` 入场意图（闸门由两个策略入口各自读取）；
 * - 所有者切换前必须没有未终结的持仓、意图或订单，否则拒绝且**不**自动平仓 / 撤单 / 转移。
 *
 * 作用域纪律同 {@link TradeRepository}：构造时绑定 scope，所有读写都带 `mode/account_id`。
 * 审计写入一律走 `TradeRepository.appendAuditEvent`，本模块不直写 `audit_events`。
 */

import { TradeError } from './errors';
import { makeScope, type TradeScope } from './modes';
import { isResolvedState, type OrderIntentState } from './order-intent';
import { TradeRepository, type TradeTransactionalPort } from './repository';

/** 所有者取值；`none` 表示显式暂停自动开仓。 */
export const AUTO_OPEN_OWNERS = ['none', 'strategy_a', 'strategy_b'] as const;
export type AutoOpenOwner = (typeof AUTO_OPEN_OWNERS)[number];

/** 缺行时的解析值：兼容缺省，A 是当前唯一已接线的自动开仓路径。 */
export const DEFAULT_AUTO_OPEN_OWNER: AutoOpenOwner = 'strategy_a';

export interface AutoOpenOwnerSetOptions {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
}

/** 切换前置校验的计数（只给计数，不给明细）。 */
export interface AutoOpenOwnerSwitchBlockers {
  readonly position_count: number;
  readonly intent_count: number;
  readonly order_count: number;
}

/**
 * 切换被拒时的稳定错误细节。
 *
 * 它**不是**契约 §9.2 的领域码（不落 `reason_code`），因此不复用 `TradeError` 的
 * 稳定错误码联合；只作为本地可判别的 `owner_switch_blocked` 错误细节。
 */
export class OwnerSwitchBlockedError extends Error {
  readonly code = 'owner_switch_blocked';

  constructor(readonly detail: AutoOpenOwnerSwitchBlockers) {
    super('存在未终结的持仓、意图或订单，禁止切换自动开仓所有者');
    this.name = 'OwnerSwitchBlockedError';
  }
}

function assertOwner(value: string): AutoOpenOwner {
  if (!(AUTO_OPEN_OWNERS as readonly string[]).includes(value)) {
    throw new TradeError('trade_invalid_argument', '自动开仓所有者取值无效');
  }
  return value as AutoOpenOwner;
}

function parseAuditOwner(afterState: string | null): AutoOpenOwner | null {
  if (afterState === null) return null;
  try {
    const parsed: unknown = JSON.parse(afterState);
    if (parsed !== null && typeof parsed === 'object' && 'owner' in parsed && typeof parsed.owner === 'string') {
      return (AUTO_OPEN_OWNERS as readonly string[]).includes(parsed.owner) ? (parsed.owner as AutoOpenOwner) : null;
    }
  } catch {
    // 审计状态不可解析时按「结果不同」处理，宁可拒绝重复请求。
  }
  return null;
}

export class AutoOpenOwnerStore {
  private readonly db: TradeTransactionalPort;
  private readonly scope: TradeScope;
  private readonly repository: TradeRepository;

  constructor(db: TradeTransactionalPort, scope: TradeScope) {
    this.db = db;
    this.scope = makeScope(scope.mode, scope.account_id);
    this.repository = new TradeRepository(db, this.scope);
  }

  /** 本存储绑定的命名空间。 */
  get boundScope(): TradeScope {
    return this.scope;
  }

  /** 跨作用域访问一律拒绝（与 {@link TradeRepository} 同一纪律）。 */
  assertScope(scope: TradeScope): void {
    this.repository.assertScope(scope);
  }

  /** 读取已持久化的所有者；缺行返回 `null`（不返回解析值）。 */
  read(): AutoOpenOwner | null {
    const row = this.db.get<{ owner: string }>(
      `SELECT owner FROM auto_open_owner WHERE mode = ? AND account_id = ?`,
      [this.scope.mode, this.scope.account_id],
    );
    return row === undefined ? null : assertOwner(row.owner);
  }

  /** 有效所有者：缺行固定为 `strategy_a`。 */
  resolve(): AutoOpenOwner {
    return this.read() ?? DEFAULT_AUTO_OPEN_OWNER;
  }

  /**
   * 切换前置校验：只统计同作用域内尚未终结的占用。
   *
   * 任一计数大于 0 即禁止切换；本方法不撤单、不平仓、不转移仓位。
   */
  switchBlockers(): AutoOpenOwnerSwitchBlockers {
    const positions = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM positions
        WHERE mode = ? AND account_id = ? AND ownership = 'strategy' AND state <> 'closed'`,
      [this.scope.mode, this.scope.account_id],
    );
    const intents = this.db.all<{ state: string }>(
      `SELECT state FROM order_intents WHERE mode = ? AND account_id = ?`,
      [this.scope.mode, this.scope.account_id],
    ).filter(row => !isResolvedState(row.state as OrderIntentState)).length;
    const orders = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM orders
        WHERE mode = ? AND account_id = ? AND state IN ('new', 'open', 'partially_filled')`,
      [this.scope.mode, this.scope.account_id],
    );
    return {
      position_count: positions?.count ?? 0,
      intent_count: intents,
      order_count: orders?.count ?? 0,
    };
  }

  /**
   * 设置所有者。
   *
   * 单写事务内依次执行：幂等判定 → 读前值 → 切换前置校验 → 写表 → 审计。
   * 同一 `request_id` 同结果视为成功，不同结果抛 `trade_duplicate_id`。
   */
  set(owner: AutoOpenOwner, options: AutoOpenOwnerSetOptions): AutoOpenOwner {
    const target = assertOwner(owner);
    const actor = options?.actor;
    const requestId = options?.request_id;
    const occurredAt = options?.occurred_at;
    if (typeof actor !== 'string' || actor.trim() === '' ||
        typeof requestId !== 'string' || requestId.trim() === '' ||
        typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) {
      throw new TradeError('trade_invalid_argument', '所有者变更主体、请求标识与时间不能为空');
    }
    return this.repository.writeTransaction(() => {
      const existing = this.repository.findAuditEventByRequest(
        this.scope, requestId, 'config.change', 'auto_open_owner');
      if (existing !== undefined) {
        if (parseAuditOwner(existing.after_state) === target) return target;
        throw new TradeError('trade_duplicate_id', '请求标识已用于不同的自动开仓所有者变更');
      }

      const before = this.resolve();
      if (target !== before) {
        const blockers = this.switchBlockers();
        if (blockers.position_count > 0 || blockers.intent_count > 0 || blockers.order_count > 0) {
          throw new OwnerSwitchBlockedError(blockers);
        }
      }

      this.db.run(
        `INSERT INTO auto_open_owner (mode, account_id, owner, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (mode, account_id) DO UPDATE SET owner = excluded.owner, updated_at = excluded.updated_at`,
        [this.scope.mode, this.scope.account_id, target, occurredAt],
      );
      this.repository.appendAuditEvent(this.scope, {
        event_id: `evt_auto_open_owner_${requestId}`,
        occurred_at: occurredAt,
        actor,
        action: 'config.change',
        entity_type: 'auto_open_owner',
        entity_id: target,
        request_id: requestId,
        before_state: JSON.stringify({ owner: before }),
        after_state: JSON.stringify({ owner: target }),
        reason_code: null,
        payload: '{}',
      });
      return target;
    });
  }
}
