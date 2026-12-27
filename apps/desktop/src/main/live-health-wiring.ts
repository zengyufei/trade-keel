/**
 * 实盘只读健康视图的**生产装配**（#66 / 契约 R9 §1.3）。
 *
 * 职责边界：
 *
 * 1. 只做「当前交易会话命名空间 → `LiveHealthViewPort`」这一层适配，不含判定逻辑；
 * 2. 无会话 / 非 live 会话 ⇒ 一律 `ipc_internal`（**不伪造** healthy，也不把 sandbox/demo 伪装成实盘）；
 * 3. 按 `${mode}|${account_id}` 懒构造并缓存 `LiveHealthService`：同 scope 复用同一实例
 *    （tracker 历史与事件流在两次拉取间保留）；**scope 变化即丢弃旧实例**（历史不跨命名空间）；
 * 4. 适配器内**所有**异常（含 `LiveHealthService` 构造抛出的 `TradeError`）归一成
 *    `IpcBoundaryError(ipc_internal)`，不让 `TradeError` 冒泡到 IPC 层（否则会外泄 `trade_*` 领域码）；
 * 5. 只读：无定时器、无订阅、不读写凭证、不联网、零写库；不改清单、文档、字段与错误码。
 */

import { type TradeScope } from '../trade/modes';
import { internalError } from './ipc-boundary';
import {
  LiveHealthService,
  type LiveHealthSnapshotProvider,
  type LiveHealthViewPort,
} from './live-health-service';
import { type LiveHealthView } from './live-health-view';

export interface LiveHealthWiringOptions {
  /** 当前交易会话命名空间；无会话返回 null。 */
  readonly currentScope: () => TradeScope | null;
  /** 测试可注入的只读 provider 工厂；生产缺省用本地合成 provider。 */
  readonly providerFactory?: (scope: TradeScope) => LiveHealthSnapshotProvider;
  readonly now?: () => string;
}

/**
 * 生产装配面：只读视图端口 + 「唤醒后健康失效」入口（#68 / 契约 v1.2 §5）。
 *
 * `invalidate()` 只丢弃缓存实例（下次读取新建、重新评估），不改 `view` 输出形状、
 * 不改 `LiveHealthViewPort` 类型本身（宿主层只读 `scope` / `view`）。
 */
export interface LiveHealthPort extends LiveHealthViewPort {
  invalidate(): void;
}

/** 缓存键：同一命名空间才复用实例。 */
function scopeKey(scope: TradeScope): string {
  return `${scope.mode}|${scope.account_id}`;
}

/**
 * 把「当前会话命名空间」适配成只读健康视图端口。
 *
 * 说明：`scope` getter 原样返回当前命名空间（含 sandbox / demo）；非 live 由
 * `host-ipc` 的既有检查拒绝，本适配器不在此处伪装，也不提前改写错误语义。
 */
export function createLiveHealthPort(options: LiveHealthWiringOptions): LiveHealthPort {
  let cached: { readonly key: string; readonly service: LiveHealthService } | null = null;

  const requireScope = (): TradeScope => {
    const scope = options.currentScope();
    if (scope === null) {
      // 无会话：只回稳定码，不泄露「为什么没有会话」。
      throw internalError();
    }
    return scope;
  };

  const serviceFor = (scope: TradeScope): LiveHealthService => {
    if (scope.mode !== 'live') {
      // 本票只覆盖实盘语义：非 live 一律 ipc_internal，不构造、不伪造结论。
      throw internalError();
    }
    const key = scopeKey(scope);
    if (cached !== null && cached.key === key) {
      return cached.service;
    }
    // scope 变化：先丢弃旧实例（tracker 历史与事件流不迁移），再构造新实例。
    cached = null;
    const service = new LiveHealthService({
      scope,
      ...(options.providerFactory === undefined
        ? {}
        : { provider: options.providerFactory(scope) }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    cached = { key, service };
    return service;
  };

  return {
    get scope(): TradeScope {
      try {
        return requireScope();
      } catch {
        // R11 §2.1：getter 的全部异常（含 currentScope 抛出的 TradeError）一律归一为稳定码。
        throw internalError();
      }
    },

    async view(requestId: string): Promise<LiveHealthView> {
      try {
        const scope = requireScope();
        return await serviceFor(scope).view(requestId);
      } catch {
        // 所有异常（含 TradeError 与构造期故障）都归一成稳定码；不把领域码带出本边界。
        throw internalError();
      }
    },

    invalidate(): void {
      // 丢弃缓存实例：下一次读取新建服务与持有者（历史事件流一并重置，属预期）。
      cached = null;
    },
  };
}
