/**
 * 崩溃 / 休眠恢复的主进程编排（#68 / REQ-T7-05，契约 v1.1 §4 / §6 / §7）。
 *
 * 事件处理顺序固定（安全优先）：
 *
 * 1. **先 disarm**（同步，不 await 任何 IO、不联网、不查对账）；
 * 2. **健康失效**（`invalidateHealth()`：唤醒后必须重新对账才算「对账成功」）；
 * 3. **写审计**（`host.toggle` 仅在 armed 由 true→false 时一条；`config.change/live_reconcile`
 *    每次 resume 一条；失败只记脱敏日志）。
 *
 * 硬纪律：
 *
 * 1. `handle` 同步、不返回 Promise、**不抛错**（内部吞并一切异常并记脱敏日志）；
 * 2. 审计只走 `TradeRepository.appendAuditEvent`（禁裸 SQL），幂等查重走
 *    `findAuditEventByRequest`（与 #67 `live-safety-service.ts` 同口径）；
 * 3. payload / before / after 不含账户号明文、凭证值、价格与数量；日志同；
 * 4. 不调用任何交易写方法，不调用 `arm()`（对账成功也不自动 arm）；
 * 5. 无 live 会话 / 无仓储：只记日志，不伪造 scope、不写审计。
 */

import { redact } from '../host/redact';
import { RecoveryLifecycle } from '../trade/live-recovery';
import { scopeLabel, type TradeScope } from '../trade/modes';
import type { TradingArmGate } from '../trade/recovery';
import type { AuditEventRow, TradeRepository } from '../trade/repository';
import type { PowerLifecycleEvent } from './power-lifecycle-bridge';

/** 审计事件语义：交易 arm 闸门（不要表述为宿主启停）。 */
const ARM_GATE_ENTITY_TYPE = 'trading_arm_gate';
const RECONCILE_ENTITY_TYPE = 'live_reconcile';

/** `actor` 固定字面量：不含机器名 / 账户。 */
const ACTOR = 'lifecycle:power';

/** `request_id` 等标识的安全形态（与 #67 `CONTEXT_IDENTIFIER` 同口径）。 */
const CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/;

/** 事件时刻不可解析时的兜底时刻（只用于审计可排序，不推断状态）。 */
const FALLBACK_OCCURRED_AT = '1970-01-01T00:00:00Z';

export interface LiveRecoveryOptions {
  /** 无 live 会话返回 null。 */
  readonly currentScope: () => TradeScope | null;
  /** 同一 scope 返回同一实例（由装配层缓存）。 */
  readonly gateFor: (scope: TradeScope) => TradingArmGate;
  /** 该 scope 的仓储；无可用仓储返回 null（只记日志、不写审计）。 */
  readonly repositoryFor: (scope: TradeScope) => TradeRepository | null;
  /** 健康持有者失效（唤醒后必须重新对账）。 */
  readonly invalidateHealth: () => void;
  /** 脱敏日志落点。 */
  readonly log: (message: string) => void;
  /** 时刻来源（仅在事件时刻不可解析时兜底）。 */
  readonly now: () => string;
}

export interface LiveRecoveryService {
  handle(event: PowerLifecycleEvent): void;
  dispose(): void;
}

function entityIdOf(scope: TradeScope): string {
  return `${scope.mode}:${scope.account_id}`;
}

/** 事件时刻净化：不可解析或形态越界 ⇒ 用 `now()`，再不行用固定兜底。 */
function normalizeOccurredAt(raw: unknown, now: () => string): string {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (
    candidate !== '' &&
    Number.isFinite(Date.parse(candidate)) &&
    CONTEXT_IDENTIFIER.test(`lifecycle:x:${candidate}`)
  ) {
    return candidate;
  }
  const fallback = now();
  if (Number.isFinite(Date.parse(fallback)) && CONTEXT_IDENTIFIER.test(`lifecycle:x:${fallback}`)) {
    return fallback;
  }
  return FALLBACK_OCCURRED_AT;
}

/** 审计写入：只走强入口；已在事务内则复用（避免嵌套事务）。 */
function appendAudit(
  repository: TradeRepository,
  scope: TradeScope,
  input: Omit<AuditEventRow, keyof TradeScope>,
): void {
  const write = (): void => {
    repository.appendAuditEvent(scope, input);
  };
  if (repository.inTransaction()) {
    write();
    return;
  }
  repository.writeTransaction(write);
}

/** `host.toggle`（仅 armed 由 true→false 时写一条；同 `request_id` 幂等）。 */
function writeHostToggle(
  repository: TradeRepository,
  scope: TradeScope,
  requestId: string,
  occurredAt: string,
  kind: PowerLifecycleEvent['kind'],
): void {
  const prior = repository.findAuditEventByRequest(
    scope,
    requestId,
    'host.toggle',
    ARM_GATE_ENTITY_TYPE,
  );
  if (prior !== undefined) return;
  appendAudit(repository, scope, {
    event_id: `host.toggle:${requestId}`,
    occurred_at: occurredAt,
    actor: ACTOR,
    action: 'host.toggle',
    entity_type: ARM_GATE_ENTITY_TYPE,
    entity_id: entityIdOf(scope),
    request_id: requestId,
    before_state: JSON.stringify({ armed: true }),
    after_state: JSON.stringify({ armed: false }),
    reason_code: null,
    payload: JSON.stringify({ kind: 'lifecycle', event: kind }),
  });
}

/** `config.change` / `live_reconcile`（每次 resume 一条；同 `request_id` 幂等）。 */
function writeReconcileUnknown(
  repository: TradeRepository,
  scope: TradeScope,
  requestId: string,
  occurredAt: string,
): void {
  const prior = repository.findAuditEventByRequest(
    scope,
    requestId,
    'config.change',
    RECONCILE_ENTITY_TYPE,
  );
  if (prior !== undefined) return;
  appendAudit(repository, scope, {
    event_id: `config.change:lifecycle:${requestId}`,
    occurred_at: occurredAt,
    actor: ACTOR,
    action: 'config.change',
    entity_type: RECONCILE_ENTITY_TYPE,
    entity_id: entityIdOf(scope),
    request_id: requestId,
    before_state: JSON.stringify({ status: null }),
    after_state: JSON.stringify({ status: 'unknown' }),
    reason_code: null,
    payload: JSON.stringify({ status: 'unknown', reference: requestId }),
  });
}

export function createLiveRecoveryService(options: LiveRecoveryOptions): LiveRecoveryService {
  const lifecycle = new RecoveryLifecycle();
  // §5.1 访问面口径：仓储取用入口经解构注入，不新增额外访问面。
  const { repositoryFor } = options;
  let disposed = false;

  const log = (message: string): void => {
    try {
      options.log(redact(message));
    } catch {
      // 日志失败不得影响保护动作。
    }
  };

  const handleEvent = (event: PowerLifecycleEvent): void => {
    const kind = event.kind;
    if (kind !== 'suspend' && kind !== 'resume') {
      log('[live-recovery] 未知生命周期事件，忽略（闸门状态不变）');
      return;
    }

    const scope = options.currentScope();
    if (scope === null || scope.mode !== 'live') {
      log(`[live-recovery] ${kind} 事件无实盘会话，仅记日志（不写审计）`);
      return;
    }

    const occurredAt = normalizeOccurredAt(event.occurred_at, options.now);
    const requestId = `lifecycle:${kind}:${occurredAt}`;

    // ① 安全优先：先 disarm，不 await、不 IO、不联网。
    const gate = options.gateFor(scope);
    const wasArmed = gate.isArmed;
    gate.disarm();
    const transition =
      kind === 'suspend'
        ? lifecycle.onSuspend({ kind, occurred_at: occurredAt })
        : lifecycle.onResume({ kind, occurred_at: occurredAt });

    // ② 健康失效：唤醒后必须重新建立「对账成功」。
    try {
      options.invalidateHealth();
    } catch {
      log(`[live-recovery] ${kind} 健康失效失败，闸门仍保持关闭`);
    }

    // ③ 审计（失败只记脱敏日志；不回滚 disarm、不上抛）。
    let repository: TradeRepository | null = null;
    try {
      repository = repositoryFor(scope);
    } catch {
      repository = null;
    }
    if (repository === null) {
      log(`[live-recovery] ${kind} 事件无可用仓储，仅记日志（不写审计）`);
      return;
    }

    if (wasArmed) {
      try {
        writeHostToggle(repository, scope, requestId, occurredAt, kind);
      } catch {
        log(`[live-recovery] ${kind} 闸门审计写入失败，闸门仍保持关闭`);
      }
    }
    if (kind === 'resume') {
      try {
        writeReconcileUnknown(repository, scope, requestId, occurredAt);
      } catch {
        log(`[live-recovery] ${kind} 对账审计写入失败，闸门仍保持关闭`);
      }
    }

    log(
      `[live-recovery] ${kind} 处理完成：armed=false phase=${transition.snapshot.phase}` +
        `（${scopeLabel(scope)}）`,
    );
  };

  return {
    handle(event: PowerLifecycleEvent): void {
      try {
        handleEvent(event);
      } catch {
        // 任何异常都不外泄原文；闸门已在 disarm 步骤保持关闭。
        log('[live-recovery] 生命周期事件处理失败，闸门保持关闭');
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      log('[live-recovery] 恢复服务已释放（端口退订由主进程成对完成）');
    },
  };
}
