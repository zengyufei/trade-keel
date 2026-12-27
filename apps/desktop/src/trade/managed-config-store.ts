/**
 * 实盘托管配置与二次确认记录的存储层（#72 契约 v1.2 §6 / §11）。
 *
 * 硬纪律：
 * 1. **作用域绑定**：构造时绑定 `(mode, account_id)`，所有读写都带作用域；
 * 2. **SQL 唯一入口**：`managed_config` / `managed_config_confirmation` 的 DML
 *    只出现在本文件（新测试内的静态守卫锁定）；
 * 3. **无审计**：本层不写 `audit_events`，审计由主进程 `ManagedConfigService` 编排；
 * 4. **白名单只引用**：`instrument_authorizations` 的读取走既有仓储，本层不建第二张白名单表；
 * 5. **事务**：方法本身不嵌套事务；调用方已在写事务内则复用，否则自开一层，保证两条
 *    语句（如 UPSERT + 删除确认行）原子生效。
 */

import { assertManagedConfigInput, type ManagedConfigInput, type ManagedConfigRecord } from './managed-config';
import { makeScope, type TradeScope } from './modes';
import { TradeRepository, type TradeTransactionalPort } from './repository';

/** 写路径上下文：`occurred_at` 用作配置行的 `updated_at`。 */
export interface ManagedConfigContext {
  readonly actor: string;
  readonly request_id: string;
  readonly occurred_at: string;
}

/** 确认记录行（含消费与撤销所需的全部字段）。 */
export interface ManagedConfirmationRow {
  readonly mode: string;
  readonly account_id: string;
  readonly config_digest: string;
  readonly confirmed_at: string;
  readonly expires_at: string;
  readonly consumed_at: string | null;
  readonly consumed_request_id: string | null;
  readonly request_id: string;
}

type ManagedConfigDbRow = {
  readonly mode: string;
  readonly account_id: string;
  readonly strategy: string | null;
  readonly reserve_ratio: string | null;
  readonly leverage: string | null;
  readonly on_disconnect: string | null;
  readonly updated_at: string;
};

type ManagedConfirmationDbRow = ManagedConfirmationRow;

export class ManagedConfigStore {
  private readonly db: TradeTransactionalPort;
  private readonly scope: TradeScope;
  private readonly repository: TradeRepository;

  constructor(db: TradeTransactionalPort, scope: TradeScope) {
    this.db = db;
    this.scope = makeScope(scope.mode, scope.account_id);
    this.repository = new TradeRepository(db, this.scope);
  }

  /** 本存储绑定的命名空间。 */
  get boundScope(): TradeScope {
    return this.scope;
  }

  /** 跨作用域访问一律拒绝（与 `TradeRepository` 同一纪律）。 */
  assertScope(scope: TradeScope): void {
    this.repository.assertScope(scope);
  }

  /** 已在调用方写事务内则复用，避免驱动的嵌套事务守卫。 */
  private inWrite<T>(body: () => T): T {
    if (this.repository.inTransaction()) {
      return body();
    }
    return this.repository.writeTransaction(body);
  }

  /**
   * 读取当前配置；缺行返回 `null`（缺行 = 未配置，不返回默认值）。
   *
   * 值域字段在库中可为 `NULL`（用于表达缺项），映射为记录后由
   * `evaluateManagedConfigCompleteness` 在运行时判定，故此处按持久化形态返回。
   */
  read(): ManagedConfigRecord | null {
    const row = this.db.get<ManagedConfigDbRow>(
      `SELECT mode, account_id, strategy, reserve_ratio, leverage, on_disconnect, updated_at
         FROM managed_config WHERE mode = ? AND account_id = ?`,
      [this.scope.mode, this.scope.account_id],
    );
    if (row === undefined) {
      return null;
    }
    return {
      mode: row.mode,
      account_id: row.account_id,
      reserve_ratio: row.reserve_ratio as string,
      strategy: row.strategy as ManagedConfigRecord['strategy'],
      leverage: row.leverage as ManagedConfigRecord['leverage'],
      on_disconnect: row.on_disconnect as ManagedConfigRecord['on_disconnect'],
      updated_at: row.updated_at,
    };
  }

  /** 白名单：只读既有 `instrument_authorizations`，不持有第二份清单。 */
  listWhitelist(): readonly { readonly base_ccy: string; readonly product: string }[] {
    return this.repository
      .listInstrumentAuthorizations(this.scope)
      .map(row => ({ base_ccy: row.base_ccy, product: row.product }));
  }

  /**
   * 写入配置（UPSERT），并在同一写事务内删除该账户的确认行（确认随配置变更失效）。
   *
   * `updated_at` 取调用方注入的 `occurred_at`；本层不读时钟。
   */
  upsert(config: ManagedConfigInput, ctx: ManagedConfigContext): void {
    const validated = assertManagedConfigInput(config);
    this.inWrite(() => {
      this.db.run(
        `INSERT INTO managed_config (mode, account_id, strategy, reserve_ratio, leverage, on_disconnect, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (mode, account_id) DO UPDATE SET
           strategy = excluded.strategy,
           reserve_ratio = excluded.reserve_ratio,
           leverage = excluded.leverage,
           on_disconnect = excluded.on_disconnect,
           updated_at = excluded.updated_at`,
        [
          this.scope.mode,
          this.scope.account_id,
          validated.strategy,
          validated.reserve_ratio,
          validated.leverage,
          validated.on_disconnect,
          ctx.occurred_at,
        ],
      );
      this.db.run(
        `DELETE FROM managed_config_confirmation WHERE mode = ? AND account_id = ?`,
        [this.scope.mode, this.scope.account_id],
      );
    });
  }

  /** 读取确认记录；无行返回 `null`（未确认 / 已撤销都呈现为无行）。 */
  readConfirmation(): ManagedConfirmationRow | null {
    const row = this.db.get<ManagedConfirmationDbRow>(
      `SELECT mode, account_id, config_digest, confirmed_at, expires_at, consumed_at, consumed_request_id, request_id
         FROM managed_config_confirmation WHERE mode = ? AND account_id = ?`,
      [this.scope.mode, this.scope.account_id],
    );
    return row ?? null;
  }

  /**
   * 写入确认记录：覆盖同账户旧确认，并清空消费标记（旧消费不复活到新确认上）。
   */
  writeConfirmation(
    digest: string,
    input: { readonly confirmed_at: string; readonly expires_at: string; readonly request_id: string },
  ): void {
    this.inWrite(() => {
      this.db.run(
        `INSERT INTO managed_config_confirmation
           (mode, account_id, config_digest, confirmed_at, expires_at, consumed_at, consumed_request_id, request_id)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)
         ON CONFLICT (mode, account_id) DO UPDATE SET
           config_digest = excluded.config_digest,
           confirmed_at = excluded.confirmed_at,
           expires_at = excluded.expires_at,
           consumed_at = NULL,
           consumed_request_id = NULL,
           request_id = excluded.request_id`,
        [
          this.scope.mode,
          this.scope.account_id,
          digest,
          input.confirmed_at,
          input.expires_at,
          input.request_id,
        ],
      );
    });
  }

  /** 撤销确认：删除该账户确认行（撤销后 `validateEnablement` 判无确认行，fail-closed）。 */
  revokeConfirmation(): void {
    this.inWrite(() => {
      this.db.run(
        `DELETE FROM managed_config_confirmation WHERE mode = ? AND account_id = ?`,
        [this.scope.mode, this.scope.account_id],
      );
    });
  }

  /**
   * 原子消费：同一摘要、未消费、在有效期内各条件全部满足时影响 1 行 = 唯一赢家。
   *
   * @returns 是否赢得本次消费（`false` 表示无确认行 / 摘要不符 / 已消费 / 已过期 / 未生效）。
   */
  consumeConfirmation(
    digest: string,
    input: { readonly consumed_at: string; readonly request_id: string; readonly at: string },
  ): boolean {
    return this.inWrite(() => {
      const result = this.db.run(
        `UPDATE managed_config_confirmation
            SET consumed_at = ?, consumed_request_id = ?
          WHERE mode = ? AND account_id = ? AND config_digest = ?
            AND consumed_at IS NULL AND confirmed_at <= ? AND expires_at > ?`,
        [
          input.consumed_at,
          input.request_id,
          this.scope.mode,
          this.scope.account_id,
          digest,
          input.at,
          input.at,
        ],
      );
      return result.changes === 1;
    });
  }
}
