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
];

export const LATEST_SCHEMA_VERSION: number = MIGRATIONS.reduce(
  (max, migration) => Math.max(max, migration.version),
  0,
);

export function findMigration(version: number): Migration | undefined {
  return MIGRATIONS.find(migration => migration.version === version);
}

