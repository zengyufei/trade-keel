/**
 * 实盘只读健康快照的**本地合成**输入（#66 接线用）。
 *
 * fake-only 口径：数据全部在本文件内合成，**不连网、不读环境变量、不读任何凭证文件**；
 * 端口上**没有**任何写方法（类型层面就不存在写入口）。
 *
 * 一致路径不是手写结论：合成数据喂给 #65 的真实只读同步 + 交叉对账，
 * 由 `runLiveSync` 产出结论，本文件只提供数据与场景装配。
 *
 * 与 #61 的虚拟盘合成数据**完全独立**：不共享类型、不共享常量、不互相引用。
 */

import { runLiveSync, type LiveSyncResult, type LiveSyncUnknown } from '../trade/live-sync';
import { type TradeScope } from '../trade/modes';
import { buildLocalLiveDataset, FakeLiveReadOnlyQueryPort } from './live-sync-fixture';
import type { LiveHealthInputs, LiveHealthSnapshotProvider } from './live-health-service';

/** 合成读取失败的固定文本：仅用于演练「断网」场景，不含任何凭证。 */
export const SYNTHETIC_HEALTH_READ_FAILURE = 'synthetic live health read failure (offline)';

// ============================================================ 场景装配

/**
 * 本地合成的实盘只读同步结论：真实跑一遍 #65 的只读同步 + 交叉对账。
 *
 * @param scope 命名空间（只接受实盘）。
 * @param now 判定时刻。
 * @param observedAt 快照级观测时刻；缺省与判定时刻相同（新鲜）。
 */
export async function buildLocalLiveHealthSync(
  scope: TradeScope,
  now: string,
  observedAt: string = now,
): Promise<LiveSyncResult> {
  const dataset = buildLocalLiveDataset(scope, observedAt);
  const port = new FakeLiveReadOnlyQueryPort(dataset);
  return runLiveSync({ scope, query: port, now });
}

/** 一致的本地合成健康输入：#65 结论一致 + 快照新鲜。 */
export async function buildConsistentLiveHealthInputs(
  scope: TradeScope,
  now: string,
): Promise<LiveHealthInputs> {
  const sync = await buildLocalLiveHealthSync(scope, now, now);
  return { sync, observed_at: now };
}

/** 覆盖同步结论的字段（其余字段沿用基准结论）。 */
export function withSyncOverrides(
  base: LiveSyncResult,
  overrides: Partial<LiveSyncResult>,
): LiveSyncResult {
  return { ...base, ...overrides };
}

/**
 * 带未知条目的健康输入。
 *
 * 未知条目的 `diagnostic` / `entity` / `detail` 由调用方给出（演练里沿用 #65 的同名字段），
 * 健康层逐条沿用，不改写标签、不另建文案。
 */
export async function buildUnknownsLiveHealthInputs(
  scope: TradeScope,
  now: string,
  unknowns: readonly LiveSyncUnknown[],
): Promise<LiveHealthInputs> {
  const base = await buildConsistentLiveHealthInputs(scope, now);
  return {
    sync: withSyncOverrides(base.sync, {
      status: 'unknown',
      consistent: false,
      unknown_state: true,
      unknowns,
    }),
    observed_at: base.observed_at,
  };
}

/** 对账未实际执行的健康输入（完整性告警）。 */
export async function buildIncompleteLiveHealthInputs(
  scope: TradeScope,
  now: string,
): Promise<LiveHealthInputs> {
  const base = await buildConsistentLiveHealthInputs(scope, now);
  return {
    sync: withSyncOverrides(base.sync, { rule_checks_evaluated: false }),
    observed_at: base.observed_at,
  };
}

/** 快照超龄的健康输入（观测时刻比判定时刻早 `ageMs` 毫秒）。 */
export async function buildStaleLiveHealthInputs(
  scope: TradeScope,
  now: string,
  ageMs: number,
): Promise<LiveHealthInputs> {
  const observedAt = new Date(Date.parse(now) - ageMs).toISOString();
  const sync = await buildLocalLiveHealthSync(scope, now, observedAt);
  return { sync, observed_at: observedAt };
}

/** 观测时刻不可解析的健康输入（端口给不出可解析时刻）。 */
export async function buildInvalidTimeLiveHealthInputs(
  scope: TradeScope,
  now: string,
): Promise<LiveHealthInputs> {
  const observedAt = 'invalid-observed-at';
  const sync = await buildLocalLiveHealthSync(scope, now, observedAt);
  return { sync, observed_at: observedAt };
}

// ============================================================ 合成只读端口

export interface FakeLiveHealthProviderOptions {
  /** 判定时刻；缺省取当前 UTC。 */
  readonly now?: () => string;
  /** 端口提供的观测时刻；`null` 表示端口未提供；缺省按判定时刻提供。 */
  readonly observed_at?: string | null;
  /** 直接给出的同步结论；缺省按判定时刻现场合成一致结论。 */
  readonly sync?: LiveSyncResult;
  /** 读取失败（模拟断网）：端口抛错。 */
  readonly fail?: boolean;
  /** 读取失败时抛出的错误文本；缺省用合成固定文本（演练可注入含凭证形态的文本验证脱敏）。 */
  readonly failure_message?: string;
}

/**
 * 本地 fake-only 只读健康端口：只回放**本地合成**数据，没有网络、没有真实账户。
 *
 * 端口类型上**没有**任何写方法（写入口在类型层就不存在）。
 */
export class FakeLiveHealthSnapshotProvider implements LiveHealthSnapshotProvider {
  readonly name = 'okx-live-fake-health-readonly';
  readonly writable = false as const;
  readonly source = 'synthetic' as const;
  private readonly options: FakeLiveHealthProviderOptions;

  constructor(options: FakeLiveHealthProviderOptions = {}) {
    this.options = options;
  }

  async readHealthInputs(scope: TradeScope): Promise<LiveHealthInputs> {
    if (this.options.fail === true) {
      throw new Error(this.options.failure_message ?? SYNTHETIC_HEALTH_READ_FAILURE);
    }
    const now = this.options.now?.() ?? new Date().toISOString();
    const observedAt = this.options.observed_at === undefined ? now : this.options.observed_at;
    if (this.options.sync !== undefined) {
      return { sync: this.options.sync, observed_at: observedAt };
    }
    const sync = await buildLocalLiveHealthSync(scope, now, observedAt ?? now);
    return { sync, observed_at: observedAt };
  }
}
