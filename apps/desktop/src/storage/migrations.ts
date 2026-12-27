/**
 * 本机状态库的**唯一**迁移清单（内嵌 Up/Down，可评审、可回滚）。
 *
 * 归属边界（契约 `docs/architecture/t2-execution-contract.md` §8「与 #20 的边界」）：
 * - 本文件是仓库里**唯一**的迁移来源；不允许出现第二个迁移目录或第二张 `schema_migrations`；
 * - #20 交付的表只有本文件里列出的 4 张业务表；
 * - T2 后续迁移**只给 `order_intents` / `audit_events` 加列**，不改既有列名与语义，
 *   其余 8 张业务表由 T2 增量迁移创建；
 * - 版本号单调递增，永不复用、永不改写已发布版本的 SQL（改了会触发 checksum 漂移报错）。
 *
 * 列类型口径（契约 §8）：金额 / 价格 / 数量 / 费率一律 `TEXT` 十进制；时间一律 RFC3339 UTC 文本。
 * 表用 `STRICT` 约束，杜绝 REAL 悄悄混进金额列。
 */

export interface Migration {
  /** 单调递增的整数版本号，从 1 开始。 */
  readonly version: number;
  /** 人类可读的名字（写进 `schema_migrations.name`）。 */
  readonly name: string;
  /** 升级语句，按顺序执行。 */
  readonly up: readonly string[];
  /** 回滚语句，按**逆序**执行。 */
  readonly down: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: '001_local_config_cache',
    up: [
      `CREATE TABLE app_config (
  key        TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT`,
      `CREATE TABLE short_cache (
  key        TEXT NOT NULL PRIMARY KEY,
  value      TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT`,
      // 索引依据：清理过期短缓存按 expires_at 扫描（purge_expired_short_cache）。
      `CREATE INDEX idx_short_cache_expires_at ON short_cache (expires_at)`,
    ],
    down: [
      `DROP TABLE short_cache`,
      `DROP TABLE app_config`,
    ],
  },
  {
    version: 2,
    name: '002_execution_intent_tables',
    up: [
      `CREATE TABLE order_intents (
  mode             TEXT NOT NULL,
  account_id       TEXT NOT NULL,
  client_intent_id TEXT NOT NULL,
  state            TEXT NOT NULL,
  payload          TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, client_intent_id)
) STRICT`,
      // 索引依据 1：按状态拉取「该模式下仍需推进的意图」
      //（list_order_intents_by_state，命中 (mode, account_id, state, updated_at) 前缀）。
      `CREATE INDEX idx_order_intents_state ON order_intents (mode, account_id, state, updated_at)`,
      // 索引依据 2：按更新时间倒序列出最近意图（list_recent_order_intents）。
      `CREATE INDEX idx_order_intents_updated_at ON order_intents (mode, account_id, updated_at)`,
      `CREATE TABLE audit_events (
  mode         TEXT NOT NULL,
  account_id   TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  occurred_at  TEXT NOT NULL,
  actor        TEXT NOT NULL,
  action       TEXT NOT NULL,
  entity_type  TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  request_id   TEXT NOT NULL,
  before_state TEXT,
  after_state  TEXT,
  reason_code  TEXT,
  payload      TEXT,
  PRIMARY KEY (mode, account_id, event_id)
) STRICT`,
      // 索引依据 3：审计时间线（list_audit_events_by_time）。
      `CREATE INDEX idx_audit_events_occurred_at ON audit_events (mode, account_id, occurred_at)`,
      // 索引依据 4：按实体回溯历史（list_audit_events_by_entity）。
      `CREATE INDEX idx_audit_events_entity ON audit_events (mode, account_id, entity_type, entity_id)`,
      // 索引依据 5：按请求标识关联（list_audit_events_by_request）。
      `CREATE INDEX idx_audit_events_request_id ON audit_events (mode, account_id, request_id)`,
      // 审计事件追加写：UPDATE / DELETE 直接被数据库层拒绝，不依赖调用方自觉。
      `CREATE TRIGGER trg_audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is append-only');
END`,
      `CREATE TRIGGER trg_audit_events_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit_events is append-only');
END`,
    ],
    down: [
      `DROP TRIGGER IF EXISTS trg_audit_events_no_delete`,
      `DROP TRIGGER IF EXISTS trg_audit_events_no_update`,
      `DROP TABLE audit_events`,
      `DROP TABLE order_intents`,
    ],
  },
  {
    version: 3,
    name: '003_t2_execution_tables',
    up: [
      // 交易账户：模式 / 账户元数据，**不含任何凭证**（契约 §3 / §8）。
      `CREATE TABLE trading_accounts (
  mode             TEXT NOT NULL,
  account_id       TEXT NOT NULL,
  display_name     TEXT NOT NULL,
  venue            TEXT NOT NULL,
  connection_state TEXT NOT NULL,
  base_currency    TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (mode, account_id),
  CHECK (mode IN ('sandbox', 'demo', 'live')),
  CHECK (venue IN ('sandbox_sim', 'okx', 'manual')),
  CHECK (connection_state IN ('disabled', 'connected', 'degraded'))
) STRICT`,
      // 订单：每个订单关联唯一意图（契约 §7）。
      `CREATE TABLE orders (
  mode             TEXT NOT NULL,
  account_id       TEXT NOT NULL,
  client_order_id  TEXT NOT NULL,
  intent_id        TEXT NOT NULL,
  exchange_order_id TEXT,
  instId           TEXT NOT NULL,
  side             TEXT NOT NULL,
  order_type       TEXT NOT NULL,
  state            TEXT NOT NULL,
  price            TEXT,
  quantity         TEXT NOT NULL,
  filled_quantity  TEXT NOT NULL,
  average_price    TEXT,
  fee_total        TEXT NOT NULL,
  currency         TEXT NOT NULL,
  reason_code      TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, client_order_id),
  CHECK (side IN ('buy', 'sell')),
  CHECK (order_type IN ('limit', 'market')),
  CHECK (state IN ('new', 'open', 'partially_filled', 'filled', 'canceled', 'rejected')),
  FOREIGN KEY (mode, account_id, intent_id)
    REFERENCES order_intents (mode, account_id, client_intent_id)
) STRICT`,
      // 索引依据 1：按状态拉取该作用域下仍需推进的订单。
      `CREATE INDEX idx_orders_state ON orders (mode, account_id, state, updated_at)`,
      // 索引依据 2：按品种回溯订单。
      `CREATE INDEX idx_orders_inst ON orders (mode, account_id, instId)`,
      // 成交：不可变、只追加，逐笔可复算（契约 §7）。
      `CREATE TABLE fills (
  mode            TEXT NOT NULL,
  account_id      TEXT NOT NULL,
  fill_id         TEXT NOT NULL,
  client_order_id TEXT NOT NULL,
  instId          TEXT NOT NULL,
  side            TEXT NOT NULL,
  quantity        TEXT NOT NULL,
  price           TEXT NOT NULL,
  notional        TEXT NOT NULL,
  fee_rate        TEXT NOT NULL,
  fee_amount      TEXT NOT NULL,
  fee_currency    TEXT NOT NULL,
  liquidity       TEXT NOT NULL,
  filled_at       TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, fill_id),
  CHECK (side IN ('buy', 'sell')),
  CHECK (liquidity IN ('maker', 'taker')),
  FOREIGN KEY (mode, account_id, client_order_id)
    REFERENCES orders (mode, account_id, client_order_id)
) STRICT`,
      // 索引依据 3：按订单回溯成交。
      `CREATE INDEX idx_fills_order ON fills (mode, account_id, client_order_id)`,
      // 索引依据 4：按成交时间拉时间线。
      `CREATE INDEX idx_fills_time ON fills (mode, account_id, filled_at)`,
      // 成交只追加：UPDATE / DELETE 直接被数据库层拒绝。
      `CREATE TRIGGER trg_fills_no_update
BEFORE UPDATE ON fills
BEGIN
  SELECT RAISE(ABORT, 'fills is append-only');
END`,
      `CREATE TRIGGER trg_fills_no_delete
BEFORE DELETE ON fills
BEGIN
  SELECT RAISE(ABORT, 'fills is append-only');
END`,
      // 持仓：同一 (mode, account_id, instId) 只有一条策略持仓；外部仓位单独标记（契约 §7）。
      `CREATE TABLE positions (
  mode                TEXT NOT NULL,
  account_id          TEXT NOT NULL,
  position_id         TEXT NOT NULL,
  instId              TEXT NOT NULL,
  base_ccy            TEXT NOT NULL,
  quote_ccy           TEXT NOT NULL,
  ownership           TEXT NOT NULL,
  direction           TEXT NOT NULL,
  state               TEXT NOT NULL,
  quantity            TEXT NOT NULL,
  average_entry_price TEXT NOT NULL,
  realized_pnl        TEXT NOT NULL,
  margin              TEXT NOT NULL,
  leverage            TEXT NOT NULL,
  opened_at           TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, position_id),
  CHECK (ownership IN ('strategy', 'external')),
  CHECK (direction IN ('long', 'short')),
  CHECK (state IN ('opening', 'open', 'closing', 'closed', 'external'))
) STRICT`,
      // 唯一键 1：同一作用域下同品种同归属只有一条持仓。
      `CREATE UNIQUE INDEX uq_positions_inst_ownership
ON positions (mode, account_id, instId, ownership)`,
      // 唯一键 2：策略持仓按基础币互斥（现货 / 永续同基础币只能有一笔策略仓位）。
      `CREATE UNIQUE INDEX uq_positions_strategy_base_ccy
ON positions (mode, account_id, base_ccy) WHERE ownership = 'strategy'`,
      // 保护：确认来源区分交易所回报与本地模拟撮合（契约 §7）。
      `CREATE TABLE protections (
  mode                TEXT NOT NULL,
  account_id          TEXT NOT NULL,
  protection_id       TEXT NOT NULL,
  position_id         TEXT NOT NULL,
  kind                TEXT NOT NULL,
  state               TEXT NOT NULL,
  quantity            TEXT NOT NULL,
  trigger_price       TEXT NOT NULL,
  confirmation_source TEXT NOT NULL,
  exchange_order_id   TEXT,
  reason_code         TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, protection_id),
  CHECK (kind IN ('stop_loss', 'take_profit', 'trailing_stop')),
  CHECK (state IN ('none', 'pending', 'active', 'triggered', 'failed', 'canceled')),
  CHECK (confirmation_source IN ('exchange', 'sandbox_sim')),
  FOREIGN KEY (mode, account_id, position_id)
    REFERENCES positions (mode, account_id, position_id)
) STRICT`,
      // 索引依据 5：按仓位回溯保护单。
      `CREATE INDEX idx_protections_position ON protections (mode, account_id, position_id)`,
      // 退出计划：目标价锁定后不随行情改线（契约 §7）。
      `CREATE TABLE exit_plans (
  mode             TEXT NOT NULL,
  account_id       TEXT NOT NULL,
  exit_plan_id     TEXT NOT NULL,
  position_id      TEXT NOT NULL,
  state            TEXT NOT NULL,
  target_price     TEXT NOT NULL,
  planned_fraction TEXT NOT NULL,
  time_limit_at    TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, exit_plan_id),
  CHECK (state IN ('draft', 'active', 'completed', 'canceled')),
  FOREIGN KEY (mode, account_id, position_id)
    REFERENCES positions (mode, account_id, position_id)
) STRICT`,
      // 索引依据 6：按仓位回溯退出计划。
      `CREATE INDEX idx_exit_plans_position ON exit_plans (mode, account_id, position_id)`,
      // 账本：已实现盈亏、费用、资金费、入出金（契约 §7）。
      `CREATE TABLE ledger_entries (
  mode         TEXT NOT NULL,
  account_id   TEXT NOT NULL,
  entry_id     TEXT NOT NULL,
  entry_type   TEXT NOT NULL,
  amount       TEXT NOT NULL,
  currency     TEXT NOT NULL,
  instId       TEXT,
  reference_id TEXT,
  occurred_at  TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, entry_id),
  CHECK (entry_type IN ('realized_pnl', 'fee', 'funding_fee', 'deposit', 'withdrawal'))
) STRICT`,
      // 索引依据 7：账本时间线。
      `CREATE INDEX idx_ledger_time ON ledger_entries (mode, account_id, occurred_at)`,
      // 索引依据 8：按类型统计已实现口径。
      `CREATE INDEX idx_ledger_type ON ledger_entries (mode, account_id, entry_type)`,
      // 账本只追加：UPDATE / DELETE 直接被数据库层拒绝。
      `CREATE TRIGGER trg_ledger_entries_no_update
BEFORE UPDATE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger_entries is append-only');
END`,
      `CREATE TRIGGER trg_ledger_entries_no_delete
BEFORE DELETE ON ledger_entries
BEGIN
  SELECT RAISE(ABORT, 'ledger_entries is append-only');
END`,
      // 风险状态：一个作用域一行（契约 §8）。
      `CREATE TABLE risk_state (
  mode           TEXT NOT NULL,
  account_id     TEXT NOT NULL,
  base_equity    TEXT NOT NULL,
  ratio          TEXT NOT NULL,
  total_equity   TEXT NOT NULL,
  realized_pnl   TEXT NOT NULL,
  net_deposit    TEXT NOT NULL,
  day_reserved   TEXT NOT NULL,
  swing_reserved TEXT NOT NULL,
  day_anchor     TEXT NOT NULL,
  week_anchor    TEXT NOT NULL,
  high_water     TEXT NOT NULL,
  halt_flags     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (mode, account_id)
) STRICT`,
    ],
    down: [
      // 回滚前的守卫：这 8 张表里只要还有数据就**直接报错并回滚**，
      // 绝不静默丢数据（契约 §8「down 不静默丢数据」）。
      // 守卫表只在本事务内存在：成功时被立刻删掉，失败时随事务一起回滚。
      `CREATE TABLE _t2_down_guard (
  has_rows INTEGER NOT NULL CHECK (has_rows = 0)
) STRICT`,
      `INSERT INTO _t2_down_guard (has_rows)
SELECT CASE WHEN (SELECT COUNT(*) FROM trading_accounts)
    + (SELECT COUNT(*) FROM orders)
    + (SELECT COUNT(*) FROM fills)
    + (SELECT COUNT(*) FROM positions)
    + (SELECT COUNT(*) FROM protections)
    + (SELECT COUNT(*) FROM exit_plans)
    + (SELECT COUNT(*) FROM ledger_entries)
    + (SELECT COUNT(*) FROM risk_state) > 0 THEN 1 ELSE 0 END`,
      `DROP TABLE _t2_down_guard`,
      // 逆序回滚：索引 → 表。
      `DROP TABLE risk_state`,
      `DROP TRIGGER IF EXISTS trg_ledger_entries_no_delete`,
      `DROP TRIGGER IF EXISTS trg_ledger_entries_no_update`,
      `DROP INDEX IF EXISTS idx_ledger_type`,
      `DROP INDEX IF EXISTS idx_ledger_time`,
      `DROP TABLE ledger_entries`,
      `DROP INDEX IF EXISTS idx_exit_plans_position`,
      `DROP TABLE exit_plans`,
      `DROP INDEX IF EXISTS idx_protections_position`,
      `DROP TABLE protections`,
      `DROP INDEX IF EXISTS uq_positions_strategy_base_ccy`,
      `DROP INDEX IF EXISTS uq_positions_inst_ownership`,
      `DROP TABLE positions`,
      `DROP TRIGGER IF EXISTS trg_fills_no_delete`,
      `DROP TRIGGER IF EXISTS trg_fills_no_update`,
      `DROP INDEX IF EXISTS idx_fills_time`,
      `DROP INDEX IF EXISTS idx_fills_order`,
      `DROP TABLE fills`,
      `DROP INDEX IF EXISTS idx_orders_inst`,
      `DROP INDEX IF EXISTS idx_orders_state`,
      `DROP TABLE orders`,
      `DROP TABLE trading_accounts`,
    ],
  },
  {
    version: 4,
    name: '004_instrument_authorizations',
    up: [
      `CREATE TABLE instrument_authorizations (
  mode TEXT NOT NULL,
  account_id TEXT NOT NULL,
  base_ccy TEXT NOT NULL CHECK (base_ccy = upper(base_ccy)),
  product TEXT NOT NULL CHECK (product IN ('spot', 'perp')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, base_ccy, product),
  FOREIGN KEY (mode, account_id) REFERENCES trading_accounts (mode, account_id)
) STRICT`,
      `INSERT INTO instrument_authorizations (mode, account_id, base_ccy, product, created_at)
SELECT mode, account_id, base_ccy, product, created_at FROM trading_accounts
CROSS JOIN (SELECT 'BTC' AS base_ccy UNION ALL SELECT 'ETH')
CROSS JOIN (SELECT 'spot' AS product UNION ALL SELECT 'perp')`,
    ],
    down: [
      `CREATE TABLE _instrument_authorization_down_guard (
  has_rows INTEGER NOT NULL CHECK (has_rows = 0)
) STRICT`,
      `INSERT INTO _instrument_authorization_down_guard
SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END FROM instrument_authorizations`,
      `DROP TABLE _instrument_authorization_down_guard`,
      `DROP TABLE instrument_authorizations`,
    ],
  },
  {
    version: 5,
    name: '005_protection_demo_confirmation_source',
    up: [
      // #62 契约 §1.1：确认来源扩到三值（`exchange` / `sandbox_sim` / `demo_sim`）。
      // SQLite 不能直接改 CHECK 约束，只能按「建新表 → 搬数据 → 换名」重建。
      `CREATE TABLE protections_v5 (
  mode                TEXT NOT NULL,
  account_id          TEXT NOT NULL,
  protection_id       TEXT NOT NULL,
  position_id         TEXT NOT NULL,
  kind                TEXT NOT NULL,
  state               TEXT NOT NULL,
  quantity            TEXT NOT NULL,
  trigger_price       TEXT NOT NULL,
  confirmation_source TEXT NOT NULL,
  exchange_order_id   TEXT,
  reason_code         TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, protection_id),
  CHECK (kind IN ('stop_loss', 'take_profit', 'trailing_stop')),
  CHECK (state IN ('none', 'pending', 'active', 'triggered', 'failed', 'canceled')),
  CHECK (confirmation_source IN ('exchange', 'sandbox_sim', 'demo_sim')),
  FOREIGN KEY (mode, account_id, position_id)
    REFERENCES positions (mode, account_id, position_id)
) STRICT`,
      `INSERT INTO protections_v5 (mode, account_id, protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at)
SELECT mode, account_id, protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at FROM protections`,
      `DROP TABLE protections`,
      `ALTER TABLE protections_v5 RENAME TO protections`,
      `CREATE INDEX idx_protections_position ON protections (mode, account_id, position_id)`,
    ],
    down: [
      // 回滚前先确认没有 `demo_sim` 行：有数据时不静默丢数据（守卫表触发 CHECK 失败）。
      `CREATE TABLE _protections_demo_source_down_guard (
  has_rows INTEGER NOT NULL CHECK (has_rows = 0)
) STRICT`,
      `INSERT INTO _protections_demo_source_down_guard
SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END FROM protections WHERE confirmation_source = 'demo_sim'`,
      `DROP TABLE _protections_demo_source_down_guard`,
      `CREATE TABLE protections_v4 (
  mode                TEXT NOT NULL,
  account_id          TEXT NOT NULL,
  protection_id       TEXT NOT NULL,
  position_id         TEXT NOT NULL,
  kind                TEXT NOT NULL,
  state               TEXT NOT NULL,
  quantity            TEXT NOT NULL,
  trigger_price       TEXT NOT NULL,
  confirmation_source TEXT NOT NULL,
  exchange_order_id   TEXT,
  reason_code         TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (mode, account_id, protection_id),
  CHECK (kind IN ('stop_loss', 'take_profit', 'trailing_stop')),
  CHECK (state IN ('none', 'pending', 'active', 'triggered', 'failed', 'canceled')),
  CHECK (confirmation_source IN ('exchange', 'sandbox_sim')),
  FOREIGN KEY (mode, account_id, position_id)
    REFERENCES positions (mode, account_id, position_id)
) STRICT`,
      `INSERT INTO protections_v4 (mode, account_id, protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at)
SELECT mode, account_id, protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at FROM protections`,
      `DROP TABLE protections`,
      `ALTER TABLE protections_v4 RENAME TO protections`,
      `CREATE INDEX idx_protections_position ON protections (mode, account_id, position_id)`,
    ],
  },
  {
    version: 6,
    name: '006_auto_open_owner',
    up: [
      // #58 契约 G-02 / G-05：每个 (mode, account_id) 至多一个自动开仓所有者。
      // Up 只建表、不写默认行；缺行时解析值为 strategy_a（兼容缺省）。
      `CREATE TABLE auto_open_owner (
  mode       TEXT NOT NULL,
  account_id TEXT NOT NULL,
  owner      TEXT NOT NULL CHECK (owner IN ('none', 'strategy_a', 'strategy_b')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mode, account_id),
  FOREIGN KEY (mode, account_id) REFERENCES trading_accounts (mode, account_id)
) STRICT`,
    ],
    down: [
      // 表内只要有任意行就整版本事务回滚并报错，绝不静默丢用户选择。
      `CREATE TABLE _auto_open_owner_down_guard (
  has_rows INTEGER NOT NULL CHECK (has_rows = 0)
) STRICT`,
      `INSERT INTO _auto_open_owner_down_guard
SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END FROM auto_open_owner`,
      `DROP TABLE _auto_open_owner_down_guard`,
      `DROP TABLE auto_open_owner`,
    ],
  },
  {
    version: 7,
    name: '007_time_gate_config',
    up: [
      // #38 契约 G-04：时间禁入启用 / 关闭按 (mode, account_id) 隔离。
      // Up 只建表、不写默认行；缺行 = 默认启用，只持久化显式变更。
      `CREATE TABLE time_gate_config (
  mode       TEXT NOT NULL,
  account_id TEXT NOT NULL,
  enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mode, account_id),
  FOREIGN KEY (mode, account_id) REFERENCES trading_accounts (mode, account_id)
) STRICT`,
    ],
    down: [
      // 表内只要有任意行（用户显式改过启用状态）就整版本事务回滚并报错，
      // 绝不静默丢用户选择；空表可回滚并重升。
      `CREATE TABLE _time_gate_config_down_guard (
  has_rows INTEGER NOT NULL CHECK (has_rows = 0)
) STRICT`,
      `INSERT INTO _time_gate_config_down_guard
SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END FROM time_gate_config`,
      `DROP TABLE _time_gate_config_down_guard`,
      `DROP TABLE time_gate_config`,
    ],
  },
  {
    version: 8,
    name: '008_managed_live_config',
    up: [
      // #72 契约 v1.2 §11：实盘托管配置与二次确认各一张表，(mode, account_id) 主键。
      // Up 只建表、不写默认行；缺行 = 未配置，天然 fail-closed。
      // 值域字段允许 NULL，使「缺项」可由完整性判定表达（缺项清单只报字段名，不写默认值）。
      `CREATE TABLE managed_config (
  mode          TEXT NOT NULL CHECK (mode = 'live'),
  account_id    TEXT NOT NULL,
  strategy      TEXT CHECK (strategy IN ('strategy_a', 'strategy_b')),
  reserve_ratio TEXT,
  leverage      TEXT CHECK (leverage IN ('1', '2', '3')),
  on_disconnect TEXT CHECK (on_disconnect IN ('halt')),
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (mode, account_id),
  FOREIGN KEY (mode, account_id) REFERENCES trading_accounts (mode, account_id)
) STRICT`,
      `CREATE TABLE managed_config_confirmation (
  mode                TEXT NOT NULL CHECK (mode = 'live'),
  account_id          TEXT NOT NULL,
  config_digest       TEXT NOT NULL,
  confirmed_at        TEXT NOT NULL,
  expires_at          TEXT NOT NULL,
  consumed_at         TEXT,
  consumed_request_id TEXT,
  request_id          TEXT NOT NULL,
  PRIMARY KEY (mode, account_id),
  FOREIGN KEY (mode, account_id) REFERENCES trading_accounts (mode, account_id)
) STRICT`,
    ],
    down: [
      // 两表行数之和 > 0 时整版本事务回滚并报错，绝不静默丢用户配置；空表可回滚并重升。
      `CREATE TABLE _managed_live_config_down_guard (
  has_rows INTEGER NOT NULL CHECK (has_rows = 0)
) STRICT`,
      `INSERT INTO _managed_live_config_down_guard
SELECT CASE WHEN (SELECT COUNT(*) FROM managed_config) + (SELECT COUNT(*) FROM managed_config_confirmation) > 0 THEN 1 ELSE 0 END`,
      `DROP TABLE _managed_live_config_down_guard`,
      `DROP TABLE managed_config_confirmation`,
      `DROP TABLE managed_config`,
    ],
  },
];

export const LATEST_SCHEMA_VERSION: number = MIGRATIONS.reduce(
  (max, migration) => Math.max(max, migration.version),
  0,
);

export function findMigration(version: number): Migration | undefined {
  return MIGRATIONS.find(migration => migration.version === version);
}

