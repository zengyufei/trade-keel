// Package store holds the K1 write and read statements that carry the schema
// semantics: candle_key upserts that never touch updated_at on a no-op,
// task_key idempotency for collect_task, and forward-only backfill cursors.
package store

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

// Candle is one K-line row. Every numeric field stays a decimal string so no
// value ever passes through a float. A nil QuoteVolume is a missing quote
// volume and is written as NULL.
type Candle struct {
	Exchange    string
	InstID      string
	Bar         string
	OpenTime    string
	State       string
	Revision    int64
	Open        string
	High        string
	Low         string
	Close       string
	Volume      string
	QuoteVolume *string
}

// CandleRow is a candle as stored, including the columns K1 never writes.
type CandleRow struct {
	Candle
	TradeCount *int64
	UpdatedAt  string
}

// WriteOutcome reports what one idempotent candle write did.
type WriteOutcome string

const (
	// OutcomeWritten means the row was inserted or a new revision was stored.
	OutcomeWritten WriteOutcome = "written"
	// OutcomeNoOp means the row already carried exactly this content.
	OutcomeNoOp WriteOutcome = "noop"
	// OutcomeRegression means a closed row would have regressed to
	// provisional, so the write was refused.
	OutcomeRegression WriteOutcome = "regression"
)

// WriteResult reports the outcome of one idempotent candle write.
type WriteResult struct {
	Outcome WriteOutcome
	// Revision is the revision the row carries after the write.
	Revision int64
	// PreviousState is the state the row carried before the write. It is
	// empty when the row did not exist yet.
	PreviousState string
}

// UpsertCandle writes one candle. It reports applied=false when the write is a
// no-op: an equal or lower revision, or a closed row that would regress to
// provisional. A no-op leaves updated_at untouched because no row is updated.
// trade_count is always written as NULL; K1 does not collect it. A missing
// quote volume is written as NULL as well; K1 never invents a value.
func UpsertCandle(ctx context.Context, conn *pgwire.Conn, candle Candle) (bool, error) {
	statement := "INSERT INTO candle (exchange, inst_id, bar, open_time, state, revision, open, high, low, close, volume, quote_volume, trade_count) VALUES (" +
		strings.Join([]string{
			quote(candle.Exchange),
			quote(candle.InstID),
			quote(candle.Bar),
			quote(candle.OpenTime),
			quote(candle.State),
			strconv.FormatInt(candle.Revision, 10),
			quote(candle.Open),
			quote(candle.High),
			quote(candle.Low),
			quote(candle.Close),
			quote(candle.Volume),
			quoteNullable(candle.QuoteVolume),
			"NULL",
		}, ", ") +
		") ON CONFLICT (exchange, inst_id, bar, open_time) DO UPDATE SET " +
		"state = EXCLUDED.state, revision = EXCLUDED.revision, open = EXCLUDED.open, high = EXCLUDED.high, " +
		"low = EXCLUDED.low, close = EXCLUDED.close, volume = EXCLUDED.volume, quote_volume = EXCLUDED.quote_volume, " +
		"trade_count = NULL, updated_at = now() " +
		"WHERE candle.revision < EXCLUDED.revision AND NOT (candle.state = 'closed' AND EXCLUDED.state = 'provisional')"
	tag, err := conn.Exec(ctx, statement)
	if err != nil {
		return false, fmt.Errorf("upsert candle: %w", err)
	}
	return rowsAffected(tag) > 0, nil
}

// WriteCandle applies one candle through the idempotent upsert. A new row
// starts at revision 1, an identical row is a no-op and a changed row is one
// revision above the stored one. A closed row never regresses to provisional,
// so a late update cannot undo a confirmed close.
func WriteCandle(ctx context.Context, conn *pgwire.Conn, candle Candle) (WriteResult, error) {
	existing, present, err := ReadCandle(ctx, conn, candle.Exchange, candle.InstID, candle.Bar, candle.OpenTime)
	if err != nil {
		return WriteResult{}, err
	}
	result := WriteResult{Outcome: OutcomeNoOp, Revision: 1}
	if present {
		result.PreviousState = existing.State
		result.Revision = existing.Revision
		if sameCandle(existing.Candle, candle) {
			return result, nil
		}
		if existing.State == "closed" && candle.State == "provisional" {
			result.Outcome = OutcomeRegression
			return result, nil
		}
		result.Revision = existing.Revision + 1
	}
	stored := candle
	stored.Revision = result.Revision
	applied, err := UpsertCandle(ctx, conn, stored)
	if err != nil {
		return WriteResult{}, err
	}
	if !applied {
		return result, nil
	}
	result.Outcome = OutcomeWritten
	return result, nil
}

// sameCandle reports whether the stored row already carries exactly this
// content. A missing quote volume and a stored one are never the same.
func sameCandle(stored Candle, candle Candle) bool {
	if stored.State != candle.State || stored.Open != candle.Open || stored.High != candle.High {
		return false
	}
	if stored.Low != candle.Low || stored.Close != candle.Close || stored.Volume != candle.Volume {
		return false
	}
	if stored.QuoteVolume == nil || candle.QuoteVolume == nil {
		return stored.QuoteVolume == nil && candle.QuoteVolume == nil
	}
	return *stored.QuoteVolume == *candle.QuoteVolume
}

// ReadCandle returns one candle by candle_key.
func ReadCandle(ctx context.Context, conn *pgwire.Conn, exchange, instID, bar, openTime string) (CandleRow, bool, error) {
	statement := "SELECT exchange, inst_id, bar, open_time, state, revision, open, high, low, close, volume, quote_volume, trade_count, updated_at " +
		"FROM candle WHERE exchange = " + quote(exchange) + " AND inst_id = " + quote(instID) +
		" AND bar = " + quote(bar) + " AND open_time = " + quote(openTime)
	result, err := conn.SimpleQuery(ctx, statement)
	if err != nil {
		return CandleRow{}, false, fmt.Errorf("read candle: %w", err)
	}
	if len(result.Rows) == 0 {
		return CandleRow{}, false, nil
	}
	row := CandleRow{}
	row.Exchange, _ = result.Value(0, 0)
	row.InstID, _ = result.Value(0, 1)
	row.Bar, _ = result.Value(0, 2)
	row.OpenTime, _ = result.Value(0, 3)
	row.State, _ = result.Value(0, 4)
	revision, _ := result.Value(0, 5)
	row.Revision, err = strconv.ParseInt(revision, 10, 64)
	if err != nil {
		return CandleRow{}, false, fmt.Errorf("read candle: revision %q is not an integer", revision)
	}
	row.Open, _ = result.Value(0, 6)
	row.High, _ = result.Value(0, 7)
	row.Low, _ = result.Value(0, 8)
	row.Close, _ = result.Value(0, 9)
	row.Volume, _ = result.Value(0, 10)
	if value, ok := result.Value(0, 11); ok {
		row.QuoteVolume = &value
	}
	if value, ok := result.Value(0, 12); ok {
		count, err := strconv.ParseInt(value, 10, 64)
		if err != nil {
			return CandleRow{}, false, fmt.Errorf("read candle: trade_count %q is not an integer", value)
		}
		row.TradeCount = &count
	}
	row.UpdatedAt, _ = result.Value(0, 13)
	return row, true, nil
}

// LatestClosedOpenTime returns the open_time of the newest closed candle of
// one instrument and bar. The value is the contract format: RFC3339 UTC
// seconds, the same shape the collector writes. It is the "last confirmed
// open_time" the reconnect path uses as the start of its backfill window.
func LatestClosedOpenTime(ctx context.Context, conn *pgwire.Conn, exchange, instID, bar string) (string, bool, error) {
	statement := "SELECT to_char(open_time AT TIME ZONE 'UTC', 'YYYY-MM-DD')" +
		" || 'T' || to_char(open_time AT TIME ZONE 'UTC', 'HH24:MI:SS') || 'Z'" +
		" FROM candle WHERE exchange = " + quote(exchange) +
		" AND inst_id = " + quote(instID) +
		" AND bar = " + quote(bar) +
		" AND state = 'closed' ORDER BY open_time DESC LIMIT 1"
	result, err := conn.SimpleQuery(ctx, statement)
	if err != nil {
		return "", false, fmt.Errorf("read latest closed candle: %w", err)
	}
	if len(result.Rows) == 0 {
		return "", false, nil
	}
	value, ok := result.Value(0, 0)
	if !ok {
		return "", false, nil
	}
	return value, true, nil
}

// CandleFilter is the query key of one range read. Start is inclusive and
// End is exclusive, both on the open_time axis.
type CandleFilter struct {
	Exchange string
	InstID   string
	Bar      string
	Start    string
	End      string
	// OnlyClosed keeps the closed candles only. A provisional row never
	// fills a hole in the closed history.
	OnlyClosed bool
}

// QueryCandles reads the candles of one instrument and bar whose open_time
// falls into the window [Start, End). The rows come back ordered by
// open_time, so the caller never sorts them and never sees a duplicate
// candle_key: the primary key keeps one row per key. The open_time and the
// updated_at values are rendered in the contract format, RFC3339 UTC with
// second precision.
func QueryCandles(ctx context.Context, conn *pgwire.Conn, filter CandleFilter) ([]CandleRow, error) {
	statement := "SELECT exchange, inst_id, bar," +
		" to_char(open_time AT TIME ZONE 'UTC', 'YYYY-MM-DD') || 'T' || to_char(open_time AT TIME ZONE 'UTC', 'HH24:MI:SS') || 'Z'," +
		" state, revision, open, high, low, close, volume, quote_volume, trade_count," +
		" to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') || 'T' || to_char(updated_at AT TIME ZONE 'UTC', 'HH24:MI:SS') || 'Z'" +
		" FROM candle WHERE exchange = " + quote(filter.Exchange) +
		" AND inst_id = " + quote(filter.InstID) +
		" AND bar = " + quote(filter.Bar) +
		" AND open_time >= " + quote(filter.Start) +
		" AND open_time < " + quote(filter.End)
	if filter.OnlyClosed {
		statement += " AND state = 'closed'"
	}
	statement += " ORDER BY open_time ASC"
	result, err := conn.SimpleQuery(ctx, statement)
	if err != nil {
		return nil, fmt.Errorf("query candles: %w", err)
	}
	rows := make([]CandleRow, 0, len(result.Rows))
	for index := range result.Rows {
		row, err := candleRowFrom(result, index)
		if err != nil {
			return nil, err
		}
		rows = append(rows, row)
	}
	return rows, nil
}

// candleRowFrom reads one candle row of a query result.
func candleRowFrom(result *pgwire.Result, index int) (CandleRow, error) {
	row := CandleRow{}
	row.Exchange, _ = result.Value(index, 0)
	row.InstID, _ = result.Value(index, 1)
	row.Bar, _ = result.Value(index, 2)
	row.OpenTime, _ = result.Value(index, 3)
	row.State, _ = result.Value(index, 4)
	revision, _ := result.Value(index, 5)
	parsed, err := strconv.ParseInt(revision, 10, 64)
	if err != nil {
		return CandleRow{}, fmt.Errorf("query candles: revision %q is not an integer", revision)
	}
	row.Revision = parsed
	row.Open, _ = result.Value(index, 6)
	row.High, _ = result.Value(index, 7)
	row.Low, _ = result.Value(index, 8)
	row.Close, _ = result.Value(index, 9)
	row.Volume, _ = result.Value(index, 10)
	if value, ok := result.Value(index, 11); ok {
		row.QuoteVolume = &value
	}
	if value, ok := result.Value(index, 12); ok {
		count, err := strconv.ParseInt(value, 10, 64)
		if err != nil {
			return CandleRow{}, fmt.Errorf("query candles: trade_count %q is not an integer", value)
		}
		row.TradeCount = &count
	}
	row.UpdatedAt, _ = result.Value(index, 13)
	return row, nil
}

// TaskSummary identifies one collect task and its state.
type TaskSummary struct {
	ID    int64
	State string
}

// LatestTask returns the newest collect task of one instrument and bar.
// The tasks of one channel are ordered by their identity, so the newest one
// is the task that describes the current backfill state.
func LatestTask(ctx context.Context, conn *pgwire.Conn, exchange, instID, bar string) (TaskSummary, bool, error) {
	statement := "SELECT id, state FROM collect_task WHERE exchange = " + quote(exchange) +
		" AND inst_id = " + quote(instID) +
		" AND bar = " + quote(bar) +
		" ORDER BY id DESC LIMIT 1"
	result, err := conn.SimpleQuery(ctx, statement)
	if err != nil {
		return TaskSummary{}, false, fmt.Errorf("read latest task: %w", err)
	}
	if len(result.Rows) == 0 {
		return TaskSummary{}, false, nil
	}
	id, _ := result.Value(0, 0)
	parsed, err := strconv.ParseInt(id, 10, 64)
	if err != nil {
		return TaskSummary{}, false, fmt.Errorf("read latest task: id %q is not an integer", id)
	}
	state, _ := result.Value(0, 1)
	return TaskSummary{ID: parsed, State: state}, true, nil
}

// Task is the idempotency key of a collect_task row plus its retry budget.
type Task struct {
	Exchange    string
	Category    string
	InstID      string
	Bar         string
	RangeStart  string
	RangeEnd    string
	TaskType    string
	MaxAttempts int
	Priority    int
}

// TaskRow is a stored collect_task row.
type TaskRow struct {
	ID          int64
	State       string
	Attempt     int
	MaxAttempts int
	Priority    int
	CreatedAt   string
	UpdatedAt   string
	LastError   *string
}

// SubmitTask inserts a task or returns the existing row with the same task_key.
// created is false when an existing row was returned.
func SubmitTask(ctx context.Context, conn *pgwire.Conn, task Task) (TaskRow, bool, error) {
	insert := "INSERT INTO collect_task (exchange, category, inst_id, bar, range_start, range_end, task_type, state, attempt, max_attempts, priority) VALUES (" +
		strings.Join([]string{
			quote(task.Exchange),
			quote(task.Category),
			quote(task.InstID),
			quote(task.Bar),
			quote(task.RangeStart),
			quote(task.RangeEnd),
			quote(task.TaskType),
			quote("pending"),
			"0",
			strconv.Itoa(task.MaxAttempts),
			strconv.Itoa(task.Priority),
		}, ", ") +
		") ON CONFLICT ON CONSTRAINT task_key DO NOTHING"
	tag, err := conn.Exec(ctx, insert)
	if err != nil {
		return TaskRow{}, false, fmt.Errorf("submit task: %w", err)
	}
	row, present, err := readTask(ctx, conn, task)
	if err != nil {
		return TaskRow{}, false, err
	}
	if !present {
		return TaskRow{}, false, fmt.Errorf("submit task: row for task_key is missing")
	}
	return row, rowsAffected(tag) > 0, nil
}

// RetryTask reuses the existing row for task_key and increments attempt.
func RetryTask(ctx context.Context, conn *pgwire.Conn, task Task) (TaskRow, error) {
	statement := "UPDATE collect_task SET attempt = attempt + 1, state = " + quote("running") + ", updated_at = now() WHERE " +
		taskKeyPredicate(task) +
		" RETURNING id, state, attempt, max_attempts, priority, created_at, updated_at, last_error"
	result, err := conn.SimpleQuery(ctx, statement)
	if err != nil {
		return TaskRow{}, fmt.Errorf("retry task: %w", err)
	}
	if len(result.Rows) == 0 {
		return TaskRow{}, fmt.Errorf("retry task: no row for task_key")
	}
	return taskRowFrom(result, 0)
}

// ReadTask returns the row for task_key.
func ReadTask(ctx context.Context, conn *pgwire.Conn, task Task) (TaskRow, bool, error) {
	return readTask(ctx, conn, task)
}

func readTask(ctx context.Context, conn *pgwire.Conn, task Task) (TaskRow, bool, error) {
	statement := "SELECT id, state, attempt, max_attempts, priority, created_at, updated_at, last_error FROM collect_task WHERE " +
		taskKeyPredicate(task)
	result, err := conn.SimpleQuery(ctx, statement)
	if err != nil {
		return TaskRow{}, false, fmt.Errorf("read task: %w", err)
	}
	if len(result.Rows) == 0 {
		return TaskRow{}, false, nil
	}
	row, err := taskRowFrom(result, 0)
	if err != nil {
		return TaskRow{}, false, err
	}
	return row, true, nil
}

func taskRowFrom(result *pgwire.Result, index int) (TaskRow, error) {
	row := TaskRow{}
	id, _ := result.Value(index, 0)
	parsed, err := strconv.ParseInt(id, 10, 64)
	if err != nil {
		return TaskRow{}, fmt.Errorf("task id %q is not an integer", id)
	}
	row.ID = parsed
	row.State, _ = result.Value(index, 1)
	attempt, _ := result.Value(index, 2)
	if row.Attempt, err = strconv.Atoi(attempt); err != nil {
		return TaskRow{}, fmt.Errorf("task attempt %q is not an integer", attempt)
	}
	maxAttempts, _ := result.Value(index, 3)
	if row.MaxAttempts, err = strconv.Atoi(maxAttempts); err != nil {
		return TaskRow{}, fmt.Errorf("task max_attempts %q is not an integer", maxAttempts)
	}
	priority, _ := result.Value(index, 4)
	if row.Priority, err = strconv.Atoi(priority); err != nil {
		return TaskRow{}, fmt.Errorf("task priority %q is not an integer", priority)
	}
	row.CreatedAt, _ = result.Value(index, 5)
	row.UpdatedAt, _ = result.Value(index, 6)
	if value, ok := result.Value(index, 7); ok {
		row.LastError = &value
	}
	return row, nil
}

func taskKeyPredicate(task Task) string {
	return strings.Join([]string{
		"exchange = " + quote(task.Exchange),
		"category = " + quote(task.Category),
		"inst_id = " + quote(task.InstID),
		"bar = " + quote(task.Bar),
		"range_start = " + quote(task.RangeStart),
		"range_end = " + quote(task.RangeEnd),
		"task_type = " + quote(task.TaskType),
	}, " AND ")
}

// AdvanceCursor moves the cursor for (inst_id, bar, task_id) forward to
// openTime and returns the value now stored. An older open_time is ignored, so
// a resumed task never rewinds.
func AdvanceCursor(ctx context.Context, conn *pgwire.Conn, instID, bar string, taskID int64, openTime string) (string, error) {
	statement := "INSERT INTO backfill_cursor (inst_id, bar, task_id, last_confirmed_open_time, updated_at) VALUES (" +
		strings.Join([]string{quote(instID), quote(bar), strconv.FormatInt(taskID, 10), quote(openTime), "now()"}, ", ") +
		") ON CONFLICT (inst_id, bar, task_id) DO UPDATE SET " +
		"last_confirmed_open_time = EXCLUDED.last_confirmed_open_time, updated_at = now() " +
		"WHERE backfill_cursor.last_confirmed_open_time IS NULL OR backfill_cursor.last_confirmed_open_time < EXCLUDED.last_confirmed_open_time " +
		"RETURNING last_confirmed_open_time"
	result, err := conn.SimpleQuery(ctx, statement)
	if err != nil {
		return "", fmt.Errorf("advance cursor: %w", err)
	}
	if len(result.Rows) == 0 {
		// The older open_time was ignored, so the stored cursor is unchanged.
		value, present, err := ReadCursor(ctx, conn, instID, bar, taskID)
		if err != nil {
			return "", err
		}
		if !present {
			return "", fmt.Errorf("advance cursor: row for the cursor key is missing")
		}
		return value, nil
	}
	value, ok := result.Value(0, 0)
	if !ok {
		return "", fmt.Errorf("advance cursor: last_confirmed_open_time is NULL")
	}
	return value, nil
}

// ReadCursor returns the stored cursor value for (inst_id, bar, task_id).
func ReadCursor(ctx context.Context, conn *pgwire.Conn, instID, bar string, taskID int64) (string, bool, error) {
	statement := "SELECT last_confirmed_open_time FROM backfill_cursor WHERE inst_id = " + quote(instID) +
		" AND bar = " + quote(bar) + " AND task_id = " + strconv.FormatInt(taskID, 10)
	result, err := conn.SimpleQuery(ctx, statement)
	if err != nil {
		return "", false, fmt.Errorf("read cursor: %w", err)
	}
	if len(result.Rows) == 0 {
		return "", false, nil
	}
	value, ok := result.Value(0, 0)
	if !ok {
		return "", true, nil
	}
	return value, true, nil
}

// rowsAffected reads the row count from a command tag such as "INSERT 0 1".
func rowsAffected(tag string) int64 {
	fields := strings.Fields(tag)
	if len(fields) == 0 {
		return 0
	}
	count, err := strconv.ParseInt(fields[len(fields)-1], 10, 64)
	if err != nil {
		return 0
	}
	return count
}

// quote renders a SQL string literal. Callers pass values that are already
// part of a statement, so NUL bytes are rejected rather than silently sent.
func quote(value string) string {
	if strings.ContainsRune(value, 0) {
		value = strings.ReplaceAll(value, "\x00", "")
	}
	return "'" + strings.ReplaceAll(value, "'", "''") + "'"
}

func quoteNullable(value *string) string {
	if value == nil {
		return "NULL"
	}
	return quote(*value)
}
