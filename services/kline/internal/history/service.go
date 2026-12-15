package history

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// The health thresholds of the contract. A data age below the delayed
// threshold is fresh; the stale threshold ends the pause window.
const (
	// DelayedAfterMS is the age from which the data counts as delayed.
	DelayedAfterMS = 10_000
	// StaleAfterMS is the age from which the data counts as stale.
	StaleAfterMS = 30_000
)

// Store is the read boundary of the history query. The production
// implementation reads the shared store package, so the query path and the
// collection path agree on the candle_key and on the revision semantics.
type Store interface {
	QueryCandles(ctx context.Context, filter store.CandleFilter) ([]store.CandleRow, error)
	LatestClosedOpenTime(ctx context.Context, exchange, instID, bar string) (string, bool, error)
	LatestTask(ctx context.Context, exchange, instID, bar string) (store.TaskSummary, bool, error)
}

// PostgresStore is the PostgreSQL adapter of the read boundary.
type PostgresStore struct {
	mu   sync.Mutex
	conn *pgwire.Conn
}

// NewPostgresStore builds the read boundary over one connection.
func NewPostgresStore(conn *pgwire.Conn) *PostgresStore {
	return &PostgresStore{conn: conn}
}

func (p *PostgresStore) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.conn.Close()
}

// QueryCandles reads the candles of the requested window.
func (p *PostgresStore) QueryCandles(ctx context.Context, filter store.CandleFilter) ([]store.CandleRow, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return store.QueryCandles(ctx, p.conn, filter)
}

// LatestClosedOpenTime reads the newest closed open_time of the channel.
func (p *PostgresStore) LatestClosedOpenTime(ctx context.Context, exchange, instID, bar string) (string, bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return store.LatestClosedOpenTime(ctx, p.conn, exchange, instID, bar)
}

// LatestTask reads the newest collect task of the channel.
func (p *PostgresStore) LatestTask(ctx context.Context, exchange, instID, bar string) (store.TaskSummary, bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return store.LatestTask(ctx, p.conn, exchange, instID, bar)
}

// Service answers the history query.
type Service struct {
	store Store
	now   func() time.Time
}

// NewService builds the query service. The clock is injected so the data
// age and the health are testable without waiting for wall clock time.
func NewService(read Store, now func() time.Time) *Service {
	return &Service{store: read, now: now}
}

// Now returns the current time of the service clock in UTC.
func (s *Service) Now() time.Time {
	return s.now().UTC()
}

// Execute answers one request. A request that the contract refuses returns
// a contract error; a failure of the storage returns an internal error and
// never a partial answer.
func (s *Service) Execute(ctx context.Context, requestID string, request Request) (contract.Response, error) {
	duration, ok := contract.BarDurationSeconds(request.Bar)
	if !ok {
		return contract.Response{}, contract.BadRequest(contract.CodeUnsupportedBar)
	}
	bar := time.Duration(duration) * time.Second
	if countBars(request.Start, request.End, bar) > int64(request.Limit) {
		return contract.Response{}, contract.BadRequest(contract.CodeRangeTooLarge)
	}
	rows, err := s.store.QueryCandles(ctx, store.CandleFilter{
		Exchange:   request.Exchange,
		InstID:     request.InstID,
		Bar:        request.Bar,
		Start:      FormatTime(request.Start),
		End:        FormatTime(request.End),
		OnlyClosed: request.OnlyClosed,
	})
	if err != nil {
		return contract.Response{}, fmt.Errorf("history query: %w", err)
	}
	candles, err := buildCandles(rows, bar)
	if err != nil {
		return contract.Response{}, err
	}
	covered := make([]interval, 0, len(candles))
	for _, candle := range candles {
		opened, err := parseTime(candle.OpenTime)
		if err != nil {
			return contract.Response{}, fmt.Errorf("history query: stored open_time %q is not a contract timestamp", candle.OpenTime)
		}
		closed := opened.Add(bar)
		if closed.After(request.End) {
			closed = request.End
		}
		covered = append(covered, interval{from: opened, to: closed})
	}
	ratio, gaps := computeCoverage(request.Start, request.End, covered)
	freshness, err := s.freshness(ctx, request, bar, gaps)
	if err != nil {
		return contract.Response{}, err
	}
	backfill, err := s.backfill(ctx, request)
	if err != nil {
		return contract.Response{}, err
	}
	return contract.Response{
		ContractVersion: contract.Version,
		RequestID:       requestID,
		GeneratedAt:     FormatTime(s.Now()),
		Query:           request.Echo(),
		Coverage: contract.Coverage{
			RequestedStart: FormatTime(request.Start),
			RequestedEnd:   FormatTime(request.End),
			CoveredRatio:   ratio,
			Gaps:           gaps,
		},
		Freshness: freshness,
		Backfill:  backfill,
		Candles:   candles,
	}, nil
}

// buildCandles turns the stored rows into contract candles. The close_time
// is derived from the open_time and the bar duration, never read from a
// second time source.
func buildCandles(rows []store.CandleRow, bar time.Duration) ([]contract.Candle, error) {
	candles := make([]contract.Candle, 0, len(rows))
	for _, row := range rows {
		opened, err := parseTime(row.OpenTime)
		if err != nil {
			return nil, fmt.Errorf("history query: stored open_time %q is not a contract timestamp", row.OpenTime)
		}
		candles = append(candles, contract.Candle{
			OpenTime:    row.OpenTime,
			CloseTime:   FormatTime(opened.Add(bar)),
			Open:        row.Open,
			High:        row.High,
			Low:         row.Low,
			Close:       row.Close,
			Volume:      row.Volume,
			QuoteVolume: row.QuoteVolume,
			TradeCount:  row.TradeCount,
			State:       row.State,
			Revision:    row.Revision,
			UpdatedAt:   row.UpdatedAt,
		})
	}
	return candles, nil
}

// freshness reports the data age and the health of the queried channel. The
// thresholds are the frozen ones: an age of ten seconds is delayed, an age
// of thirty seconds is stale, and a missing gap downgrades a fresh channel
// to delayed so a hole is never hidden by a new message.
func (s *Service) freshness(ctx context.Context, request Request, bar time.Duration, gaps []contract.Gap) (contract.Freshness, error) {
	lastClosed, present, err := s.store.LatestClosedOpenTime(ctx, request.Exchange, request.InstID, request.Bar)
	if err != nil {
		return contract.Freshness{}, fmt.Errorf("history freshness: %w", err)
	}
	if !present {
		return contract.Freshness{Health: contract.HealthUnavailable}, nil
	}
	opened, err := parseTime(lastClosed)
	if err != nil {
		return contract.Freshness{}, fmt.Errorf("history freshness: stored open_time %q is not a contract timestamp", lastClosed)
	}
	age := s.Now().Sub(opened.Add(bar))
	if age < 0 {
		// The clock is behind the stored data, so the age cannot be
		// measured and the channel is unavailable.
		return contract.Freshness{
			LastClosedOpenTime: &lastClosed,
			Health:             contract.HealthUnavailable,
		}, nil
	}
	// Ignore gaps wholly after the latest closed bar: that interval is the
	// still-forming tail, not missing required closed data.
	gapCount := 0
	closedThrough := opened.Add(bar)
	for _, gap := range gaps {
		from, parseErr := parseTime(gap.From)
		if parseErr != nil || from.Before(closedThrough) {
			gapCount++
		}
	}
	milliseconds := age.Milliseconds()
	health := contract.HealthHealthy
	switch {
	case milliseconds >= StaleAfterMS:
		health = contract.HealthStale
	case milliseconds >= DelayedAfterMS:
		health = contract.HealthDelayed
	case gapCount > 0:
		health = contract.HealthDelayed
	}
	return contract.Freshness{
		LastClosedOpenTime: &lastClosed,
		DataAgeMS:          &milliseconds,
		Health:             health,
	}, nil
}

// backfill reports the state of the backfill task of the queried channel.
// A finished or cancelled task leaves the channel idle.
func (s *Service) backfill(ctx context.Context, request Request) (contract.Backfill, error) {
	task, present, err := s.store.LatestTask(ctx, request.Exchange, request.InstID, request.Bar)
	if err != nil {
		return contract.Backfill{}, fmt.Errorf("history backfill: %w", err)
	}
	if !present {
		return contract.Backfill{State: contract.BackfillIdle}, nil
	}
	switch task.State {
	case "pending":
		return contract.Backfill{State: contract.BackfillScheduled, TaskID: taskIdentifier(task.ID)}, nil
	case "running":
		return contract.Backfill{State: contract.BackfillRunning, TaskID: taskIdentifier(task.ID)}, nil
	case "failed":
		return contract.Backfill{State: contract.BackfillFailed, TaskID: taskIdentifier(task.ID)}, nil
	default:
		return contract.Backfill{State: contract.BackfillIdle}, nil
	}
}

// taskIdentifier renders the task identity of the backfill section.
func taskIdentifier(id int64) *string {
	value := strconv.FormatInt(id, 10)
	return &value
}

// interval is one covered interval of the requested range.
type interval struct {
	from time.Time
	to   time.Time
}

// countBars returns the number of bar openings that fall into the window
// [start, end). It is the number of bars the request asks for, so a request
// that asks for more than the limit is refused instead of truncated.
func countBars(start, end time.Time, bar time.Duration) int64 {
	if !end.After(start) || bar <= 0 {
		return 0
	}
	first := start.Truncate(bar)
	if first.Before(start) {
		first = first.Add(bar)
	}
	if !first.Before(end) {
		return 0
	}
	difference := end.Sub(first)
	count := int64(difference / bar)
	if difference%bar != 0 {
		count++
	}
	return count
}

// computeCoverage returns the covered ratio of the requested range and the
// missing intervals. The covered intervals are the bars the service holds
// inside the window, so a missing bar shows up as a gap instead of being
// hidden by a partial answer.
func computeCoverage(start, end time.Time, covered []interval) (float64, []contract.Gap) {
	gaps := []contract.Gap{}
	if !end.After(start) {
		return 0, gaps
	}
	merged := mergeIntervals(covered)
	cursor := start
	coveredDuration := time.Duration(0)
	for _, span := range merged {
		if span.from.After(cursor) {
			gaps = append(gaps, contract.Gap{From: FormatTime(cursor), To: FormatTime(minTime(span.from, end))})
		}
		if span.to.After(cursor) {
			cursor = span.to
		}
		if !cursor.Before(end) {
			break
		}
	}
	if cursor.Before(end) {
		gaps = append(gaps, contract.Gap{From: FormatTime(cursor), To: FormatTime(end)})
	}
	for _, span := range merged {
		from := maxTime(span.from, start)
		to := minTime(span.to, end)
		if to.After(from) {
			coveredDuration += to.Sub(from)
		}
	}
	total := end.Sub(start)
	if total <= 0 {
		return 0, gaps
	}
	ratio := float64(coveredDuration) / float64(total)
	if ratio > 1 {
		ratio = 1
	}
	if ratio < 0 {
		ratio = 0
	}
	return ratio, gaps
}

// mergeIntervals sorts the covered intervals and merges the overlapping
// ones, so a covered span is never counted twice.
func mergeIntervals(spans []interval) []interval {
	sorted := make([]interval, 0, len(spans))
	for _, span := range spans {
		if span.to.After(span.from) {
			sorted = append(sorted, span)
		}
	}
	sort.Slice(sorted, func(first, second int) bool {
		return sorted[first].from.Before(sorted[second].from)
	})
	merged := make([]interval, 0, len(sorted))
	for _, span := range sorted {
		if len(merged) == 0 {
			merged = append(merged, span)
			continue
		}
		last := &merged[len(merged)-1]
		if span.from.After(last.to) {
			merged = append(merged, span)
			continue
		}
		if span.to.After(last.to) {
			last.to = span.to
		}
	}
	return merged
}

// minTime returns the earlier of two instants.
func minTime(first, second time.Time) time.Time {
	if first.Before(second) {
		return first
	}
	return second
}

// maxTime returns the later of two instants.
func maxTime(first, second time.Time) time.Time {
	if first.After(second) {
		return first
	}
	return second
}
