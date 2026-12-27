/**
 * 崩溃 / 休眠恢复的**主进程装配**（#68 / REQ-T7-05，契约 v1.2 §5）。
 *
 * 职责边界：
 *
 * 1. 只做「当前交易会话命名空间 → `LiveRecoveryService`」这一层适配，不含判定逻辑；
 * 2. 按 `${mode}|${account_id}` **建 / 缓存** `TradingArmGate`：同 scope 同一实例，
 *    scope 变化即丢弃旧实例（闸门无持久化，跨命名空间不串用）；
 * 3. `repositoryFor` 由 `index.ts` 注入（复用当前 `TradeSession` 既有仓储，不建第二连接）；
 * 4. 无会话 / 非 live：服务只记日志、不写审计（由 `live-recovery-service` 统一处理）；
 * 5. 零网络、零凭证、零交易写接口、不调用 `arm()`。
 */

import { TradingArmGate } from '../trade/recovery';
import type { TradeRepository } from '../trade/repository';
import type { TradeScope } from '../trade/modes';
import {
  createLiveRecoveryService,
  type LiveRecoveryService,
} from './live-recovery-service';

export interface LiveRecoveryWiringOptions {
  /** 当前交易会话命名空间；无会话返回 null。 */
  readonly currentScope: () => TradeScope | null;
  /** 当前会话既有仓储；无可用仓储返回 null。 */
  readonly repositoryFor: (scope: TradeScope) => TradeRepository | null;
  /** 健康持有者失效（生产由 `liveHealth.invalidate` 提供）。 */
  readonly invalidateHealth: () => void;
  readonly log: (message: string) => void;
  readonly now: () => string;
  /** 闸门工厂；生产缺省 `new TradingArmGate(scope)`（测试可注入替身）。 */
  readonly gateFactory?: (scope: TradeScope) => TradingArmGate;
}

/** 缓存键：同一命名空间才复用闸门实例。 */
function scopeKey(scope: TradeScope): string {
  return `${scope.mode}|${scope.account_id}`;
}

/**
 * 装配恢复服务。
 *
 * 返回的 `handle` / `dispose` 与原服务同语义：`handle` 同步、不抛错；
 * 无 live 会话时只记日志、不伪造 scope、不写审计。
 */
export function createLiveRecoveryWiring(
  options: LiveRecoveryWiringOptions,
): LiveRecoveryService {
  let cachedKey: string | null = null;
  let cachedGate: TradingArmGate | null = null;
  const gateFactory =
    options.gateFactory ?? ((scope: TradeScope): TradingArmGate => new TradingArmGate(scope));

  const gateFor = (scope: TradeScope): TradingArmGate => {
    const key = scopeKey(scope);
    if (cachedGate !== null && cachedKey === key) {
      return cachedGate;
    }
    // scope 变化：丢弃旧实例（闸门状态不迁移），再建新实例。
    cachedGate = null;
    cachedKey = null;
    const gate = gateFactory(scope);
    cachedGate = gate;
    cachedKey = key;
    return gate;
  };

  const { repositoryFor } = options;
  return createLiveRecoveryService({
    currentScope: options.currentScope,
    gateFor,
    repositoryFor,
    invalidateHealth: options.invalidateHealth,
    log: options.log,
    now: options.now,
  });
}
