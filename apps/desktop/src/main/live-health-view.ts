/**
 * 渲染进程可见的健康视图模型（#66 / REQ-T7-03 / 契约 R2 §18.3–§18.4）。
 *
 * 边界（写死）：
 *
 * 1. 本文件是**展示边界**，不是领域语义：只做字段整形与账户掩码，**不新增任何判定**
 *    （不新增 `stale`、`ok` 之类派生字段），`green_safety_allowed` 逐字透传领域层的唯一真值；
 * 2. 视图**不含**账户标识明文、不含请求追踪标识、不含 `unknowns[]` 原始数组；
 * 3. 掩码**只在主进程侧**做一次；渲染层与 preload 不得二次掩码、不得收到明文；
 * 4. 掩码不引入哈希 / 加密依赖，纯字符串操作，可离线单测。
 */

import { ACCOUNT_ID_PATTERN } from '../trade/modes';
import { TradeError } from '../trade/errors';
import type { LiveHealthAlert, LiveHealthLevel } from '../trade/live-health';

// ============================================================ 类型

/** 健康数据来源：仅两值，无第三值、无 `null` / `undefined`（契约 R11 §1.1）。 */
export type LiveHealthDataSource = 'synthetic' | 'adapter';

/** 来源枚举校验（视图构造的运行时防线）。 */
function isLiveHealthDataSource(value: unknown): value is LiveHealthDataSource {
  return value === 'synthetic' || value === 'adapter';
}

/**
 * 渲染进程可见的健康视图（**字段白名单**：多一个字段即失败）。
 *
 * 字段与契约 R2 §18.3 一一对应，顺序与命名不得改动。
 */
export interface LiveHealthView {
  /** 模式：`sandbox` / `demo` / `live`。 */
  readonly mode: string;
  /** **掩码**后的账户标识；永不返回明文。 */
  readonly account_masked: string;
  /** 健康等级：`healthy` / `degraded` / `unknown`。 */
  readonly level: LiveHealthLevel;
  /** 是否允许显示绿色「安全」。**唯一真值来源，渲染层不得自行推断。 */
  readonly green_safety_allowed: boolean;
  /** 是否存在至少一次成功对账记录；`false` 时**强制**不得显示绿色安全。 */
  readonly has_reconcile_result: boolean;
  /** 最后一次成功对账时刻（ISO 8601 UTC）；从未成功过为 `null`。 */
  readonly last_successful_reconcile_at: string | null;
  /** 本次评估时刻（ISO 8601 UTC）。 */
  readonly evaluated_at: string;
  /** 告警列表（视图形态）。 */
  readonly alerts: readonly LiveHealthAlertView[];
  /** 恒为 `false`（只读事实展示）。 */
  readonly new_risk_allowed: false;
  /** 恒为 `false`（只读事实展示）。 */
  readonly managed: false;
  /**
   * 健康数据来源（第 11 字段，契约 R11 §1.1）。
   *
   * `synthetic` = 本地合成 provider；`adapter` = 真实只读适配器。
   * green 只代表该来源链路自身的健康，不代表真实账户安全。
   */
  readonly data_source: LiveHealthDataSource;
}

/** 单条告警的视图形态（字段白名单：category / diagnostic / occurred_at / detail / entity_masked）。 */
export interface LiveHealthAlertView {
  /** 告警分类：`connection` / `freshness` / `consistency` / `completeness`。 */
  readonly category: 'connection' | 'freshness' | 'consistency' | 'completeness';
  /** 诊断标签（既有 `LiveSyncDiagnostic` 或 `rule_checks_not_evaluated`）。 */
  readonly diagnostic: string;
  /** 告警时刻（ISO 8601 UTC）。 */
  readonly occurred_at: string;
  /** 固定文案；不含价格、数量、凭证、原始异常文本。 */
  readonly detail: string;
  /** 脱敏后的实体标识；无实体时为固定串 `invalid`。 */
  readonly entity_masked: string;
}

/**
 * 视图构造输入。
 *
 * `rawAccount` 是**主进程侧**才持有的账户标识明文，只用于构造时掩码；
 * 它不会出现在输出视图里（输出只有 `account_masked`）。
 */
export interface LiveHealthViewInput {
  /** 模式：`sandbox` / `demo` / `live`。 */
  readonly mode: string;
  /** 账户标识（明文）；构造时掩码，绝不进视图。 */
  readonly rawAccount: string;
  /** 健康等级（领域层结论，逐字透传）。 */
  readonly level: LiveHealthLevel;
  /** 绿色安全真值（领域层结论，逐字透传）。 */
  readonly green_safety_allowed: boolean;
  /** 是否存在成功对账记录（领域层结论，逐字透传）。 */
  readonly has_reconcile_result: boolean;
  /** 最后成功对账时刻（领域层结论，逐字透传）。 */
  readonly last_successful_reconcile_at: string | null;
  /** 本次评估时刻（ISO 8601 UTC）。 */
  readonly evaluated_at: string;
  /** 领域层告警（逐条整形为视图形态）。 */
  readonly alerts: readonly LiveHealthAlert[];
  /** 健康数据来源（服务层透传 `provider.source`，不得推断）。 */
  readonly data_source: LiveHealthDataSource;
}

// ============================================================ 掩码

/** 账户标识的固定前缀（与 `ACCOUNT_ID_PATTERN` 同源）。 */
const ACCOUNT_PREFIX = 'acct_';

/** 保留的末尾字符数。 */
const KEEP_TAIL_CHARS = 4;

/** 输入不合 `ACCOUNT_ID_PATTERN` 时的固定返回串（契约 R2 §18.4）。 */
export const MASKED_ACCOUNT_FALLBACK = 'acct_****';

/** 无实体时的固定实体标识。 */
const ENTITY_INVALID = 'invalid';

/**
 * 掩码账户标识：保留 `acct_` 前缀与末 4 位，其余以 `*` 填充，**总长度与原 id 一致**。
 *
 * - 剩余可保留字符不足 4 位（含恰好 4 位，否则等于回显明文）⇒ 前缀之后全部以 `*` 替代；
 * - 输入不合 `ACCOUNT_ID_PATTERN` ⇒ 返回固定串 `acct_****`；
 * - **永不返回明文**；不引入哈希 / 加密依赖。
 */
export function maskLiveAccountId(accountId: string): string {
  if (typeof accountId !== 'string' || !ACCOUNT_ID_PATTERN.test(accountId)) {
    return MASKED_ACCOUNT_FALLBACK;
  }
  const body = accountId.slice(ACCOUNT_PREFIX.length);
  if (body.length <= KEEP_TAIL_CHARS) {
    // 末 4 位就是全部剩余字符时，保留它等于回显明文 ⇒ 全部掩码（长度不变）。
    return ACCOUNT_PREFIX + '*'.repeat(body.length);
  }
  return (
    ACCOUNT_PREFIX +
    '*'.repeat(body.length - KEEP_TAIL_CHARS) +
    body.slice(body.length - KEEP_TAIL_CHARS)
  );
}

/**
 * 实体标识脱敏：#65 给出的实体已经是安全引用形态；仅当它恰好是账户标识时再走账户掩码。
 *
 * 无实体（空串或 `invalid`）⇒ 固定串 `invalid`。
 */
export function maskLiveEntity(entity: string): string {
  if (typeof entity !== 'string' || entity.length === 0 || entity === ENTITY_INVALID) {
    return ENTITY_INVALID;
  }
  if (ACCOUNT_ID_PATTERN.test(entity)) {
    return maskLiveAccountId(entity);
  }
  return entity;
}

// ============================================================ 构造

/** 单条告警 → 视图形态（丢弃模式与请求追踪标识，实体掩码）。 */
export function toLiveHealthAlertView(alert: LiveHealthAlert): LiveHealthAlertView {
  return {
    category: alert.category,
    diagnostic: alert.diagnostic,
    occurred_at: alert.occurred_at,
    detail: alert.detail,
    entity_masked: maskLiveEntity(alert.entity),
  };
}

/**
 * 构造渲染进程视图：字段白名单 + 账户掩码 + 告警整形。
 *
 * 只做整形与掩码，**不做任何判定**：`level` / `green_safety_allowed` /
 * `has_reconcile_result` / `last_successful_reconcile_at` 一律逐字透传。
 */
export function buildLiveHealthView(input: LiveHealthViewInput): LiveHealthView {
  if (!isLiveHealthDataSource(input.data_source)) {
    throw new TradeError('trade_invalid_argument', '健康视图必须声明合法数据来源');
  }
  return {
    mode: input.mode,
    account_masked: maskLiveAccountId(input.rawAccount),
    level: input.level,
    green_safety_allowed: input.green_safety_allowed,
    has_reconcile_result: input.has_reconcile_result,
    last_successful_reconcile_at: input.last_successful_reconcile_at,
    evaluated_at: input.evaluated_at,
    alerts: input.alerts.map(toLiveHealthAlertView),
    new_risk_allowed: false,
    managed: false,
    data_source: input.data_source,
  };
}
