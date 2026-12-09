import {
  matchesRiskScope, normalizeHaltFlags, parseRiskAnchor, requireNormalizedHaltFlags, riskReference, riskTime,
  shanghaiRiskPeriods, type HaltFlag, type RiskReason,
} from './account-risk';
import type { TradeScope } from './modes';
import { TradeRepository, type RiskStateRow, type TradeTransactionalPort } from './repository';

interface RiskAuditContext {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
}

interface RiskAuditChange {
  readonly reason_code: RiskReason | null;
  readonly evidence: object;
}

export function wasRiskChangeApplied(db: TradeTransactionalPort, scope: TradeScope, requestId: string): boolean {
  return db.get(
    `SELECT 1 FROM audit_events WHERE mode = ? AND account_id = ? AND action = 'config.change'
       AND entity_type = 'risk_state' AND request_id = ? LIMIT 1`,
    [scope.mode, scope.account_id, requestId],
  ) !== undefined;
}

export function writeRiskChanges(
  db: TradeTransactionalPort, scope: TradeScope, context: RiskAuditContext,
  before: Pick<RiskStateRow, 'halt_flags' | 'day_anchor' | 'week_anchor'> | undefined,
  after: RiskStateRow, changes: readonly RiskAuditChange[],
): void {
  if (!changes.length) return;
  const beforeState = { halt_flags: requireNormalizedHaltFlags(before?.halt_flags ?? null),
    day_anchor: parseRiskAnchor(before?.day_anchor), week_anchor: parseRiskAnchor(before?.week_anchor) };
  const afterState = { halt_flags: requireNormalizedHaltFlags(after.halt_flags),
    day_anchor: parseRiskAnchor(after.day_anchor), week_anchor: parseRiskAnchor(after.week_anchor) };
  new TradeRepository(db, scope).upsertRiskState(scope, after);
  for (const [index, change] of changes.entries()) {
    db.run(
      `INSERT INTO audit_events (mode, account_id, event_id, occurred_at, actor, action, entity_type, entity_id,
         request_id, before_state, after_state, reason_code, payload)
       VALUES (?, ?, ?, ?, ?, 'config.change', 'risk_state', ?, ?, ?, ?, ?, ?)`,
      [scope.mode, scope.account_id, `risk_state:${index}:${context.request_id}`, context.occurred_at, context.actor,
        `${scope.mode}:${scope.account_id}`, context.request_id, JSON.stringify(beforeState),
        JSON.stringify(afterState), change.reason_code, JSON.stringify(change.evidence)],
    );
  }
}

interface HealthyExchangeEvidence extends TradeScope {
  readonly status: 'healthy';
  readonly observed_at: string;
  readonly reference: string;
}

interface ReleaseApproval extends TradeScope {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
  readonly reference: string;
}

type VerifiedRelease = { readonly sync: HealthyExchangeEvidence } & (
  { readonly flag: 'daily_stop'; readonly approval: ReleaseApproval & { readonly kind: 'user_rearm' } } |
  { readonly flag: 'weekly_stop' | 'drawdown_stop'; readonly approval: ReleaseApproval & { readonly kind: 'manual_approval' } }
);

export interface ReleaseRiskRequest extends TradeScope, RiskAuditContext {
  readonly flag: HaltFlag;
  readonly evidence_id: string;
}

export interface RiskReleaseEvidencePort {
  readonly max_age_ms: number;
  verify(request: ReleaseRiskRequest): VerifiedRelease | null;
}

export function releaseAccountHalt(
  db: TradeTransactionalPort, request: ReleaseRiskRequest, evidencePort: RiskReleaseEvidencePort,
): boolean {
  return db.writeTransaction(() => {
    if (!riskReference(request.request_id) || !riskReference(request.evidence_id) ||
        !riskReference(request.actor) || wasRiskChangeApplied(db, request, request.request_id)) return false;
    const row = new TradeRepository(db, request).getRiskState(request);
    const normalized = normalizeHaltFlags(row?.halt_flags ?? null);
    if (!row || normalized.kind !== 'valid' || !normalized.halt_flags.split(',').includes(request.flag)) return false;
    const now = riskTime(request.occurred_at);
    if (!Number.isFinite(now)) return false;
    const periods = shanghaiRiskPeriods(request.occurred_at);
    if (parseRiskAnchor(row.day_anchor)?.period_start !== `${periods.day}T00:00:00+08:00` ||
        parseRiskAnchor(row.week_anchor)?.period_start !== `${periods.week}T00:00:00+08:00`) return false;
    const evidence = evidencePort.verify(request);
    if (!evidence?.sync || !evidence.approval || evidence.flag !== request.flag ||
        (request.flag === 'daily_stop' ? evidence.approval.kind !== 'user_rearm' : evidence.approval.kind !== 'manual_approval')) return false;
    const { sync, approval } = evidence;
    const syncAt = riskTime(sync.observed_at);
    const approvedAt = riskTime(approval.occurred_at);
    const stateAt = riskTime(row.updated_at);
    if (sync.status !== 'healthy' || !matchesRiskScope(sync, request) || !matchesRiskScope(approval, request) ||
        approval.actor !== request.actor || approval.request_id !== request.request_id ||
        !riskReference(sync.reference) || !riskReference(approval.reference) ||
        !Number.isFinite(stateAt) || !Number.isFinite(syncAt) || !Number.isFinite(approvedAt) ||
        !Number.isSafeInteger(evidencePort.max_age_ms) || evidencePort.max_age_ms < 0 ||
        syncAt < stateAt || approvedAt < syncAt || approvedAt > now || now - syncAt > evidencePort.max_age_ms) return false;
    const remaining = normalized.halt_flags.split(',').filter(flag => flag !== request.flag).join(',');
    writeRiskChanges(db, request, request, row,
      { ...row, halt_flags: remaining || 'none', updated_at: request.occurred_at },
      [{ reason_code: null, evidence: { flag: request.flag, evidence_id: request.evidence_id,
        sync: { status: sync.status, reference: sync.reference,
        observed_at: sync.observed_at }, approval: { kind: approval.kind, reference: approval.reference,
        actor: approval.actor, request_id: approval.request_id, occurred_at: approval.occurred_at } } }]);
    return true;
  });
}
