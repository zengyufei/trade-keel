/**
 * 实盘托管配置与二次确认的主进程编排（REQ-T8-02 / #72，契约 v1.2 §6 / §7）。
 *
 * 交付「配置写入 / 二次确认 / 撤销 / 原子消费 / 是否可启用」四类只读或受限写操作：
 * - 审计只走 `TradeRepository.appendAuditEvent`（禁裸 SQL），复用它的事务能力；
 * - 配置 / 确认 / 撤销 / 消费与审计在**同一写事务**内：审计写失败则整体回滚并重抛；
 * - `entity_id` 与 before/after/payload 只出现脱敏账户，不落 `account_id` 明文与凭证键名；
 * - 事件时刻由构造参数 `now()` 注入，领域层不读时钟。
 *
 * 本票**不建启用入口/状态机**、不写 `enabled`、不新增 IPC 通道与 UI。
 */

import { createHash } from 'node:crypto';

import {
  assertManagedConfigInput,
  canonicalManagedConfigText,
  evaluateManagedConfigCompleteness,
  MANAGED_CONFIG_FIELDS,
  type ManagedConfigField,
  type ManagedConfigInput,
} from '../trade/managed-config';
import {
  ManagedConfigStore,
  type ManagedConfigContext,
} from '../trade/managed-config-store';
import { Decimal } from '../trade/decimal';
import { TradeError } from '../trade/errors';
import { makeScope, type TradeScope } from '../trade/modes';
import {
  TradeRepository,
  type AuditEventRow,
  type TradeTransactionalPort,
} from '../trade/repository';
import { maskLiveAccountId } from './live-health-view';

/** `actor` / `request_id` 形态（与 #67 `CONTEXT_IDENTIFIER` 同口径）。 */
const CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/;

/** 审计：复用既有六值 action 之一，按 entity_type + payload.kind 分义。 */
const ACTION = 'config.change';
const CONFIG_ENTITY_TYPE = 'managed_config';
const CONFIRMATION_ENTITY_TYPE = 'managed_config_confirmation';

/** 二次确认失效原因（`none` 仅出现在「配置完整」的返回分支）。 */
export type ManagedConfirmationReason =
  | 'none'
  | 'missing'
  | 'expired'
  | 'digest_mismatch'
  | 'consumed'
  | 'revoked';

/** 因确认不可用而拒绝启用时的本地原因（不新增领域码）。 */
export type ManagedConsumeUnavailableReason = 'managed_confirmation_unavailable';

export type ManagedEnablementResult =
  | {
      readonly config_complete: true;
      readonly missing: readonly [];
      readonly confirmation_valid: boolean;
      readonly confirmation_reason: ManagedConfirmationReason;
    }
  | {
      readonly config_complete: false;
      readonly missing: readonly ManagedConfigField[];
      readonly confirmation_valid: false;
      readonly confirmation_reason: Exclude<ManagedConfirmationReason, 'none'>;
    };

export interface ManagedConfigServiceOptions {
  /** 与本作用域同库的 SQL 端口（须具备事务能力）。 */
  readonly db: TradeTransactionalPort;
  readonly scope: TradeScope;
  /** 可选：注入仓储（测试用于注入 `appendAuditEvent` 抛错）；缺省按 `db + scope` 构造。 */
  readonly repository?: TradeRepository;
  /** 事件时刻来源；缺省取真实时间（测试注入固定值）。 */
  readonly now?: () => string;
}

/** 审计用的逐字段快照：只含字段值，`account` 为脱敏形态。 */
interface ManagedConfigSnapshot {
  readonly account: string;
  readonly mode: string;
  readonly strategy: string | null;
  readonly whitelist: readonly string[];
  readonly budget: string | null;
  readonly leverage: string | null;
  readonly on_disconnect: string | null;
}

/** sha256(规范化配置文本)：UTF-8 输入、小写 hex 输出。 */
export function managedConfigDigest(canonicalText: string): string {
  return createHash('sha256').update(canonicalText, 'utf8').digest('hex');
}

/** 比例规范化（8 位小数）；无法解析时保留原值，保证快照总可生成。 */
function normalizedRatio(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  try {
    return Decimal.parse(value).toString();
  } catch {
    return value;
  }
}

/** 白名单规范化为稳定字符串序列（与纯函数模块摘要口径一致）。 */
function snapshotWhitelist(
  whitelist: readonly { readonly base_ccy: string; readonly product: string }[],
): string[] {
  return whitelist
    .map(entry => `${entry.base_ccy}:${entry.product}`)
    .slice()
    .sort();
}

function snapshotOfInput(
  scope: TradeScope,
  input: ManagedConfigInput,
  whitelist: readonly { readonly base_ccy: string; readonly product: string }[],
): ManagedConfigSnapshot {
  return {
    account: maskLiveAccountId(scope.account_id),
    mode: scope.mode,
    strategy: input.strategy,
    whitelist: snapshotWhitelist(whitelist),
    budget: normalizedRatio(input.reserve_ratio),
    leverage: input.leverage,
    on_disconnect: input.on_disconnect,
  };
}

function snapshotOfRecord(
  record: ManagedConfigInput & { readonly mode: string; readonly account_id: string },
  whitelist: readonly { readonly base_ccy: string; readonly product: string }[],
): ManagedConfigSnapshot {
  return {
    account: maskLiveAccountId(record.account_id),
    mode: record.mode,
    strategy: (record.strategy as string | null) ?? null,
    whitelist: snapshotWhitelist(whitelist),
    budget: normalizedRatio(record.reserve_ratio),
    leverage: (record.leverage as string | null) ?? null,
    on_disconnect: (record.on_disconnect as string | null) ?? null,
  };
}

/** 幂等比较用的「输入内容签名」：只看会写入的四个字段，不受白名单漂移影响。 */
function inputContentSignature(input: Record<string, unknown>): string {
  // 输入用 `reserve_ratio`，审计快照用 `budget`；两处取同一比例口径。
  const ratio = input.reserve_ratio !== undefined ? input.reserve_ratio : input.budget;
  return JSON.stringify([
    typeof input.strategy === 'string' ? input.strategy : null,
    normalizedRatio(ratio),
    typeof input.leverage === 'string' ? input.leverage : null,
    typeof input.on_disconnect === 'string' ? input.on_disconnect : null,
  ]);
}

/** 从既有审计 `payload` 取 `kind`；不可解析返回 `null`。 */
function auditPayloadKind(payload: string | null): string | null {
  if (payload === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || !('kind' in parsed)) {
    return null;
  }
  const kind = (parsed as Record<string, unknown>).kind;
  return typeof kind === 'string' ? kind : null;
}

/** 从既有审计 `after_state` 取同一签名；不可解析返回 `null`（按「内容不同」处理）。 */
function auditContentSignature(afterState: string | null): string | null {
  if (afterState === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(afterState);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') {
    return null;
  }
  return inputContentSignature(parsed as Record<string, unknown>);
}

/** 逐字段 `fields_changed`：`before=null`（首写）视为七项全变。 */
function fieldsChanged(
  before: ManagedConfigSnapshot | null,
  after: ManagedConfigSnapshot,
): ManagedConfigField[] {
  return MANAGED_CONFIG_FIELDS.filter(field => {
    const left = before === null ? undefined : before[field];
    return JSON.stringify(left) !== JSON.stringify(after[field]);
  });
}

export class ManagedConfigService {
  private readonly scope: TradeScope;
  private readonly repository: TradeRepository;
  private readonly store: ManagedConfigStore;
  private readonly now: () => string;

  constructor(options: ManagedConfigServiceOptions) {
    this.scope = makeScope(options.scope.mode, options.scope.account_id);
    if (this.scope.mode !== 'live') {
      throw new TradeError('trade_invalid_argument', '托管配置只接受实盘命名空间', {
        field: 'mode',
      });
    }
    this.repository = options.repository ?? new TradeRepository(options.db, this.scope);
    this.repository.assertScope(this.scope);
    this.store = new ManagedConfigStore(options.db, this.scope);
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 本服务绑定的命名空间。 */
  get boundScope(): TradeScope {
    return this.scope;
  }

  /**
   * 只读判定：配置是否完整、二次确认是否仍有效。
   *
   * 配置不完整时确认一律无效（fail-closed）；`missing` 只给字段名。
   */
  validateEnablement(scope: TradeScope, at: string): ManagedEnablementResult {
    this.assertContextTime(at, 'at');
    this.repository.assertScope(scope);
    const record = this.store.read();
    const whitelist = this.store.listWhitelist();
    const completeness = evaluateManagedConfigCompleteness(record, whitelist);
    const confirmation = this.store.readConfirmation();
    const digest =
      record !== null && completeness.complete
        ? managedConfigDigest(canonicalManagedConfigText(record, whitelist))
        : null;
    const reason = this.confirmationReason(confirmation, digest, at);
    if (!completeness.complete) {
      const incompleteReason: Exclude<ManagedConfirmationReason, 'none'> =
        reason === 'none' ? 'missing' : reason;
      return {
        config_complete: false,
        missing: completeness.missing,
        confirmation_valid: false,
        confirmation_reason: incompleteReason,
      };
    }
    return {
      config_complete: true,
      missing: [],
      confirmation_valid: reason === 'none',
      confirmation_reason: reason,
    };
  }

  /**
   * 写入配置：单写事务内「幂等判定 → 读前值 → 校验 → UPSERT → 写审计 → 删确认行」。
   * 同 `request_id` 不同内容 → `trade_duplicate_id`；同一失败即整事务回滚。
   */
  setConfig(input: ManagedConfigContext & ManagedConfigInput): { readonly audit_event_id: string } {
    this.assertContext(input);
    return this.repository.writeTransaction(() => {
      const prior = this.repository.findAuditEventByRequest(
        this.scope,
        input.request_id,
        ACTION,
        CONFIG_ENTITY_TYPE,
      );
      if (prior !== undefined) {
        const priorSignature = auditContentSignature(prior.after_state);
        const nextSignature = inputContentSignature(input as unknown as Record<string, unknown>);
        if (priorSignature !== null && priorSignature === nextSignature) {
          return { audit_event_id: prior.event_id };
        }
        throw new TradeError('trade_duplicate_id', '同 request_id 已存在不同内容的配置写入', {
          request_id: input.request_id,
        });
      }

      const beforeRecord = this.store.read();
      const whitelist = this.store.listWhitelist();
      const before =
        beforeRecord === null ? null : snapshotOfRecord(beforeRecord, whitelist);

      const validated = assertManagedConfigInput(input);

      this.store.upsert(validated, input);

      const after = snapshotOfInput(this.scope, validated, whitelist);
      const eventId = `config.change:managed_config:${input.request_id}`;
      this.appendAudit({
        event_id: eventId,
        occurred_at: input.occurred_at,
        actor: input.actor,
        action: ACTION,
        entity_type: CONFIG_ENTITY_TYPE,
        entity_id: this.entityId(),
        request_id: input.request_id,
        before_state: before === null ? null : JSON.stringify(before),
        after_state: JSON.stringify(after),
        reason_code: null,
        payload: JSON.stringify({
          kind: 'managed_config_change',
          fields_changed: fieldsChanged(before, after),
        }),
      });
      return { audit_event_id: eventId };
    });
  }

  /**
   * 创建二次确认：仅当配置完整才允许；`expires_at` 必须可解析且晚于确认时刻。
   * 覆盖同账户旧确认；`digest = sha256(规范化配置文本)`。
   */
  confirm(
    input: ManagedConfigContext & { readonly expires_at: string },
  ): { readonly audit_event_id: string; readonly digest: string } {
    this.assertContext(input);
    this.assertContextTime(input.expires_at, 'expires_at');
    const confirmedAt = this.now();
    this.assertContextTime(confirmedAt, 'now');
    if (Date.parse(input.expires_at) <= Date.parse(confirmedAt)) {
      throw new TradeError('trade_invalid_argument', '确认有效期必须晚于确认时刻', {
        field: 'expires_at',
      });
    }
    return this.repository.writeTransaction(() => {
      const prior = this.repository.findAuditEventByRequest(
        this.scope,
        input.request_id,
        ACTION,
        CONFIRMATION_ENTITY_TYPE,
      );
      this.assertRequestKind(prior, 'managed_confirmation', input.request_id);
      if (prior !== undefined) {
        // 同 kind 重放：仅当确认行仍属该 request_id 才返回原结果；配置写入已删行
        // 或已被后续确认覆盖时状态已前移，必须换新 request_id。
        const existing = this.store.readConfirmation();
        if (existing === null || existing.request_id !== input.request_id) {
          throw new TradeError('trade_duplicate_id', '同 request_id 的确认已失效，需新的 request_id', {
            request_id: input.request_id,
          });
        }
        return { audit_event_id: prior.event_id, digest: existing.config_digest };
      }

      const record = this.store.read();
      const whitelist = this.store.listWhitelist();
      const completeness = evaluateManagedConfigCompleteness(record, whitelist);
      if (record === null || !completeness.complete) {
        throw new TradeError('trade_invalid_argument', '托管配置不完整，禁止二次确认', {
          field: 'managed_config_incomplete',
        });
      }

      const digest = managedConfigDigest(canonicalManagedConfigText(record, whitelist));
      this.store.writeConfirmation(digest, {
        confirmed_at: confirmedAt,
        expires_at: input.expires_at,
        request_id: input.request_id,
      });

      const eventId = `config.change:managed_confirmation:confirm:${input.request_id}`;
      this.appendAudit({
        event_id: eventId,
        occurred_at: input.occurred_at,
        actor: input.actor,
        action: ACTION,
        entity_type: CONFIRMATION_ENTITY_TYPE,
        entity_id: this.entityId(),
        request_id: input.request_id,
        before_state: JSON.stringify({ confirmed: false }),
        after_state: JSON.stringify({ confirmed: true, expires_at: input.expires_at }),
        reason_code: null,
        payload: JSON.stringify({ kind: 'managed_confirmation' }),
      });
      return { audit_event_id: eventId, digest };
    });
  }

  /** 撤销确认：删除确认行并写一条 `managed_confirmation_revoke` 审计。 */
  revoke(input: ManagedConfigContext): { readonly audit_event_id: string } {
    this.assertContext(input);
    return this.repository.writeTransaction(() => {
      const prior = this.repository.findAuditEventByRequest(
        this.scope,
        input.request_id,
        ACTION,
        CONFIRMATION_ENTITY_TYPE,
      );
      this.assertRequestKind(prior, 'managed_confirmation_revoke', input.request_id);
      if (prior !== undefined) {
        // 同 kind 重放：仅当确认行仍不存在才返回原结果；之后又有新确认时不得删除它。
        if (this.store.readConfirmation() !== null) {
          throw new TradeError('trade_duplicate_id', '撤销后已出现新确认，需新的 request_id', {
            request_id: input.request_id,
          });
        }
        return { audit_event_id: prior.event_id };
      }

      this.store.revokeConfirmation();
      const eventId = `config.change:managed_confirmation:revoke:${input.request_id}`;
      this.appendAudit({
        event_id: eventId,
        occurred_at: input.occurred_at,
        actor: input.actor,
        action: ACTION,
        entity_type: CONFIRMATION_ENTITY_TYPE,
        entity_id: this.entityId(),
        request_id: input.request_id,
        before_state: JSON.stringify({ confirmed: true }),
        after_state: JSON.stringify({ confirmed: false }),
        reason_code: null,
        payload: JSON.stringify({ kind: 'managed_confirmation_revoke' }),
      });
      return { audit_event_id: eventId };
    });
  }

  /**
   * 原子消费（供 #224 启用）：影响 1 行 = 唯一赢家；0 行 → `ok:false`（不抛、不包装）。
   *
   * 成功时在同一事务内写一条 `managed_confirmation_consume` 审计；审计失败整事务回滚，
   * 消费标记随回滚消失，修复后同 `request_id` 重试可成功且只落一条审计。
   */
  consume(
    input: ManagedConfigContext,
  ):
    | { readonly ok: true; readonly audit_event_id: string }
    | { readonly ok: false; readonly reason: ManagedConsumeUnavailableReason } {
    this.assertContext(input);
    const at = this.now();
    this.assertContextTime(at, 'now');
    return this.repository.writeTransaction(() => {
      const prior = this.repository.findAuditEventByRequest(
        this.scope,
        input.request_id,
        ACTION,
        CONFIRMATION_ENTITY_TYPE,
      );
      this.assertRequestKind(prior, 'managed_confirmation_consume', input.request_id);
      if (prior !== undefined) {
        // 同 kind 重放：已消费成功过，按不可用返回、零新增审计（不抛）。
        return { ok: false as const, reason: 'managed_confirmation_unavailable' as const };
      }

      const record = this.store.read();
      const whitelist = this.store.listWhitelist();
      const completeness = evaluateManagedConfigCompleteness(record, whitelist);
      if (record === null || !completeness.complete) {
        return { ok: false as const, reason: 'managed_confirmation_unavailable' as const };
      }

      const digest = managedConfigDigest(canonicalManagedConfigText(record, whitelist));
      const won = this.store.consumeConfirmation(digest, {
        consumed_at: at,
        request_id: input.request_id,
        at,
      });
      if (!won) {
        return { ok: false as const, reason: 'managed_confirmation_unavailable' as const };
      }

      const eventId = `config.change:managed_confirmation:consume:${input.request_id}`;
      this.appendAudit({
        event_id: eventId,
        occurred_at: input.occurred_at,
        actor: input.actor,
        action: ACTION,
        entity_type: CONFIRMATION_ENTITY_TYPE,
        entity_id: this.entityId(),
        request_id: input.request_id,
        before_state: JSON.stringify({ consumed: false }),
        after_state: JSON.stringify({ consumed: true }),
        reason_code: null,
        payload: JSON.stringify({
          kind: 'managed_confirmation_consume',
          consumed_request_id: input.request_id,
        }),
      });
      return { ok: true as const, audit_event_id: eventId };
    });
  }

  /** 确认类入口守卫：同一 request_id 只能用于同一种确认类操作（按 `payload.kind` 隔离）。 */
  private assertRequestKind(
    prior: AuditEventRow | undefined,
    expectedKind: string,
    requestId: string,
  ): void {
    if (prior === undefined) {
      return;
    }
    if (auditPayloadKind(prior.payload) !== expectedKind) {
      throw new TradeError('trade_duplicate_id', '同 request_id 已用于不同的确认类操作', {
        request_id: requestId,
      });
    }
  }

  private entityId(): string {
    return `${this.scope.mode}:${maskLiveAccountId(this.scope.account_id)}`;
  }

  private assertContext(input: ManagedConfigContext): void {
    if (typeof input.actor !== 'string' || !CONTEXT_IDENTIFIER.test(input.actor)) {
      throw new TradeError('trade_invalid_argument', 'actor 形态非法', { field: 'actor' });
    }
    if (typeof input.request_id !== 'string' || !CONTEXT_IDENTIFIER.test(input.request_id)) {
      throw new TradeError('trade_invalid_argument', 'request_id 形态非法', {
        field: 'request_id',
      });
    }
    this.assertContextTime(input.occurred_at, 'occurred_at');
  }

  private assertContextTime(value: string, field: string): void {
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
      throw new TradeError('trade_invalid_argument', `${field} 时刻不可解析`, { field });
    }
  }

  private confirmationReason(
    row: { readonly config_digest: string; readonly expires_at: string; readonly consumed_at: string | null } | null,
    digest: string | null,
    at: string,
  ): ManagedConfirmationReason {
    if (row === null) {
      // 撤销会删除确认行。「已撤销」与「从未确认」都呈现为无行，凭最近一条确认类
      // 审计的 `payload.kind` 区分：最近动作是撤销 → `revoked`，否则 → `missing`。
      return this.latestConfirmationKind() === 'managed_confirmation_revoke' ? 'revoked' : 'missing';
    }
    const atMs = Date.parse(at);
    const expiresMs = Date.parse(row.expires_at);
    if (Number.isFinite(expiresMs) && atMs >= expiresMs) {
      return 'expired';
    }
    if (digest === null || row.config_digest !== digest) {
      return 'digest_mismatch';
    }
    if (row.consumed_at !== null) {
      return 'consumed';
    }
    return 'none';
  }

  /** 最近一条确认类审计的 `payload.kind`（只读；用于区分撤销与从未确认）。 */
  private latestConfirmationKind(): string | null {
    const events = this.repository.listAuditEvents(this.scope, {
      entity_type: CONFIRMATION_ENTITY_TYPE,
      limit: 1000,
    });
    const last = events[events.length - 1];
    if (last === undefined || last.payload === null) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(last.payload);
      if (parsed !== null && typeof parsed === 'object' && 'kind' in parsed) {
        const kind = (parsed as Record<string, unknown>).kind;
        return typeof kind === 'string' ? kind : null;
      }
    } catch {
      return null;
    }
    return null;
  }

  private appendAudit(input: Omit<AuditEventRow, keyof TradeScope>): void {
    this.repository.appendAuditEvent(this.scope, input);
  }
}
