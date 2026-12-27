/**
 * 实盘只读健康快照接线（#66 / REQ-T7-03）：**主进程**侧的只读编排。
 *
 * 调用边界（契约 v1 §6）：
 *
 * 1. **领域层不认识凭证**：只读端口由本层注入，领域层只看到同步结论与命名空间；
 * 2. **读异常 fail-closed**：端口读取抛错 ⇒ `connection` 告警（`query_failed`）、
 *    `level='unknown'`、`green_safety_allowed=false`；**异常原文不得进 `detail`**；
 * 3. **零写接口**：本层没有任何写入口；结论只以只读快照与脱敏日志呈现，
 *    **不进 IPC、不进 SQLite**（不落业务表、不写 `audit_events`）；
 * 4. **默认路径不读凭证、不联网**：默认使用本地合成 provider；
 * 5. **模式限定**：只接受 `live` 命名空间，`sandbox` / `demo` 不进入本路径。
 *
 * 「最后成功对账时间」由 `LiveHealthTracker` 持有：**纯进程内存**，失败不清空历史值。
 */

import { createHash } from 'node:crypto';

import { redact } from '../host/redact';
import { TradeError } from '../trade/errors';
import {
  evaluateLiveHealth,
  LiveHealthTracker,
  type LiveHealthAlert,
  type LiveHealthSnapshot,
} from '../trade/live-health';
import { type LiveSyncResult } from '../trade/live-sync';
import { makeScope, scopeEquals, scopeLabel, type TradeScope } from '../trade/modes';
import { FakeLiveHealthSnapshotProvider } from './live-health-fixture';
import { buildLiveHealthView, type LiveHealthView } from './live-health-view';

// ============================================================ 端口与类型

/** 只读健康输入（#65 同步结论 + 快照级观测时刻）。 */
export interface LiveHealthInputs {
  /** #65 只读同步结论。 */
  readonly sync: LiveSyncResult;
  /** 快照级观测时刻；缺失传 `null`。 */
  readonly observed_at: string | null;
}

/** 只读健康输入端口。 */
export interface LiveHealthSnapshotProvider {
  readonly name: string;
  readonly writable: false;
  /** 健康数据来源：本地合成 provider / 真实只读适配器（R11 §1.2）。 */
  readonly source: 'synthetic' | 'adapter';
  readHealthInputs(scope: TradeScope): Promise<LiveHealthInputs>;
}

/** 端口「无写方法」的类型级断言。 */
export type LiveHealthPortIsWriteFree = Exclude<
  keyof LiveHealthSnapshotProvider,
  'name' | 'writable' | 'source' | 'readHealthInputs'
> extends never
  ? true
  : false;

/** 运行时同义的只读断言（供宿主层装配端口时校验）。 */
export const LIVE_HEALTH_PORT_IS_WRITE_FREE: LiveHealthPortIsWriteFree = true;

/**
 * 只读健康视图端口：宿主层装配时注入给 IPC 注册层。
 *
 * 未注入、或命名空间不是 `live` ⇒ IPC 层一律回 `ipc_internal`，**不伪造** healthy。
 */
export interface LiveHealthViewPort {
  /** 本端口绑定命名空间（只接受 `live`）。 */
  readonly scope: TradeScope;
  /** 产出一次只读健康视图。 */
  view(requestId: string): Promise<LiveHealthView>;
}

export interface LiveHealthServiceOptions {
  /** 健康评估所在命名空间（只接受实盘）。 */
  readonly scope: TradeScope;
  /** 只读端口；缺省用本地合成端口。 */
  readonly provider?: LiveHealthSnapshotProvider;
  /** 「最后成功对账时间」持有者；缺省按本服务命名空间新建。 */
  readonly tracker?: LiveHealthTracker;
  /** 判定时刻；缺省取当前 UTC。 */
  readonly now?: () => string;
}

export interface LiveHealthOutcome {
  readonly snapshot: LiveHealthSnapshot;
  /** 本次评估时刻（ISO 8601 UTC）；视图的 `evaluated_at` 取它。 */
  readonly evaluated_at: string;
  /** 本次评估产生的告警（与 `snapshot.alerts` 同源同序）。 */
  readonly alerts: readonly LiveHealthAlert[];
  /** 进程内只读事件流累积的告警（同一 scope，按发生顺序）。 */
  readonly history: readonly LiveHealthAlert[];
  /** 主进程脱敏日志行（过 `redact()`，不含凭证、账户号明文、价格与数量）。 */
  readonly log_line: string;
}

// ============================================================ 内部常量

/** 事件流容量上限：超出丢最旧（契约 v1 §6 规则 5）。 */
const HISTORY_LIMIT = 100;

/** 请求标识的安全形态：短引用字符集。 */
const SAFE_REQUEST_ID = /^[A-Za-z0-9_.:@-]{1,128}$/;

/**
 * 凭证键名清单：跨票加固，`request_id` 一律不含凭证键名（契约 v1 §7.4）。
 *
 * 这里只列**键名**，不列任何凭证值；扫描脚本按「键名 + 取值」形态判定凭证字面量。
 */
const CREDENTIAL_KEY_NAMES: readonly string[] = [
  'apikey',
  'api_key',
  'api-key',
  'secret',
  'token',
  'password',
  'passwd',
  'pwd',
  'credential',
  'authorization',
  'cookie',
  'session',
  'privatekey',
  'private_key',
  'signature',
];

/** 读取失败时的固定文案：不含原始异常文本、不含凭证、不含账户号。 */
const READ_FAILURE_DETAIL = '实盘只读健康输入读取失败';

/** 读取失败时的实体标识：没有实体 ⇒ 固定串。 */
const READ_FAILURE_ENTITY = 'invalid';

// ============================================================ 工具

/** 事件流去重键：同一次评估内与跨评估都不得出现完全相同的告警条目。 */
function historyKey(alert: LiveHealthAlert): string {
  return `${alert.category}|${alert.diagnostic}|${alert.entity}|${alert.occurred_at}`;
}

/**
 * 请求标识净化：合格且不含凭证键名时原样使用；
 * 否则换成**派生标识**（不回显原文，也不含凭证键名）。
 */
function sanitizeRequestId(requestId: string): string {
  const raw = typeof requestId === 'string' ? requestId.trim() : '';
  const lower = raw.toLowerCase();
  const safe =
    raw.length > 0 &&
    SAFE_REQUEST_ID.test(raw) &&
    !CREDENTIAL_KEY_NAMES.some(name => lower.includes(name));
  if (safe) return raw;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return `req_health_${digest}`;
}

/** 读取失败时的同步结论：与 #65 的读失败出口同形（未知态 + `query_failed`）。 */
function readFailureSync(scope: TradeScope): LiveSyncResult {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    status: 'unknown',
    consistent: false,
    unknown_state: true,
    new_risk_allowed: false,
    new_risk_reason_code: 'unknown_state_reconcile_required',
    persisted: false,
    unknowns: [
      {
        diagnostic: 'query_failed',
        entity: READ_FAILURE_ENTITY,
        detail: READ_FAILURE_DETAIL,
      },
    ],
    pending: [],
    account_report: null,
    rule_checks_evaluated: false,
  };
}

/**
 * 主进程脱敏日志行：只带命名空间标签、等级、计数与追踪标识。
 *
 * 不回显账户号明文、价格、数量、凭证与任何原始异常文本。
 */
function buildHealthLogLine(
  scope: TradeScope,
  snapshot: LiveHealthSnapshot,
  requestId: string,
): string {
  return redact(
    `[live-health] ${scopeLabel(scope)} level=${snapshot.level} ` +
      `alerts=${snapshot.alerts.length} green_safety_allowed=${String(snapshot.green_safety_allowed)} ` +
      `new_risk_allowed=${String(snapshot.new_risk_allowed)} managed=${String(snapshot.managed)} ` +
      `has_reconcile_result=${String(snapshot.has_reconcile_result)} ` +
      `last_successful_reconcile_at=${snapshot.last_successful_reconcile_at ?? 'none'} ` +
      `request_id=${requestId}`,
  );
}

// ============================================================ 服务

/**
 * 实盘只读健康快照服务。
 *
 * 默认路径**不读凭证文件、不联网、不落库**：只跑本地合成替身 + 只读判定。
 */
export class LiveHealthService implements LiveHealthViewPort {
  private readonly boundScope: TradeScope;
  private readonly provider: LiveHealthSnapshotProvider;
  private readonly tracker: LiveHealthTracker;
  private readonly now: () => string;
  private readonly history: LiveHealthAlert[] = [];
  private readonly historyKeys = new Set<string>();

  constructor(options: LiveHealthServiceOptions) {
    this.boundScope = makeScope(options.scope.mode, options.scope.account_id);
    if (this.boundScope.mode !== 'live') {
      throw new TradeError('trade_invalid_argument', '只读健康快照只接受实盘命名空间', {
        mode_length: this.boundScope.mode.length,
      });
    }
    this.now = options.now ?? (() => new Date().toISOString());
    this.tracker = options.tracker ?? new LiveHealthTracker(this.boundScope);
    if (!scopeEquals(this.tracker.scope, this.boundScope)) {
      throw new TradeError('trade_scope_violation', '健康持有者与服务命名空间不一致', {
        expected_mode: this.boundScope.mode,
      });
    }
    this.provider = options.provider ?? new FakeLiveHealthSnapshotProvider({ now: this.now });
    if (
      this.provider.source !== 'synthetic' &&
      this.provider.source !== 'adapter'
    ) {
      // 来源必须显式声明（R11 §1.2-3）：不按 name / 模式 / 配置推断，也不兜底。
      throw new TradeError('trade_invalid_argument', '健康端口必须声明合法数据来源');
    }
  }

  /** 健康评估所在命名空间。 */
  get scope(): TradeScope {
    return this.boundScope;
  }

  /**
   * 跑一次只读健康评估。
   *
   * 顺序固定（fail-closed）：只读读取 → 判定 → 记录成功时刻 → 累积事件流 → 脱敏日志。
   * 任一步不通过即 `level='unknown'`，**不写任何行**。
   */
  async evaluate(requestId: string): Promise<LiveHealthOutcome> {
    const scope = this.boundScope;
    const safeRequestId = sanitizeRequestId(requestId);

    let inputs: LiveHealthInputs;
    try {
      inputs = await this.provider.readHealthInputs(scope);
    } catch {
      // 读异常 fail-closed：异常原文不进告警文案，也不进日志行。
      inputs = { sync: readFailureSync(scope), observed_at: null };
    }

    const now = this.now();
    const evaluated = evaluateLiveHealth({
      scope,
      sync: inputs.sync,
      observed_at: inputs.observed_at,
      now,
      request_id: safeRequestId,
    });

    // 成功时刻只在 healthy 时写入；失败保留历史值（不清空）。
    this.tracker.record(evaluated, now);

    const snapshot: LiveHealthSnapshot = {
      ...evaluated,
      last_successful_reconcile_at: this.tracker.last_successful_reconcile_at,
      has_reconcile_result: this.tracker.has_reconcile_result,
    };

    for (const alert of snapshot.alerts) {
      const key = historyKey(alert);
      if (this.historyKeys.has(key)) continue;
      this.historyKeys.add(key);
      this.history.push(alert);
    }
    while (this.history.length > HISTORY_LIMIT) {
      const dropped = this.history.shift();
      if (dropped !== undefined) this.historyKeys.delete(historyKey(dropped));
    }

    return {
      snapshot,
      evaluated_at: now,
      alerts: snapshot.alerts,
      history: [...this.history],
      log_line: buildHealthLogLine(scope, snapshot, safeRequestId),
    };
  }

  /**
   * 使「本次运行内成功对账」失效（#68 / 契约 v1.2 §5）。
   *
   * 唤醒后必须**重新建立**对账成功：清空 `LiveHealthTracker` 后
   * `has_reconcile_result=false`、`last_successful_reconcile_at=null`，
   * 直到下一次成功 evaluate 才恢复。`view` 输出形状不变。
   */
  invalidate(): void {
    this.tracker.reset();
  }

  /**
   * 产出一次只读视图（渲染进程可见形态）。
   *
   * 掩码与告警整形在**主进程侧**完成：视图不含账户标识明文、不含请求追踪标识。
   */
  async view(requestId: string): Promise<LiveHealthView> {
    const outcome = await this.evaluate(requestId);
    return buildLiveHealthView({
      mode: outcome.snapshot.mode,
      rawAccount: outcome.snapshot.account_id,
      level: outcome.snapshot.level,
      green_safety_allowed: outcome.snapshot.green_safety_allowed,
      has_reconcile_result: outcome.snapshot.has_reconcile_result,
      last_successful_reconcile_at: outcome.snapshot.last_successful_reconcile_at,
      evaluated_at: outcome.evaluated_at,
      alerts: outcome.snapshot.alerts,
      data_source: this.provider.source,
    });
  }
}
