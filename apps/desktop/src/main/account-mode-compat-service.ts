/**
 * T7 账户模式只读兼容核对（REQ-T7-06 / #69）—— **主进程编排**。
 *
 * 本模块交付的是**只读兼容性核对与差异清单**的编排：
 *
 * - **端口装配**：只读读取账户模式与产品模式（`readAccountMode` / `readProductModes`）；
 * - **信封校验**：`mode` / `account_id` 与请求 scope 不符即 fail closed；
 * - **审计编排**：结论只落 `audit_events`，不落任何业务表。
 *
 * 硬纪律（契约 v1 §3 / §5.2）：
 *
 * 1. **只读**：不调用任何交易写方法，不调用任何账户配置写方法，不改交易所设置，
 *    不读真实凭证，不建托管任务，不含提币 / 划转。
 * 2. **审计只走** `TradeRepository.appendAuditEvent`（禁裸 SQL）；处理 `inTransaction()`
 *    避免嵌套事务。
 * 3. **不新增**审计 action、不新增领域错误码：`account_mode_incompatible` 只是审计
 *    `reason_code` 字符串。
 * 4. **fail-closed**：端口异常 / 缺项 / 未确认 / 信封不符 ⇒ 全部产品拒，
 *    不得把异常吞成「兼容」。
 */

import {
  detectAccountModeEnvelopeMismatch,
  evaluateAccountModeCompatibility,
  type LiveAccountModeCompatibilityReport,
  type LiveAccountModeEntity,
  type LiveAccountModeReadOnlyPort,
  type LiveProductModeEntity,
} from '../trade/account-mode-compat';
import { TradeError } from '../trade/errors';
import { type LiveSnapshot } from '../trade/live-sync';
import { makeScope, scopeEquals, type TradeScope } from '../trade/modes';
import { type AuditEventRow, type TradeRepository } from '../trade/repository';

/** 审计事件语义：账户模式只读兼容核对。 */
const COMPAT_ENTITY_TYPE = 'live_account_mode_compat';

/** `actor` / `request_id` 形态（契约 §6）。 */
const CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/;

// ============================================================ 上下文与类型

export interface LiveAccountModeCompatContext {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
}

export interface LiveAccountModeCompatOptions {
  /** 用于 `appendAuditEvent` / `findAuditEventByRequest`；同时提供命名空间。 */
  readonly repository: TradeRepository;
  /** 只读端口（类型上无任何写方法）。 */
  readonly port: LiveAccountModeReadOnlyPort;
  /** 核对所在命名空间；必须与仓储绑定作用域一致。 */
  readonly scope: TradeScope;
  readonly now?: () => string;
}

export interface LiveAccountModeCompatOutcome {
  readonly report: LiveAccountModeCompatibilityReport;
  readonly audit_event_id: string;
}

/** 校验演练上下文（actor / request_id / occurred_at），不合格即拒。 */
function assertContext(context: LiveAccountModeCompatContext): void {
  if (typeof context.actor !== 'string' || !CONTEXT_IDENTIFIER.test(context.actor)) {
    throw new TradeError('trade_invalid_argument', 'actor 必须是安全引用形态', {
      field: 'actor',
    });
  }
  if (typeof context.request_id !== 'string' || !CONTEXT_IDENTIFIER.test(context.request_id)) {
    throw new TradeError('trade_invalid_argument', 'request_id 必须是安全引用形态', {
      field: 'request_id',
    });
  }
  if (
    typeof context.occurred_at !== 'string' ||
    !Number.isFinite(Date.parse(context.occurred_at))
  ) {
    throw new TradeError('trade_invalid_argument', 'occurred_at 必须是可解析时间', {
      field: 'occurred_at',
    });
  }
}

/** 命名空间标签：只带模式名与账户号长度，不回显账户号本身。 */
function entityIdOf(scope: TradeScope): string {
  return `${scope.mode}:${scope.account_id}`;
}

// ============================================================ 合成只读端口

/** 合成端口的调用统计（写调用必须恒为 0）。 */
export interface StaticAccountModePortStats {
  readonly read_calls: number;
  readonly write_calls: number;
}

export interface StaticAccountModePort extends LiveAccountModeReadOnlyPort {
  readonly stats: StaticAccountModePortStats;
}

export interface StaticAccountModePortOptions {
  /** 账户模式快照（`null` = 未取得）。 */
  readonly account: LiveSnapshot<LiveAccountModeEntity> | null;
  /** 产品模式快照（`null` = 未取得）。 */
  readonly products: LiveSnapshot<LiveProductModeEntity> | null;
  /** 端口整体抛错（模拟只读读取失败）。 */
  readonly fail?: boolean;
  /** 覆盖返回信封的 `account_id`（用于演练信封不符场景）。 */
  readonly envelope_account_id?: string;
}

/** 端口允许被读取的成员；其余成员一律计为「写调用」。 */
const STATIC_PORT_MEMBERS = new Set([
  'name',
  'writable',
  'stats',
  'readAccountMode',
  'readProductModes',
]);

/**
 * 合成只读账户模式端口（**只用于演练与测试**）。
 *
 * - 只回放调用方给的合成快照，**没有写方法**；
 * - 统计「任何非只读成员的访问」为写调用并抛 `trade_invalid_argument`；
 * - 跨命名空间读取按 `trade_scope_violation` 拒绝。
 */
export function createStaticAccountModePort(
  scope: TradeScope,
  options: StaticAccountModePortOptions,
): StaticAccountModePort {
  const bound = makeScope(scope.mode, scope.account_id);
  const stats = { read_calls: 0, write_calls: 0 };
  const envelopeAccountId = options.envelope_account_id ?? bound.account_id;
  const retarget = <T>(snapshot: LiveSnapshot<T> | null): LiveSnapshot<T> | null =>
    snapshot === null
      ? null
      : {
          ...snapshot,
          account_id: envelopeAccountId,
        };
  const account = retarget(options.account);
  const products = retarget(options.products);
  const target = {
    name: 'okx-live-static-account-mode-readonly',
    writable: false as const,
    stats,
    readAccountMode(queryScope: TradeScope): Promise<LiveSnapshot<LiveAccountModeEntity>> {
      if (!scopeEquals(queryScope, bound)) {
        return Promise.reject(
          new TradeError('trade_scope_violation', '跨交易模式的读写一律拒绝', {
            expected_mode: bound.mode,
            actual_mode: queryScope.mode,
          }),
        );
      }
      if (options.fail === true) {
        return Promise.reject(
          new TradeError('trade_invalid_argument', '账户模式只读读取失败', {
            step: 'read_account_mode',
          }),
        );
      }
      stats.read_calls += 1;
      if (account === null) {
        return Promise.reject(
          new TradeError('trade_invalid_argument', '账户模式快照不可用', {
            step: 'read_account_mode',
          }),
        );
      }
      return Promise.resolve(account);
    },
    readProductModes(queryScope: TradeScope): Promise<LiveSnapshot<LiveProductModeEntity>> {
      if (!scopeEquals(queryScope, bound)) {
        return Promise.reject(
          new TradeError('trade_scope_violation', '跨交易模式的读写一律拒绝', {
            expected_mode: bound.mode,
            actual_mode: queryScope.mode,
          }),
        );
      }
      if (options.fail === true) {
        return Promise.reject(
          new TradeError('trade_invalid_argument', '产品模式只读读取失败', {
            step: 'read_product_modes',
          }),
        );
      }
      stats.read_calls += 1;
      if (products === null) {
        return Promise.reject(
          new TradeError('trade_invalid_argument', '产品模式快照不可用', {
            step: 'read_product_modes',
          }),
        );
      }
      return Promise.resolve(products);
    },
  };
  const guarded = new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === 'string' && !STATIC_PORT_MEMBERS.has(property)) {
        stats.write_calls += 1;
        throw new TradeError('trade_invalid_argument', '只读账户模式端口不存在写方法', {
          field: property,
        });
      }
      return Reflect.get(object, property, receiver);
    },
    set(object, property, _value) {
      if (typeof property === 'string') stats.write_calls += 1;
      throw new TradeError('trade_invalid_argument', '只读账户模式端口不可修改', {
        field: String(property),
      });
    },
  });
  return guarded as unknown as StaticAccountModePort;
}

// ============================================================ 服务

/**
 * 账户模式只读兼容核对服务。
 *
 * 顺序固定（契约 §5.2）：`readAccountMode` → `readProductModes` → **信封校验** →
 * `evaluateAccountModeCompatibility` → 写审计 → 返回。
 *
 * 命名空间来自仓储绑定作用域；只接受 `live`（本票只做只读模式核对）。
 */
export class LiveAccountModeCompatService {
  private readonly boundScope: TradeScope;
  private readonly repository: TradeRepository;
  private readonly port: LiveAccountModeReadOnlyPort;
  private readonly now: () => string;

  constructor(options: LiveAccountModeCompatOptions) {
    this.repository = options.repository;
    this.boundScope = makeScope(options.scope.mode, options.scope.account_id);
    if (!scopeEquals(this.boundScope, options.repository.scope)) {
      throw new TradeError('trade_scope_violation', '核对作用域与仓储绑定作用域不一致', {
        expected_mode: this.boundScope.mode,
      });
    }
    if (this.boundScope.mode !== 'live') {
      throw new TradeError('trade_invalid_argument', '账户模式核对只接受实盘命名空间', {
        mode_length: this.boundScope.mode.length,
      });
    }
    this.port = options.port;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 核对所在命名空间。 */
  get scope(): TradeScope {
    return this.boundScope;
  }

  /**
   * 执行一次只读兼容核对并落审计。
   *
   * - 端口读取抛错 ⇒ 视为未知（`unknown_state=true`、全部产品拒），**不得**吞成「兼容」；
   * - 信封 `mode` / `account_id` 与 scope 不符 ⇒ 同样 fail closed；
   * - 审计写失败 ⇒ 抛错（不返回半结论）；本票无状态变更，无需回滚。
   */
  async check(input: LiveAccountModeCompatContext): Promise<LiveAccountModeCompatOutcome> {
    // 上下文缺 `occurred_at` 时以服务时钟兜底；取值仍须可解析（否则拒）。
    const occurredAt = typeof input.occurred_at === 'string' ? input.occurred_at : this.now();
    assertContext({ ...input, occurred_at: occurredAt });
    const scope = this.boundScope;

    // ---- 只读读取：任一读取失败 ⇒ 整体未知 ----
    let account: LiveSnapshot<LiveAccountModeEntity> | null = null;
    let products: LiveSnapshot<LiveProductModeEntity> | null = null;
    try {
      account = await this.port.readAccountMode(scope);
    } catch {
      account = null;
    }
    try {
      products = await this.port.readProductModes(scope);
    } catch {
      products = null;
    }
    if (account === null || products === null) {
      account = null;
      products = null;
    }

    // ---- 信封校验 ----
    const scopeMismatch = detectAccountModeEnvelopeMismatch(scope, account, products);

    // ---- 判定 ----
    const report = evaluateAccountModeCompatibility({
      scope,
      account,
      products,
      scope_mismatch: scopeMismatch,
    });

    // ---- 幂等：同 request_id 不重复落库 ----
    const prior = this.findPriorEvent(input.request_id);
    if (prior !== undefined) {
      return { report, audit_event_id: prior.event_id };
    }

    // ---- 写审计 ----
    const action = report.compatible ? 'config.change' : 'risk.reject';
    const reasonCode = report.compatible
      ? null
      : report.unknown_state
        ? 'unknown_state_reconcile_required'
        : 'account_mode_incompatible';
    const eventId = `${action}:account_mode:${input.request_id}`;
    const productPayload = report.products.map(product => ({
      inst_id: product.inst_id,
      inst_type: product.inst_type,
      compatible: product.compatible,
    }));
    const payload = JSON.stringify({
      status: report.compatible ? 'compatible' : report.unknown_state ? 'unknown' : 'incompatible',
      products: productPayload,
      differences: report.differences.map(difference => ({
        scope_dim: difference.scope_dim,
        inst_id: difference.inst_id,
        field: difference.field,
        actual: difference.actual,
        expected: difference.expected,
        kind: difference.kind,
      })),
    });
    const afterState = report.compatible
      ? JSON.stringify({ status: 'compatible', products: productPayload })
      : null;

    this.appendAudit({
      event_id: eventId,
      occurred_at: occurredAt,
      actor: input.actor,
      action,
      entity_type: COMPAT_ENTITY_TYPE,
      entity_id: entityIdOf(scope),
      request_id: input.request_id,
      before_state: null,
      after_state: afterState,
      reason_code: reasonCode,
      payload,
    });
    return { report, audit_event_id: eventId };
  }

  /** 按两个动作面查同一 `request_id` 的既有事件。 */
  private findPriorEvent(requestId: string): AuditEventRow | undefined {
    const scope = this.boundScope;
    return (
      this.repository.findAuditEventByRequest(
        scope,
        requestId,
        'config.change',
        COMPAT_ENTITY_TYPE,
      ) ??
      this.repository.findAuditEventByRequest(
        scope,
        requestId,
        'risk.reject',
        COMPAT_ENTITY_TYPE,
      )
    );
  }

  /** 审计写入：只走强入口；已在事务内则复用（避免嵌套事务）。 */
  private appendAudit(input: Omit<AuditEventRow, keyof TradeScope>): void {
    const scope = this.boundScope;
    const write = (): void => {
      this.repository.appendAuditEvent(scope, input);
    };
    if (this.repository.inTransaction()) {
      write();
      return;
    }
    this.repository.writeTransaction(write);
  }
}
