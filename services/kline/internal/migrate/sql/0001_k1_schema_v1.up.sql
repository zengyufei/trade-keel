-- K1 schema v1 (#15), Up.
-- Creates the four K1 tables, their unique keys and the indexes the contract
-- reads need. close_time is deliberately absent: it equals open_time plus the
-- bar duration and is derived by readers (ADR-0005, GLOSSARY).

CREATE TABLE candle (
    exchange     text        NOT NULL,
    inst_id      text        NOT NULL,
    bar          text        NOT NULL,
    open_time    timestamptz NOT NULL,
    state        text        NOT NULL,
    revision     bigint      NOT NULL,
    open         text        NOT NULL,
    high         text        NOT NULL,
    low          text        NOT NULL,
    close        text        NOT NULL,
    volume       text        NOT NULL,
    quote_volume text        NULL,
    trade_count  bigint      NULL,
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT candle_key PRIMARY KEY (exchange, inst_id, bar, open_time),
    CONSTRAINT candle_state_check CHECK (state IN ('provisional', 'closed')),
    CONSTRAINT candle_revision_check CHECK (revision >= 1),
    CONSTRAINT candle_open_decimal_check CHECK (open ~ '^[0-9]+(\.[0-9]+)?$'),
    CONSTRAINT candle_high_decimal_check CHECK (high ~ '^[0-9]+(\.[0-9]+)?$'),
    CONSTRAINT candle_low_decimal_check CHECK (low ~ '^[0-9]+(\.[0-9]+)?$'),
    CONSTRAINT candle_close_decimal_check CHECK (close ~ '^[0-9]+(\.[0-9]+)?$'),
    CONSTRAINT candle_volume_decimal_check CHECK (volume ~ '^[0-9]+(\.[0-9]+)?$'),
    CONSTRAINT candle_quote_volume_decimal_check CHECK (quote_volume IS NULL OR quote_volume ~ '^[0-9]+(\.[0-9]+)?$'),
    CONSTRAINT candle_trade_count_check CHECK (trade_count IS NULL OR trade_count >= 0)
);

-- Contract reads filter by instId + bar + time range and may omit exchange.
CREATE INDEX candle_inst_id_bar_open_time_idx ON candle (inst_id, bar, open_time);

CREATE TABLE collect_task (
    id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    exchange     text        NOT NULL,
    category     text        NOT NULL,
    inst_id      text        NOT NULL,
    bar          text        NOT NULL,
    range_start  timestamptz NOT NULL,
    range_end    timestamptz NOT NULL,
    task_type    text        NOT NULL,
    state        text        NOT NULL,
    attempt      integer     NOT NULL DEFAULT 0,
    max_attempts integer     NOT NULL,
    priority     integer     NOT NULL DEFAULT 0,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    last_error   text        NULL,
    CONSTRAINT task_key UNIQUE (exchange, category, inst_id, bar, range_start, range_end, task_type),
    CONSTRAINT collect_task_state_check CHECK (state IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
    CONSTRAINT collect_task_attempt_check CHECK (attempt >= 0),
    CONSTRAINT collect_task_max_attempts_check CHECK (max_attempts >= 1),
    CONSTRAINT collect_task_range_check CHECK (range_end >= range_start)
);

-- Single-worker scheduling reads pending tasks by priority.
CREATE INDEX collect_task_state_priority_idx ON collect_task (state, priority, created_at);

CREATE TABLE backfill_cursor (
    inst_id                  text        NOT NULL,
    bar                      text        NOT NULL,
    task_id                  bigint      NOT NULL REFERENCES collect_task (id) ON DELETE CASCADE,
    last_confirmed_open_time timestamptz NULL,
    updated_at               timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT backfill_cursor_key UNIQUE (inst_id, bar, task_id)
);
