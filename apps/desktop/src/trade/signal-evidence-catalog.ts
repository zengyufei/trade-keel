/**
 * 策略 B 信号证据固定样本目录（REQ-T4-03 / 实现契约 v1 §5）。
 *
 * 口径：
 * - 本目录是运行时**唯一数据源**：样本查找在 `main/signal-evidence-session.ts`，
 *   `output/issue-57/samples/*.json` 由 `generate-samples.mjs` 从构建产物生成，
 *   测试断言 catalog ↔ JSON ↔ issue-55 output 三方深相等。
 * - 5 条真实样本（S57-S16 / S11 / S17 / S21 / S20）的 `output` 与
 *   `output/issue-55/samples/sample-<X>.json` 的 `output` 逐字段相同；来源 sha256 见
 *   `output/issue-57/README.md`。`S57-FROZEN-OWNER` 是唯一允许覆盖 `parameter_status` 的变体。
 * - 变异样本（S57-OBS / NOT-RUN / MISSING / CONFLICT / FROZEN-OWNER / FREEZE-UNKNOWN）除
 *   表格列明的覆盖字段外，与 S16 / S11 深相等。
 * - 纯 TypeScript：不读环境变量、时钟、文件或网络；样本选择（`TRADEKEEL_SIGNAL_SAMPLE`）
 *   只在主进程 session 层解析。
 */

import type {
  SignalEvidenceOutput,
  SignalEvidenceRecord,
  SignalObservationView,
} from './signal-evidence-contract';
import type { BSignal } from './strategy-b-v01';
import { STRATEGY_B_PARAMETER_STATUS, STRATEGY_B_RESEARCH_PARAMS_V01 } from './strategy-b-params';

/** 缺省样本：产品主态（`pending_owner_decision`）的 S57-S16。 */
export const DEFAULT_SIGNAL_SAMPLE_ID = 'S57-S16';

/** 真实样本中 `signal` 非空时用它，避免在变异样本里反复做 null 判定。 */
type OutputWithSignal = SignalEvidenceOutput & { readonly signal: BSignal };

const SAMPLE_CONTEXT = {
  instId: 'BTC-USDT',
  bar: '5m',
  instrument_provenance: 'synthetic_fixture',
  kline_jump: 'preview_only',
} as const;

/** S57-NOT-RUN：宿主无标的 / 周期，也不具备 K 线回查能力。 */
const NOT_RUN_CONTEXT = {
  instId: null,
  bar: null,
  instrument_provenance: 'synthetic_fixture',
  kline_jump: 'disabled',
} as const;

/* -------------------------------------------------------------------------- */
/* 5 条真实样本（output 取自 issue-55）                                         */
/* -------------------------------------------------------------------------- */

/** issue-55 `sample-S16-fib-wait12-trigger.json` 的 `output` 原样（除 params / parameter_status 走共享常量）。 */
const S16_OUTPUT: OutputWithSignal = {
  parameter_status: STRATEGY_B_PARAMETER_STATUS,
  params: STRATEGY_B_RESEARCH_PARAMS_V01,
    "sample_id": "issue55-long-base",
    "rule_version": "B-v0.1",
    "semantics_version": "B-v0.1-contract-v1",
    "snapshot_id": "B-v0.1-research-2040ff951dbca4d8",
    "conclusion": "PASS",
    "state": "entry_reconciled",
    "signal": {
      "setup_confirm_time": "2026-01-02T00:50:00Z",
      "trigger_open_time": "2026-01-02T01:45:00Z",
      "trigger_close_time": "2026-01-02T01:50:00Z",
      "trigger_index": 309,
      "wait_bar_index": 12,
      "submit_time": "2026-01-02T01:50:01.000Z",
      "fill_time": "2026-01-02T01:50:01.000Z",
      "direction": "long",
      "zone": {
        "source": "previous_utc_day_low",
        "timeframe": "1d",
        "source_time": "2026-01-01T00:00:00Z",
        "confirm_time": "2026-01-02T00:00:00Z",
        "available_at": "2026-01-02T00:00:00Z",
        "center_price": "94.50000000",
        "atr_1h": "2.00000000",
        "lower": "94.00000000",
        "upper": "95.00000000"
      },
      "previous_extreme": {
        "kind": "low",
        "center_open_time": "2026-01-01T22:30:00Z",
        "center_close_time": "2026-01-01T22:35:00Z",
        "confirm_time": "2026-01-01T22:50:00Z",
        "price": "95.00000000",
        "dif": -0.8968766387278322,
        "rsi": 14.3241228706936,
        "volume": "1000.00000000"
      },
      "new_extreme": {
        "kind": "low",
        "center_open_time": "2026-01-02T00:30:00Z",
        "center_close_time": "2026-01-02T00:35:00Z",
        "confirm_time": "2026-01-02T00:50:00Z",
        "price": "94.00000000",
        "dif": -0.8094472960189876,
        "rsi": 14.64801904845882,
        "volume": "800.00000000"
      },
      "macd_divergence": {
        "direction": "bottom",
        "previous_extreme": {
          "kind": "low",
          "center_open_time": "2026-01-01T22:30:00Z",
          "center_close_time": "2026-01-01T22:35:00Z",
          "confirm_time": "2026-01-01T22:50:00Z",
          "price": "95.00000000",
          "dif": -0.8968766387278322,
          "rsi": 14.3241228706936,
          "volume": "1000.00000000"
        },
        "new_extreme": {
          "kind": "low",
          "center_open_time": "2026-01-02T00:30:00Z",
          "center_close_time": "2026-01-02T00:35:00Z",
          "confirm_time": "2026-01-02T00:50:00Z",
          "price": "94.00000000",
          "dif": -0.8094472960189876,
          "rsi": 14.64801904845882,
          "volume": "800.00000000"
        },
        "previous_price": "95.00000000",
        "new_price": "94.00000000",
        "previous_dif": -0.8968766387278322,
        "new_dif": -0.8094472960189876,
        "price_condition": true,
        "dif_condition": true,
        "satisfied": true
      },
      "rsi_divergence": {
        "direction": "bottom",
        "previous_rsi": 14.3241228706936,
        "new_rsi": 14.64801904845882,
        "satisfied": true
      },
      "volume_weakening": {
        "lookback_bars": 20,
        "previous_volume": "1000.00000000",
        "new_volume": "800.00000000",
        "median_20": "1000.00000000",
        "threshold_ratio": "0.9",
        "threshold": "900.00000000",
        "satisfied": true
      },
      "signal_grade": "macd_plus_rsi_volume",
      "fib_anchor_a": "96.45000000",
      "fib_anchor_b": "94.00000000",
      "fib_range": "2.45000000",
      "fib_23_6": "94.57820000",
      "fib_38_2": "94.93590000",
      "fib_66_7": "95.63415000",
      "trigger_threshold": "94.57820000",
      "target_38_2": "94.94000000",
      "target_66_7": "95.64000000",
      "extreme_price": "94.00000000",
      "swing_price": "94.00000000",
      "close": "94.6000",
      "atr_5m": "0.31808771",
      "stop_buffer": "0.06361754",
      "stop_raw": "93.93638246",
      "stop_price": "93.93000000",
      "limit_price": "94.69000000",
      "stop_distance_ratio": "0.00802619"
    },
    "invalidation": null,
    "decision_reasons": [
      "no_macd_divergence",
      "waiting_trigger",
      "triggered"
    ],
    "rejection_reason": null,
    "entry": {
      "order": {
        "client_order_id": "issue55-long-base-entry",
        "instId": "BTC-USDT",
        "side": "buy",
        "order_type": "limit",
        "order_state": "filled",
        "requested_quantity": "0.15800000",
        "filled_quantity": "0.15800000",
        "remaining_quantity": "0.00000000",
        "limit_price": "94.69000000",
        "average_price": "94.61000000",
        "total_fee": "0.00747419",
        "fee_currency": "USDT",
        "fills": [
          {
            "fill_id": "issue55-long-base-entry-f001",
            "client_order_id": "issue55-long-base-entry",
            "instId": "BTC-USDT",
            "side": "buy",
            "quantity": "0.15800000",
            "price": "94.61000000",
            "notional": "14.94838000",
            "fee_rate": "0.00050000",
            "fee_amount": "0.00747419",
            "fee_currency": "USDT",
            "liquidity": "taker",
            "filled_at": "2026-01-02T01:50:01.000Z",
            "slice_index": 0
          }
        ],
        "reason_code": null,
        "matched_at": "2026-01-02T01:50:01.000Z",
        "reduce_only": false,
        "close_position": false
      },
      "sizing": {
        "ok": true,
        "side": "long",
        "product": "spot",
        "quantity": "0.15800000",
        "quantity_unit": "base",
        "base_quantity": "0.15800000",
        "contracts": null,
        "stop_price": "93.93000000",
        "stop_distance_ratio": "0.00802619",
        "price_distance": "0.76000000",
        "price_loss": "0.12008000",
        "entry_fee": "0.00748051",
        "exit_fee": "0.00742047",
        "stop_slippage": "0.01484094",
        "funding_buffer": "0.00000000",
        "per_unit_loss": "0.94824000",
        "planned_risk": "0.14982192",
        "notional": "14.96102000",
        "margin_required": null,
        "leverage": 1,
        "taker_fee_rate": "0.00050000",
        "funding_rate_used": "0.00000000",
        "funding_settlements": 0,
        "max_holding_hours": null,
        "budget_breakdown": {
          "single_trade_risk_rate": "0.00500000",
          "single_trade_risk_limit": "5.00000000",
          "total_risk_limit": "15.00000000",
          "total_risk_remaining": "15.00000000",
          "total_risk_remaining_effective": "15.00000000",
          "sub_budget_remaining": "15.00000000",
          "user_max_notional": null,
          "user_max_quantity": null,
          "available_balance": "1000.00000000",
          "max_quantity_by_single_trade_risk": "5.27292668",
          "max_quantity_by_total_risk": "15.81878005",
          "max_quantity_by_sub_budget": "0.15841165",
          "max_quantity_by_user_max_notional": null,
          "max_quantity_by_user_max_quantity": null,
          "max_quantity_by_available_balance": "10.55026934",
          "notional_per_unit": "94.69000000",
          "margin_per_unit": null,
          "budget_margin_per_unit": null,
          "sub_budget_occupancy_per_unit": "94.69000000",
          "available_balance_requirement_per_unit": "94.78431000",
          "binding_constraint": "sub_budget"
        }
      },
      "quantity": "0.15800000",
      "average_price": "94.61000000",
      "protection": {
        "state": "active",
        "covered_quantity": "0.15800000",
        "uncovered_quantity": "0.00000000",
        "reason_code": null
      },
      "gate": {
        "action": "increase_risk",
        "allowed": true,
        "reason_code": null,
        "uncovered_quantity": null,
        "position_id": null,
        "manual_review_required": false
      }
    },
    "exits": [],
    "same_bar_stop_first": false,
    "trailing_moves": [],
    "dust": {
      "q0": "0.15800000",
      "sold_quantity": "0.00000000",
      "remaining_quantity": "0.15800000",
      "dust_quantity": "0.00000000",
      "unfilled_exit_quantity": "0.15800000",
      "reconciled": true,
      "entries": [
        {
          "reason": "unfilled_exit",
          "quantity": "0.15800000",
          "plan_id": null
        }
      ]
    },
    "rule_trace": [
      "swing_confirm:5m:low:2026-01-01T22:30:00Z:2026-01-01T22:50:00Z",
      "divergence_bottom:fail_closed:no_previous:2026-01-01T22:50:00Z",
      "swing_confirm:5m:low:2026-01-02T00:30:00Z:2026-01-02T00:50:00Z",
      "zone:previous_utc_day_low:1d:2026-01-01T00:00:00Z:2026-01-02T00:00:00Z:2026-01-02T00:00:00Z:2.00000000:94.00000000:94.50000000:95.00000000",
      "grade:macd_plus_rsi_volume:2026-01-02T00:50:00Z",
      "setup_confirm:2026-01-02T00:50:00Z",
      "signal:2026-01-02T01:50:00Z",
      "submit:2026-01-02T01:50:01.000Z",
      "entry_order:filled:0.15800000"
    ],
    "not_run_reasons": [],
    "database_dump": [
      {
        "table": "orders",
        "row": {
          "mode": "sandbox",
          "account_id": "acct_issue_55",
          "client_order_id": "issue55-long-base-entry",
          "intent_id": "issue55-long-base-intent",
          "exchange_order_id": null,
          "instId": "BTC-USDT",
          "side": "buy",
          "order_type": "limit",
          "state": "filled",
          "price": "94.69000000",
          "quantity": "0.15800000",
          "filled_quantity": "0.15800000",
          "average_price": "94.61000000",
          "fee_total": "0.00747419",
          "currency": "USDT",
          "reason_code": null,
          "created_at": "2026-01-02T01:50:01.000Z",
          "updated_at": "2026-01-02T01:50:01.000Z"
        }
      },
      {
        "table": "fills",
        "row": {
          "mode": "sandbox",
          "account_id": "acct_issue_55",
          "fill_id": "issue55-long-base-entry-f001",
          "client_order_id": "issue55-long-base-entry",
          "instId": "BTC-USDT",
          "side": "buy",
          "quantity": "0.15800000",
          "price": "94.61000000",
          "notional": "14.94838000",
          "fee_rate": "0.00050000",
          "fee_amount": "0.00747419",
          "fee_currency": "USDT",
          "liquidity": "taker",
          "filled_at": "2026-01-02T01:50:01.000Z"
        }
      },
      {
        "table": "positions",
        "row": {
          "mode": "sandbox",
          "account_id": "acct_issue_55",
          "position_id": "pos-issue55-long-base-entry",
          "instId": "BTC-USDT",
          "base_ccy": "BTC",
          "quote_ccy": "USDT",
          "ownership": "strategy",
          "direction": "long",
          "state": "open",
          "quantity": "0.15800000",
          "average_entry_price": "94.61000000",
          "realized_pnl": "0.00000000",
          "margin": "14.94838000",
          "leverage": "1.00000000",
          "opened_at": "2026-01-02T01:50:01.000Z",
          "updated_at": "2026-01-02T01:50:01.000Z"
        }
      },
      {
        "table": "protections",
        "row": {
          "mode": "sandbox",
          "account_id": "acct_issue_55",
          "protection_id": "8805ce54f088c9293195f56b19741b74",
          "position_id": "pos-issue55-long-base-entry",
          "kind": "stop_loss",
          "state": "active",
          "quantity": "0.15800000",
          "trigger_price": "93.93000000",
          "confirmation_source": "sandbox_sim",
          "exchange_order_id": null,
          "reason_code": null,
          "created_at": "2026-01-02T01:50:01.000Z",
          "updated_at": "2026-01-02T01:50:01.000Z"
        }
      },
      {
        "table": "ledger_entries",
        "row": {
          "mode": "sandbox",
          "account_id": "acct_issue_55",
          "entry_id": "issue55-long-base-entry-f001-fee",
          "entry_type": "fee",
          "amount": "-0.00747419",
          "currency": "USDT",
          "instId": "BTC-USDT",
          "reference_id": "issue55-long-base-entry-f001",
          "occurred_at": "2026-01-02T01:50:01.000Z",
          "created_at": "2026-01-02T01:50:01.000Z"
        }
      }
    ]
};

/** issue-55 `sample-S11-no-macd-rsi-volume-satisfied.json` 的 `output` 原样（除 params / parameter_status 走共享常量）。 */
const S11_OUTPUT: SignalEvidenceOutput = {
  parameter_status: STRATEGY_B_PARAMETER_STATUS,
  params: STRATEGY_B_RESEARCH_PARAMS_V01,
    "sample_id": "issue55-long-base",
    "rule_version": "B-v0.1",
    "semantics_version": "B-v0.1-contract-v1",
    "snapshot_id": "B-v0.1-research-2040ff951dbca4d8",
    "conclusion": "PASS",
    "state": "waiting_trigger",
    "signal": null,
    "invalidation": null,
    "decision_reasons": [
      "no_macd_divergence"
    ],
    "rejection_reason": null,
    "entry": {
      "order": null,
      "sizing": null,
      "quantity": null,
      "average_price": null,
      "protection": null,
      "gate": null
    },
    "exits": [],
    "same_bar_stop_first": false,
    "trailing_moves": [],
    "dust": {
      "q0": "0.00000000",
      "sold_quantity": "0.00000000",
      "remaining_quantity": "0.00000000",
      "dust_quantity": "0.00000000",
      "unfilled_exit_quantity": "0.00000000",
      "reconciled": true,
      "entries": []
    },
    "rule_trace": [
      "swing_confirm:5m:low:2026-01-01T22:30:00Z:2026-01-01T22:50:00Z",
      "divergence_bottom:fail_closed:no_previous:2026-01-01T22:50:00Z",
      "swing_confirm:5m:low:2026-01-02T00:30:00Z:2026-01-02T00:50:00Z",
      "zone:previous_utc_day_low:1d:2026-01-01T00:00:00Z:2026-01-02T00:00:00Z:2026-01-02T00:00:00Z:2.00000000:94.00000000:94.50000000:95.00000000",
      "divergence_bottom:-0.8271604555846466:-0.8196132587327867:price=true:dif=false:2026-01-02T00:50:00Z"
    ],
    "not_run_reasons": [],
    "database_dump": []
};

/** issue-55 `sample-S17-invalidation-wait-timeout-13.json` 的 `output` 原样（除 params / parameter_status 走共享常量）。 */
const S17_OUTPUT: SignalEvidenceOutput = {
  parameter_status: STRATEGY_B_PARAMETER_STATUS,
  params: STRATEGY_B_RESEARCH_PARAMS_V01,
    "sample_id": "issue55-long-base",
    "rule_version": "B-v0.1",
    "semantics_version": "B-v0.1-contract-v1",
    "snapshot_id": "B-v0.1-research-2040ff951dbca4d8",
    "conclusion": "PASS",
    "state": "invalidated",
    "signal": null,
    "invalidation": {
      "type": "invalidated_wait_timeout",
      "time": "2026-01-02T01:50:00Z",
      "bar": "2026-01-02T01:45:00Z",
      "bar_index": 309
    },
    "decision_reasons": [
      "no_macd_divergence",
      "waiting_trigger",
      "invalidated_wait_timeout"
    ],
    "rejection_reason": null,
    "entry": {
      "order": null,
      "sizing": null,
      "quantity": null,
      "average_price": null,
      "protection": null,
      "gate": null
    },
    "exits": [],
    "same_bar_stop_first": false,
    "trailing_moves": [],
    "dust": {
      "q0": "0.00000000",
      "sold_quantity": "0.00000000",
      "remaining_quantity": "0.00000000",
      "dust_quantity": "0.00000000",
      "unfilled_exit_quantity": "0.00000000",
      "reconciled": true,
      "entries": []
    },
    "rule_trace": [
      "swing_confirm:5m:low:2026-01-01T22:30:00Z:2026-01-01T22:50:00Z",
      "divergence_bottom:fail_closed:no_previous:2026-01-01T22:50:00Z",
      "swing_confirm:5m:low:2026-01-02T00:30:00Z:2026-01-02T00:50:00Z",
      "zone:previous_utc_day_low:1d:2026-01-01T00:00:00Z:2026-01-02T00:00:00Z:2026-01-02T00:00:00Z:2.00000000:94.00000000:94.50000000:95.00000000",
      "grade:macd_plus_rsi_volume:2026-01-02T00:50:00Z",
      "setup_confirm:2026-01-02T00:50:00Z",
      "invalidate:invalidated_wait_timeout:2026-01-02T01:50:00Z"
    ],
    "not_run_reasons": [],
    "database_dump": []
};

/** issue-55 `sample-S21-entry-risk-stop-too-wide.json` 的 `output` 原样（除 params / parameter_status 走共享常量）。 */
const S21_OUTPUT: OutputWithSignal = {
  parameter_status: STRATEGY_B_PARAMETER_STATUS,
  params: STRATEGY_B_RESEARCH_PARAMS_V01,
    "sample_id": "issue55-long-base",
    "rule_version": "B-v0.1",
    "semantics_version": "B-v0.1-contract-v1",
    "snapshot_id": "B-v0.1-research-2040ff951dbca4d8",
    "conclusion": "PASS",
    "state": "ended",
    "signal": {
      "setup_confirm_time": "2026-01-02T00:50:00Z",
      "trigger_open_time": "2026-01-02T00:50:00Z",
      "trigger_close_time": "2026-01-02T00:55:00Z",
      "trigger_index": 298,
      "wait_bar_index": 1,
      "submit_time": "2026-01-02T00:55:01.000Z",
      "fill_time": null,
      "direction": "long",
      "zone": {
        "source": "previous_utc_day_low",
        "timeframe": "1d",
        "source_time": "2026-01-01T00:00:00Z",
        "confirm_time": "2026-01-02T00:00:00Z",
        "available_at": "2026-01-02T00:00:00Z",
        "center_price": "94.50000000",
        "atr_1h": "2.00000000",
        "lower": "94.00000000",
        "upper": "95.00000000"
      },
      "previous_extreme": {
        "kind": "low",
        "center_open_time": "2026-01-01T22:30:00Z",
        "center_close_time": "2026-01-01T22:35:00Z",
        "confirm_time": "2026-01-01T22:50:00Z",
        "price": "95.00000000",
        "dif": -0.8968766387278322,
        "rsi": 14.3241228706936,
        "volume": "1000.00000000"
      },
      "new_extreme": {
        "kind": "low",
        "center_open_time": "2026-01-02T00:30:00Z",
        "center_close_time": "2026-01-02T00:35:00Z",
        "confirm_time": "2026-01-02T00:50:00Z",
        "price": "94.00000000",
        "dif": -0.8094472960189876,
        "rsi": 14.64801904845882,
        "volume": "800.00000000"
      },
      "macd_divergence": {
        "direction": "bottom",
        "previous_extreme": {
          "kind": "low",
          "center_open_time": "2026-01-01T22:30:00Z",
          "center_close_time": "2026-01-01T22:35:00Z",
          "confirm_time": "2026-01-01T22:50:00Z",
          "price": "95.00000000",
          "dif": -0.8968766387278322,
          "rsi": 14.3241228706936,
          "volume": "1000.00000000"
        },
        "new_extreme": {
          "kind": "low",
          "center_open_time": "2026-01-02T00:30:00Z",
          "center_close_time": "2026-01-02T00:35:00Z",
          "confirm_time": "2026-01-02T00:50:00Z",
          "price": "94.00000000",
          "dif": -0.8094472960189876,
          "rsi": 14.64801904845882,
          "volume": "800.00000000"
        },
        "previous_price": "95.00000000",
        "new_price": "94.00000000",
        "previous_dif": -0.8968766387278322,
        "new_dif": -0.8094472960189876,
        "price_condition": true,
        "dif_condition": true,
        "satisfied": true
      },
      "rsi_divergence": {
        "direction": "bottom",
        "previous_rsi": 14.3241228706936,
        "new_rsi": 14.64801904845882,
        "satisfied": true
      },
      "volume_weakening": {
        "lookback_bars": 20,
        "previous_volume": "1000.00000000",
        "new_volume": "800.00000000",
        "median_20": "1000.00000000",
        "threshold_ratio": "0.9",
        "threshold": "900.00000000",
        "satisfied": true
      },
      "signal_grade": "macd_plus_rsi_volume",
      "fib_anchor_a": "99.00000000",
      "fib_anchor_b": "94.00000000",
      "fib_range": "5.00000000",
      "fib_23_6": "95.18000000",
      "fib_38_2": "95.91000000",
      "fib_66_7": "97.33500000",
      "trigger_threshold": "95.18000000",
      "target_38_2": "95.91000000",
      "target_66_7": "97.34000000",
      "extreme_price": "94.00000000",
      "swing_price": "94.00000000",
      "close": "95.30",
      "atr_5m": "0.54365887",
      "stop_buffer": "0.10873177",
      "stop_raw": "93.89126823",
      "stop_price": "93.89000000",
      "limit_price": "95.39000000",
      "stop_distance_ratio": "0.01572492"
    },
    "invalidation": null,
    "decision_reasons": [
      "no_macd_divergence",
      "waiting_trigger",
      "triggered"
    ],
    "rejection_reason": "risk_stop_too_wide",
    "entry": {
      "order": null,
      "sizing": {
        "ok": false,
        "reason_code": "risk_stop_too_wide",
        "detail": {
          "limit_count": 1
        }
      },
      "quantity": null,
      "average_price": null,
      "protection": null,
      "gate": null
    },
    "exits": [],
    "same_bar_stop_first": false,
    "trailing_moves": [],
    "dust": {
      "q0": "0.00000000",
      "sold_quantity": "0.00000000",
      "remaining_quantity": "0.00000000",
      "dust_quantity": "0.00000000",
      "unfilled_exit_quantity": "0.00000000",
      "reconciled": true,
      "entries": []
    },
    "rule_trace": [
      "swing_confirm:5m:low:2026-01-01T22:30:00Z:2026-01-01T22:50:00Z",
      "divergence_bottom:fail_closed:no_previous:2026-01-01T22:50:00Z",
      "swing_confirm:5m:low:2026-01-02T00:30:00Z:2026-01-02T00:50:00Z",
      "zone:previous_utc_day_low:1d:2026-01-01T00:00:00Z:2026-01-02T00:00:00Z:2026-01-02T00:00:00Z:2.00000000:94.00000000:94.50000000:95.00000000",
      "grade:macd_plus_rsi_volume:2026-01-02T00:50:00Z",
      "setup_confirm:2026-01-02T00:50:00Z",
      "signal:2026-01-02T00:55:00Z",
      "submit:2026-01-02T00:55:01.000Z",
      "entry_reject:risk_stop_too_wide:2026-01-02T00:55:01.000Z"
    ],
    "not_run_reasons": [],
    "database_dump": []
};

/** issue-55 `sample-S20-invalidation-rescan-second-setup.json` 的 `output` 原样（除 params / parameter_status 走共享常量）。 */
const S20_OUTPUT: OutputWithSignal = {
  parameter_status: STRATEGY_B_PARAMETER_STATUS,
  params: STRATEGY_B_RESEARCH_PARAMS_V01,
    "sample_id": "issue55-long-base",
    "rule_version": "B-v0.1",
    "semantics_version": "B-v0.1-contract-v1",
    "snapshot_id": "B-v0.1-research-2040ff951dbca4d8",
    "conclusion": "NOT RUN",
    "state": "triggered",
    "signal": {
      "setup_confirm_time": "2026-01-02T02:20:00Z",
      "trigger_open_time": "2026-01-02T02:20:00Z",
      "trigger_close_time": "2026-01-02T02:25:00Z",
      "trigger_index": 316,
      "wait_bar_index": 1,
      "submit_time": "2026-01-02T02:25:01.000Z",
      "fill_time": null,
      "direction": "long",
      "zone": {
        "source": "previous_utc_day_low",
        "timeframe": "1d",
        "source_time": "2026-01-01T00:00:00Z",
        "confirm_time": "2026-01-02T00:00:00Z",
        "available_at": "2026-01-02T00:00:00Z",
        "center_price": "94.50000000",
        "atr_1h": "10.00000000",
        "lower": "92.00000000",
        "upper": "97.00000000"
      },
      "previous_extreme": {
        "kind": "low",
        "center_open_time": "2026-01-02T00:30:00Z",
        "center_close_time": "2026-01-02T00:35:00Z",
        "confirm_time": "2026-01-02T00:50:00Z",
        "price": "94.00000000",
        "dif": -0.8094472960189876,
        "rsi": 14.64801904845882,
        "volume": "800.00000000"
      },
      "new_extreme": {
        "kind": "low",
        "center_open_time": "2026-01-02T02:00:00Z",
        "center_close_time": "2026-01-02T02:05:00Z",
        "confirm_time": "2026-01-02T02:20:00Z",
        "price": "93.60000000",
        "dif": -0.347357625952327,
        "rsi": 13.52829137389962,
        "volume": "1000.00000000"
      },
      "macd_divergence": {
        "direction": "bottom",
        "previous_extreme": {
          "kind": "low",
          "center_open_time": "2026-01-02T00:30:00Z",
          "center_close_time": "2026-01-02T00:35:00Z",
          "confirm_time": "2026-01-02T00:50:00Z",
          "price": "94.00000000",
          "dif": -0.8094472960189876,
          "rsi": 14.64801904845882,
          "volume": "800.00000000"
        },
        "new_extreme": {
          "kind": "low",
          "center_open_time": "2026-01-02T02:00:00Z",
          "center_close_time": "2026-01-02T02:05:00Z",
          "confirm_time": "2026-01-02T02:20:00Z",
          "price": "93.60000000",
          "dif": -0.347357625952327,
          "rsi": 13.52829137389962,
          "volume": "1000.00000000"
        },
        "previous_price": "94.00000000",
        "new_price": "93.60000000",
        "previous_dif": -0.8094472960189876,
        "new_dif": -0.347357625952327,
        "price_condition": true,
        "dif_condition": true,
        "satisfied": true
      },
      "rsi_divergence": {
        "direction": "bottom",
        "previous_rsi": 14.64801904845882,
        "new_rsi": 13.52829137389962,
        "satisfied": false
      },
      "volume_weakening": {
        "lookback_bars": 20,
        "previous_volume": "800.00000000",
        "new_volume": "1000.00000000",
        "median_20": "1000.00000000",
        "threshold_ratio": "0.9",
        "threshold": "900.00000000",
        "satisfied": false
      },
      "signal_grade": "macd_only",
      "fib_anchor_a": "94.70000000",
      "fib_anchor_b": "93.60000000",
      "fib_range": "1.10000000",
      "fib_23_6": "93.85960000",
      "fib_38_2": "94.02020000",
      "fib_66_7": "94.33370000",
      "trigger_threshold": "93.85960000",
      "target_38_2": "94.03000000",
      "target_66_7": "94.34000000",
      "extreme_price": "93.60000000",
      "swing_price": "93.60000000",
      "close": "94.0000",
      "atr_5m": "0.33521654",
      "stop_buffer": "0.06704331",
      "stop_raw": "93.53295669",
      "stop_price": "93.53000000",
      "limit_price": "94.09000000",
      "stop_distance_ratio": "0.00595175"
    },
    "invalidation": {
      "type": "invalidated_wait_timeout",
      "time": "2026-01-02T01:50:00Z",
      "bar": "2026-01-02T01:45:00Z",
      "bar_index": 309
    },
    "decision_reasons": [
      "no_macd_divergence",
      "waiting_trigger",
      "invalidated_wait_timeout",
      "rsi_divergence_absent",
      "volume_weakening_absent",
      "triggered"
    ],
    "rejection_reason": null,
    "entry": {
      "order": null,
      "sizing": null,
      "quantity": null,
      "average_price": null,
      "protection": null,
      "gate": null
    },
    "exits": [],
    "same_bar_stop_first": false,
    "trailing_moves": [],
    "dust": {
      "q0": "0.00000000",
      "sold_quantity": "0.00000000",
      "remaining_quantity": "0.00000000",
      "dust_quantity": "0.00000000",
      "unfilled_exit_quantity": "0.00000000",
      "reconciled": true,
      "entries": []
    },
    "rule_trace": [
      "swing_confirm:5m:low:2026-01-01T22:30:00Z:2026-01-01T22:50:00Z",
      "divergence_bottom:fail_closed:no_previous:2026-01-01T22:50:00Z",
      "swing_confirm:5m:low:2026-01-02T00:30:00Z:2026-01-02T00:50:00Z",
      "zone:previous_utc_day_low:1d:2026-01-01T00:00:00Z:2026-01-02T00:00:00Z:2026-01-02T00:00:00Z:10.00000000:92.00000000:94.50000000:97.00000000",
      "grade:macd_plus_rsi_volume:2026-01-02T00:50:00Z",
      "setup_confirm:2026-01-02T00:50:00Z",
      "invalidate:invalidated_wait_timeout:2026-01-02T01:50:00Z",
      "swing_confirm:5m:low:2026-01-02T02:00:00Z:2026-01-02T02:20:00Z",
      "zone:previous_utc_day_low:1d:2026-01-01T00:00:00Z:2026-01-02T00:00:00Z:2026-01-02T00:00:00Z:10.00000000:92.00000000:94.50000000:97.00000000",
      "grade:macd_only:2026-01-02T02:20:00Z",
      "setup_confirm:2026-01-02T02:20:00Z",
      "signal:2026-01-02T02:25:00Z",
      "submit:2026-01-02T02:25:01.000Z",
      "entry_quote_missing:2026-01-02T02:25:01.000Z"
    ],
    "not_run_reasons": [
      "缺少提交时点报价:2026-01-02T02:25:01.000Z"
    ],
    "database_dump": []
};

/** 在 `signal` 内部按字段覆盖，其余字段原样保留。 */
function patchSignal(
  output: OutputWithSignal,
  patch: (signal: BSignal) => Partial<BSignal>,
): SignalEvidenceOutput {
  return { ...output, signal: { ...output.signal, ...patch(output.signal) } };
}

/* -------------------------------------------------------------------------- */
/* 变异样本                                                                     */
/* -------------------------------------------------------------------------- */

/** S57-OBS：S16 的 5m 证据 + 构造 observation（真实回放暂不产出 observation）。 */
const OBS_OUTPUT: SignalEvidenceOutput = {
  ...S16_OUTPUT,
  state: 'waiting_trigger',
  signal: null,
  decision_reasons: ['waiting_trigger'],
};

const OBS_OBSERVATION: SignalObservationView = {
  setup_confirm_time: S16_OUTPUT.signal.setup_confirm_time,
  direction: S16_OUTPUT.signal.direction,
  zone: S16_OUTPUT.signal.zone,
  previous_extreme: S16_OUTPUT.signal.previous_extreme,
  new_extreme: S16_OUTPUT.signal.new_extreme,
  macd_divergence: S16_OUTPUT.signal.macd_divergence,
  rsi_divergence: S16_OUTPUT.signal.rsi_divergence,
  volume_weakening: S16_OUTPUT.signal.volume_weakening,
  fib_anchor_a: S16_OUTPUT.signal.fib_anchor_a,
  fib_anchor_b: S16_OUTPUT.signal.fib_anchor_b,
  fib_range: S16_OUTPUT.signal.fib_range,
  trigger_threshold: S16_OUTPUT.signal.trigger_threshold,
  current_bar_open_time: '2026-01-02T01:20:00Z',
  current_close: '94.20',
  distance_to_trigger: '0.3782',
  distance_ratio: '0.3999',
  wait_bar_index: 6,
  wait_max_5m_bars: 12,
  remaining_bars: 6,
  expires_at: '2026-01-02T01:45:00Z',
};

/** S57-NOT-RUN：S11 的 output + 未运行结论；回查能力缺失。 */
const NOT_RUN_OUTPUT: SignalEvidenceOutput = {
  ...S11_OUTPUT,
  conclusion: 'NOT RUN',
  state: 'ended',
  not_run_reasons: ['缺少入场可成交方向报价(ask):2026-01-02T00:55:01Z'],
};

/** S57-MISSING：S16 的 output，把 MACD DIF 与量能中位数置 null；`satisfied` 保持 true。 */
const MISSING_OUTPUT: SignalEvidenceOutput = patchSignal(S16_OUTPUT, signal => ({
  macd_divergence: { ...signal.macd_divergence, previous_dif: null, new_dif: null },
  volume_weakening: { ...signal.volume_weakening, median_20: null },
}));

/** S57-CONFLICT：S16 的 output，硬条件结论与 signal 冲突（防御用例）。 */
const CONFLICT_OUTPUT: SignalEvidenceOutput = patchSignal(S16_OUTPUT, signal => ({
  macd_divergence: { ...signal.macd_divergence, satisfied: false },
}));

/**
 * S57-FROZEN-OWNER：S16 + 验收证据包态的 owner 确认。
 * `owner_decision_ref` 是纯文本引用（不含协议前缀）：`src/trade` 静态扫描禁止外部 URL。
 */
const FROZEN_OWNER_OUTPUT: SignalEvidenceOutput = {
  ...S16_OUTPUT,
  parameter_status: {
    state: 'owner_confirmed',
    frozen: true,
    owner_decision_ref: 'zengyufei/trade-keel#55#issuecomment-7976687311',
  },
};

/** S57-FREEZE-UNKNOWN：S16 + `parameter_status: null`（冻结状态未知，按未冻结展示）。 */
const FREEZE_UNKNOWN_OUTPUT: SignalEvidenceOutput = {
  ...S16_OUTPUT,
  parameter_status: null,
};

/* -------------------------------------------------------------------------- */
/* 样本目录                                                                     */
/* -------------------------------------------------------------------------- */

const DEFAULT_SAMPLE: SignalEvidenceRecord = {
  record_id: DEFAULT_SIGNAL_SAMPLE_ID,
  output: S16_OUTPUT,
  observation: null,
  context: SAMPLE_CONTEXT,
};

/**
 * 契约 §5 表的 11 条固定样本（正文写「12 条」，表内实际 11 行，以表为准）。
 * 顺序即文档顺序；index 0 是缺省样本。
 */
export const SIGNAL_EVIDENCE_SAMPLES: readonly SignalEvidenceRecord[] = [
  DEFAULT_SAMPLE,
  {
    record_id: 'S57-S11',
    output: S11_OUTPUT,
    observation: null,
    context: SAMPLE_CONTEXT,
  },
  {
    record_id: 'S57-S17',
    output: S17_OUTPUT,
    observation: null,
    context: SAMPLE_CONTEXT,
  },
  {
    record_id: 'S57-S21',
    output: S21_OUTPUT,
    observation: null,
    context: SAMPLE_CONTEXT,
  },
  {
    record_id: 'S57-S20',
    output: S20_OUTPUT,
    observation: null,
    context: SAMPLE_CONTEXT,
  },
  {
    record_id: 'S57-OBS',
    output: OBS_OUTPUT,
    observation: OBS_OBSERVATION,
    context: SAMPLE_CONTEXT,
  },
  {
    record_id: 'S57-NOT-RUN',
    output: NOT_RUN_OUTPUT,
    observation: null,
    context: NOT_RUN_CONTEXT,
  },
  {
    record_id: 'S57-MISSING',
    output: MISSING_OUTPUT,
    observation: null,
    context: SAMPLE_CONTEXT,
  },
  {
    record_id: 'S57-CONFLICT',
    output: CONFLICT_OUTPUT,
    observation: null,
    context: SAMPLE_CONTEXT,
  },
  {
    record_id: 'S57-FROZEN-OWNER',
    output: FROZEN_OWNER_OUTPUT,
    observation: null,
    context: SAMPLE_CONTEXT,
  },
  {
    record_id: 'S57-FREEZE-UNKNOWN',
    output: FREEZE_UNKNOWN_OUTPUT,
    observation: null,
    context: SAMPLE_CONTEXT,
  },
];

/** 按 `record_id` 查找固定样本；未知值回落到缺省样本，不抛错、无副作用。 */
export function findSignalEvidenceSample(recordId?: string): SignalEvidenceRecord {
  if (recordId === undefined) {
    return DEFAULT_SAMPLE;
  }
  return SIGNAL_EVIDENCE_SAMPLES.find(sample => sample.record_id === recordId) ?? DEFAULT_SAMPLE;
}
