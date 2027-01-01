/**
 * 预算参数配置入口（#261，契约 v1 §4 A1–A6 / §5）。
 *
 * 主进程服务入口（不做界面）：绑定单一 `(mode, account_id)` 命名空间，独占一本
 * `CapitalBudgetBook`。`configure(scope, input)` 把底牌比例 `r` / 初始本金 `T0`
 * 的变更交给领域 `configure` 触发重算，并把 `toBudgetConfigAuditEvent` 产出的
 * `config.change` 经唯一强入口 `TradeRepository.appendAuditEvent` 真实落库。
 *
 * 原子性口径（A2）：
 * 1. 校验顺序固定：scope → 上下文形态 → 至少一个参数 → 事务内候选副本预演；
 * 2. 领域校验与重算只发生在候选副本（`book.clone()`）上，正式账本零触碰；
 * 3. 同 `request_id` 命中既有行按内容匹配判重放，不匹配抛 `trade_duplicate_id`；
 * 4. 参数未实际变化不写审计、不替换账本；
 * 5. 事务提交成功后才用候选副本替换正式账本；任何异常原样上抛，账本不变。
 *
 * 本服务不读时钟（`occurred_at` 全取自入参）、不读不写网络 / 文件 / 环境变量 /
 * 凭证、不写业务表（唯一写操作是追加一行 `config.change` 审计）。
 */

import { Decimal } from '../trade/decimal';
import { TradeError } from '../trade/errors';
import { makeScope, type TradeScope } from '../trade/modes';
import type { AuditEventRow, TradeRepository } from '../trade/repository';
import {
  CapitalBudgetBook,
  toBudgetConfigAuditEvent,
  type AvailableBalanceSource,
  type BudgetRecomputeRecord,
  type BudgetSnapshot,
  type BudgetStateDigest,
  type ConfigureBudgetInput,
} from '../trade/index';

/** `actor` / `request_id` 形态（与 #74 `CONTEXT_IDENTIFIER` 同口径）。 */
const CONTEXT_IDENTIFIER = /^[A-Za-z0-9_.:@-]{1,128}$/;

/** 幂等锚点（与 #72 / #224 同纪律：只按自己的 `action` + `entity_type` 判重放）。 */
const ACTION = 'config.change';
const ENTITY_TYPE = 'config';

export interface CapitalBudgetConfigServiceOptions {
  /** 审计写入口 + 幂等查重；须绑定同一 scope。 */
  readonly repository: TradeRepository;
  /** 本服务绑定的命名空间（构造账本与全部入口的绑定作用域）。 */
  readonly scope: TradeScope;
  /** 透传 CapitalBudgetBook 构造选项（沙盘缺省 1000；非沙盘必须显式提供 initial_capital）。 */
  readonly initial_capital?: string;
  readonly reserve_ratio?: string;
  readonly available_balance_source?: AvailableBalanceSource;
}

export interface BudgetConfigChangeResult {
  /** 参数是否实际发生变化（false ⇒ 未写审计）。 */
  readonly changed: boolean;
  /** 是否同 request_id 重放（true ⇒ 零新写、未重执行）。 */
  readonly duplicate: boolean;
  /** 本次落库的审计事件 id；未变化为 null；重放时为首次落库的 event_id。 */
  readonly audit_event_id: string | null;
  readonly before_state: BudgetStateDigest;
  readonly after_state: BudgetStateDigest;
  /** 调用结束时服务账本的当前快照。 */
  readonly snapshot: BudgetSnapshot;
}

/** 事务回调返回值：候选账本引用（仅实际变更时为非 null，提交后才替换正式账本）+ 结果。 */
interface ConfigureOutcome {
  readonly candidate: CapitalBudgetBook | null;
  readonly result: BudgetConfigChangeResult;
}

export class CapitalBudgetConfigService {
  private readonly scope: TradeScope;
  private readonly repository: TradeRepository;
  private book: CapitalBudgetBook;

  constructor(options: CapitalBudgetConfigServiceOptions) {
    // 构造期校验固定顺序：makeScope → repository.assertScope → new CapitalBudgetBook。
    this.scope = makeScope(options.scope.mode, options.scope.account_id);
    this.repository = options.repository;
    this.repository.assertScope(this.scope);
    this.book = new CapitalBudgetBook(this.scope, {
      initial_capital: options.initial_capital,
      reserve_ratio: options.reserve_ratio,
      available_balance_source: options.available_balance_source,
    });
  }

  /** 本服务绑定的命名空间。 */
  get boundScope(): TradeScope {
    return this.scope;
  }

  /** 只读：当前快照（作用域不符 → trade_scope_violation）。 */
  snapshot(scope: TradeScope): BudgetSnapshot {
    this.repository.assertScope(scope);
    return this.book.snapshot(scope);
  }

  /** 只读：正式账本的重算留痕副本（`book.history()` 已返回数组副本）。 */
  history(): readonly BudgetRecomputeRecord[] {
    return this.book.history();
  }

  /**
   * 写入预算参数变更：候选副本预演 → 事务内写审计 → 提交成功后替换正式账本。
   *
   * 参数未变化返回 `changed=false` 且不写审计；同 `request_id` 同内容重放返回
   * 首次落库的 `audit_event_id`（`duplicate=true`）；不同内容抛 `trade_duplicate_id`。
   * 任何异常原样上抛，正式账本与审计零写。
   */
  configure(scope: TradeScope, input: ConfigureBudgetInput): BudgetConfigChangeResult {
    this.repository.assertScope(scope);
    this.assertContext(input);
    if (input.reserve_ratio === undefined && input.initial_capital === undefined) {
      throw new TradeError(
        'trade_invalid_argument',
        '必须至少提供 reserve_ratio 或 initial_capital 之一',
        {},
      );
    }

    const outcome = this.repository.writeTransaction((): ConfigureOutcome => {
      // a. 候选副本预演：领域校验与重算全部作用在候选上，原账本零触碰。
      const candidate = this.book.clone();
      const record = candidate.configure(scope, input).last_record;
      if (record === null) {
        throw new Error('预算配置重算未产出留痕记录');
      }

      // b. 幂等查重：同 request_id 命中既有行 → 按内容匹配判重放或冲突。
      const prior = this.repository.findAuditEventByRequest(
        scope,
        input.request_id,
        ACTION,
        ENTITY_TYPE,
      );
      if (prior !== undefined) {
        return { candidate: null, result: this.replayOrConflict(prior, scope, input) };
      }

      // c. 参数未实际变化：不写审计、不替换账本，候选丢弃（正式账本不追加刷新留痕）。
      if (record.audit_action !== 'config.change') {
        return {
          candidate: null,
          result: {
            changed: false,
            duplicate: false,
            audit_event_id: null,
            before_state: record.before_state,
            after_state: record.after_state,
            snapshot: this.book.snapshot(scope),
          },
        };
      }

      // d. 实际变化：确定性 event_id + 逐列写入强入口（appendAuditEvent 补齐 reason_code=null）。
      const eventId = `config.change:capital_budget:${input.request_id}`;
      const event = toBudgetConfigAuditEvent(record, eventId);
      if (event === null) {
        throw new Error('配置变更记录未能产出审计事件');
      }
      this.repository.appendAuditEvent(scope, {
        event_id: event.event_id,
        occurred_at: event.occurred_at,
        actor: event.actor,
        request_id: event.request_id,
        action: event.action,
        entity_type: event.entity_type,
        entity_id: event.entity_id,
        before_state: event.before_state,
        after_state: event.after_state,
        reason_code: null,
        payload: event.payload,
      });
      return {
        candidate,
        result: {
          changed: true,
          duplicate: false,
          audit_event_id: eventId,
          before_state: record.before_state,
          after_state: record.after_state,
          snapshot: candidate.snapshot(scope),
        },
      };
    });

    // e. 只有事务提交成功后才替换正式账本；提交失败（异常上抛）时原账本不动。
    if (outcome.candidate !== null) {
      this.book = outcome.candidate;
    }
    return outcome.result;
  }

  /**
   * 命中既有 `config.change` 审计行时的重放判定（A4）。
   *
   * 内容匹配只看入参中已提供的字段与落库 `after_state` 的同名字段规范化值；
   * 不用 `payload.changes`（它含全部派生摘要字段）。匹配 → 重放首次结果（零写、
   * 不替换、不再执行 configure）；不匹配 → `trade_duplicate_id`。
   */
  private replayOrConflict(
    prior: AuditEventRow,
    scope: TradeScope,
    input: ConfigureBudgetInput,
  ): BudgetConfigChangeResult {
    if (prior.before_state === null || prior.after_state === null) {
      throw new Error('既有预算配置审计行缺少状态摘要');
    }
    const before = JSON.parse(prior.before_state) as BudgetStateDigest;
    const after = JSON.parse(prior.after_state) as BudgetStateDigest;
    const matches =
      (input.reserve_ratio === undefined ||
        Decimal.parse(input.reserve_ratio).toString() === after.reserve_ratio) &&
      (input.initial_capital === undefined ||
        Decimal.parse(input.initial_capital).toString() === after.initial_capital);
    if (!matches) {
      throw new TradeError('trade_duplicate_id', '同 request_id 已存在不同内容的预算配置变更', {
        request_id: input.request_id,
      });
    }
    return {
      changed: true,
      duplicate: true,
      audit_event_id: prior.event_id,
      before_state: before,
      after_state: after,
      snapshot: this.book.snapshot(scope),
    };
  }

  /** 上下文形态校验（与 #74 `assertContext` 原文同口径）。 */
  private assertContext(input: ConfigureBudgetInput): void {
    if (typeof input.actor !== 'string' || !CONTEXT_IDENTIFIER.test(input.actor)) {
      throw new TradeError('trade_invalid_argument', 'actor 必须是安全引用形态', {
        field: 'actor',
      });
    }
    if (typeof input.request_id !== 'string' || !CONTEXT_IDENTIFIER.test(input.request_id)) {
      throw new TradeError('trade_invalid_argument', 'request_id 必须是安全引用形态', {
        field: 'request_id',
      });
    }
    if (typeof input.occurred_at !== 'string' || !Number.isFinite(Date.parse(input.occurred_at))) {
      throw new TradeError('trade_invalid_argument', 'occurred_at 必须是可解析时间', {
        field: 'occurred_at',
      });
    }
  }
}
