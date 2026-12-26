/**
 * 实盘只读健康快照（#66 / REQ-T7-03）。
 *
 * 边界（契约 v1 §5）：
 *
 * 1. 本层**不认识凭证**，只读端口由上层注入；
 * 2. 判定口径**完全派生自 #65 `LiveSyncResult`**，不新增对外 `reason_code`；
 * 3. 零写入：不落业务表、不写 `audit_events`、不进 IPC。
 *
 * 判定口径（契约 v1 §4）：
 *
 * - 健康等级：`healthy` / `degraded` / `unknown`；
 * - 绿色安全的**唯一真值来源**是 `level === 'healthy'`（历史成功时间存在 ≠ 当前安全）；
 * - 新鲜度阈值**复用** #65 的 `LIVE_SYNC_MAX_DATA_AGE_MS`，本层**不新增阈值常量**；
 * - 一致性告警**逐条沿用** #65 `unknowns[]` 的 `diagnostic` / `entity` / `detail`，
 *   本层**不另建文案表**、不改写标签。
 *
 * 本模块是纯 TypeScript：只 import 同目录相对模块，不联网、不读环境变量、不读凭证。
 */

import { LIVE_SYNC_MAX_DATA_AGE_MS, type LiveSyncDiagnostic, type LiveSyncResult } from './live-sync';
import { type TradeScope } from './modes';

// ============================================================ 类型

/** 健康等级。`healthy` 是唯一允许呈现绿色「安全」的等级。 */
export type LiveHealthLevel = 'healthy' | 'degraded' | 'unknown';

/** 告警分类（领域层，不进入对外原因码）。 */
export type LiveHealthAlertCategory = 'connection' | 'freshness' | 'consistency' | 'completeness';

/** 告警诊断标签：既有 #65 标签，或本层唯一的完整性标签。 */
export type LiveHealthDiagnostic = LiveSyncDiagnostic | 'rule_checks_not_evaluated';

/** 一条可追踪告警。 */
export interface LiveHealthAlert {
  readonly category: LiveHealthAlertCategory;
  readonly diagnostic: LiveHealthDiagnostic;
  /** 告警所属模式（与快照 scope 一致）。 */
  readonly mode: string;
  /** 告警发生时刻（ISO 8601 UTC）。 */
  readonly occurred_at: string;
  /** 脱敏后的实体标识；无实体时为固定串 `invalid`。 */
  readonly entity: string;
  /** 固定文案；不得含价格、数量、凭证、原始异常文本。 */
  readonly detail: string;
  /** 追踪用请求标识；**不得含凭证键名**（跨票加固，契约 §7.4）。 */
  readonly request_id: string;
}

/** 只读健康快照。 */
export interface LiveHealthSnapshot {
  readonly mode: string;
  readonly account_id: string;
  readonly level: LiveHealthLevel;
  readonly consistent: boolean;
  readonly unknown_state: boolean;
  readonly alerts: readonly LiveHealthAlert[];
  /** 最后一次成功对账的时刻；从未成功过则 `null`。 */
  readonly last_successful_reconcile_at: string | null;
  /** 是否存在至少一次成功对账记录。 */
  readonly has_reconcile_result: boolean;
  /** 是否允许呈现绿色「安全」。唯一真值来源：`level === 'healthy'`。 */
  readonly green_safety_allowed: boolean;
  /** 本票永不授予新增风险。 */
  readonly new_risk_allowed: false;
  /** 本票永不开启托管。 */
  readonly managed: false;
}

/** 健康评估输入。 */
export interface LiveHealthInput {
  readonly scope: TradeScope;
  /** #65 只读同步结论。 */
  readonly sync: LiveSyncResult;
  /** 快照级观测时刻；`null` 表示端口未提供（→ `snapshot_time_invalid`）。 */
  readonly observed_at: string | null;
  /** 评估时刻（ISO 8601 UTC）。 */
  readonly now: string;
  /** 追踪用请求标识；不得含凭证键名。 */
  readonly request_id: string;
}

// ============================================================ 内部常量与工具

/** 无实体时的固定实体标识。 */
const ENTITY_INVALID = 'invalid';

/**
 * 本层**自身产生**的告警固定文案。
 *
 * 只有本层自己判定的三类标签在此有文案；一致性告警一律沿用 #65 `unknowns[].detail`，
 * 不在此另建文案表。两个快照时间标签的文案与 #65 既有固定文案同源，避免两处漂移。
 */
const OWN_ALERT_DETAILS: Readonly<
  Record<'snapshot_stale' | 'snapshot_time_invalid' | 'rule_checks_not_evaluated', string>
> = {
  snapshot_stale: '快照超出最大数据年龄',
  snapshot_time_invalid: '快照观测时刻不可解析或落在判定时刻之后',
  rule_checks_not_evaluated: '交叉对账未实际执行',
};

/** 告警分类：由 #65 的诊断标签归类（契约 v1 §4.3）。 */
function categoryOf(diagnostic: LiveSyncDiagnostic): LiveHealthAlertCategory {
  if (diagnostic === 'query_failed' || diagnostic === 'source_not_verified') {
    return 'connection';
  }
  if (diagnostic === 'snapshot_stale' || diagnostic === 'snapshot_time_invalid') {
    return 'freshness';
  }
  return 'consistency';
}

/** 快照级新鲜度判定：缺失 / 不可解析 / 落在判定时刻之后 ⇒ 时间无效；超龄 ⇒ 过期。 */
function freshnessDiagnostic(
  observedAt: string | null,
  now: string,
): 'snapshot_stale' | 'snapshot_time_invalid' | null {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) {
    return 'snapshot_time_invalid';
  }
  if (observedAt === null) {
    return 'snapshot_time_invalid';
  }
  const observedMs = Date.parse(observedAt);
  if (!Number.isFinite(observedMs)) {
    return 'snapshot_time_invalid';
  }
  if (observedMs > nowMs) {
    // 时钟回拨：fail closed，不当作「刚刚」。
    return 'snapshot_time_invalid';
  }
  // 阈值是上界：恰好等于阈值**不算**过期。
  if (nowMs - observedMs > LIVE_SYNC_MAX_DATA_AGE_MS) {
    return 'snapshot_stale';
  }
  return null;
}

// ============================================================ 评估

/**
 * 纯函数评估：输入 → 快照 + 告警（无副作用，不读写任何外部状态）。
 *
 * 顺序固定（fail-closed）：
 *
 * 1. 快照级新鲜度判定（`observed_at` 对 `now`）；
 * 2. 逐条沿用 #65 `unknowns[]` 产生告警（连接 / 新鲜度 / 一致性）；
 * 3. 完整性判定（`rule_checks_evaluated`）；
 * 4. 定级 → `green_safety_allowed` 只看 `level === 'healthy'`。
 *
 * 本函数只看**本轮**结论：成功时给出本轮成功时刻，失败时不带任何历史成功时间
 * （跨轮次的「最后成功对账时间」由 `LiveHealthTracker` 持有，由上层合成进快照）。
 */
export function evaluateLiveHealth(input: LiveHealthInput): LiveHealthSnapshot {
  const scope = input.scope;
  const sync = input.sync;
  const alerts: LiveHealthAlert[] = [];
  const seen = new Set<string>();

  const emit = (
    category: LiveHealthAlertCategory,
    diagnostic: LiveHealthDiagnostic,
    entity: string,
    detail: string,
  ): void => {
    // 同一次评估内不得重复：occurred_at 在一次评估内恒定，
    // 因此按 (category, diagnostic, entity) 去重等价于契约 §4.3 的四元组唯一性。
    const key = `${category}|${diagnostic}|${entity}`;
    if (seen.has(key)) return;
    seen.add(key);
    alerts.push({
      category,
      diagnostic,
      mode: scope.mode,
      occurred_at: input.now,
      entity,
      detail,
      request_id: input.request_id,
    });
  };

  // ---- 1. 新鲜度（快照级观测时刻） ----
  const freshness = freshnessDiagnostic(input.observed_at, input.now);
  if (freshness !== null) {
    emit('freshness', freshness, ENTITY_INVALID, OWN_ALERT_DETAILS[freshness]);
  }

  // ---- 2. 未知条目逐条沿用 #65（诊断标签 / 实体 / 文案一律不改写） ----
  for (const entry of sync.unknowns) {
    const category = categoryOf(entry.diagnostic);
    // 同一事实只报一次：快照级新鲜度已判定过时不再重复列出 #65 的同类条目。
    if (category === 'freshness' && freshness === entry.diagnostic) continue;
    emit(category, entry.diagnostic, entry.entity, entry.detail);
  }

  // ---- 3. 完整性（交叉对账是否实际执行） ----
  if (sync.rule_checks_evaluated === false) {
    emit(
      'completeness',
      'rule_checks_not_evaluated',
      ENTITY_INVALID,
      OWN_ALERT_DETAILS.rule_checks_not_evaluated,
    );
  }

  // ---- 4. 定级 ----
  const blocking = alerts.some(
    alert =>
      alert.category === 'connection' ||
      alert.category === 'freshness' ||
      alert.category === 'completeness',
  );
  const consistentEntries = alerts.some(alert => alert.category === 'consistency');

  let level: LiveHealthLevel;
  if (
    blocking ||
    sync.status !== 'consistent' ||
    sync.consistent !== true ||
    sync.unknown_state === true ||
    sync.rule_checks_evaluated !== true
  ) {
    // 不能声称健康的任一情形。
    level = 'unknown';
  } else if (consistentEntries) {
    // 连接正常、数据新鲜、对账已执行，但存在一致性类未知条目。
    level = 'degraded';
  } else {
    level = 'healthy';
  }

  const greenSafetyAllowed = level === 'healthy';
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    level,
    consistent: sync.consistent,
    unknown_state: sync.unknown_state,
    alerts,
    // 本轮成功 ⇒ 给出本轮成功时刻；本轮失败 ⇒ 不带任何成功时间（历史值由 tracker 持有）。
    last_successful_reconcile_at: greenSafetyAllowed ? input.now : null,
    has_reconcile_result: greenSafetyAllowed,
    green_safety_allowed: greenSafetyAllowed,
    new_risk_allowed: false,
    managed: false,
  };
}

// ============================================================ 最后成功对账时间持有者

/**
 * 进程内「最后成功对账时间」持有者（纯内存，无持久化）。
 *
 * 写入规则（契约 v1 §4.4）：
 *
 * - 仅当快照 `level === 'healthy'` 时写入**对账判定通过时刻**（不是 `observed_at`）；
 * - 任何非 healthy 情形 ⇒ **保留历史值**（不清空、不覆盖）；
 * - 按 `TradeScope`（mode + account_id）分别持有，跨命名空间不串用。
 */
export class LiveHealthTracker {
  private readonly boundScope: TradeScope;
  private lastAt: string | null = null;
  private hasResult = false;

  constructor(scope: TradeScope) {
    this.boundScope = scope;
  }

  /** 持有者绑定的命名空间。 */
  get scope(): TradeScope {
    return this.boundScope;
  }

  /** 最后一次成功对账的时刻；从未成功过则 `null`。 */
  get last_successful_reconcile_at(): string | null {
    return this.lastAt;
  }

  /** 是否存在至少一次成功对账记录。 */
  get has_reconcile_result(): boolean {
    return this.hasResult;
  }

  /** 仅当快照 `level === 'healthy'` 时更新；否则保留历史值。 */
  record(snapshot: LiveHealthSnapshot, at: string): void {
    if (snapshot.mode !== this.boundScope.mode || snapshot.account_id !== this.boundScope.account_id) {
      // 跨命名空间不串用：别的事件不写进本持有者。
      return;
    }
    if (snapshot.level !== 'healthy') {
      // 失败不清空历史成功时间。
      return;
    }
    this.lastAt = at;
    this.hasResult = true;
  }

  /** 清空本命名空间的历史（进程内状态，无持久化落点）。 */
  reset(): void {
    this.lastAt = null;
    this.hasResult = false;
  }
}
