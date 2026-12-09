package stream

import (
	"context"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// The health thresholds of the contract. They are the ones of section 9.4
// and are kept in step with the REST surface by a test.
const (
	// DelayedAfterMS is the age from which the data counts as delayed.
	DelayedAfterMS = 10_000
	// StaleAfterMS is the age from which the data counts as stale.
	StaleAfterMS = 30_000
)

// DefaultPollInterval is the interval between two passes of the poller.
const DefaultPollInterval = time.Second

// DefaultLookbackBars is the number of bars one pass reads. The pass
// re-reads a short window instead of tracking a watermark, so a revision
// of an older candle is published as well as a new candle.
const DefaultLookbackBars = 50

// ChangeStore is the read boundary of the poller. The production
// implementation is the PostgreSQL adapter of the history package, so the
// subscription surface and the REST surface read the same rows.
type ChangeStore interface {
	// QueryCandles reads the candles of the requested window.
	QueryCandles(ctx context.Context, filter store.CandleFilter) ([]store.CandleRow, error)
	// LatestClosedOpenTime reads the newest closed open_time of a
	// channel.
	LatestClosedOpenTime(ctx context.Context, exchange, instID, bar string) (string, bool, error)
}

// Poller publishes the stored candles of the configured channels to the
// broker of the subscription surface. It is the source of the kline.update,
// kline.closed and service.status events of a single worker deployment.
type Poller struct {
	options  PollerOptions
	store    ChangeStore
	broker   *Broker
	channels []Key
	interval time.Duration
	lookback int
	now      func() time.Time

	mu     sync.Mutex
	seen   map[Key]map[string]published
	health map[Key]string
}

// published is what the poller already sent for one candle key.
type published struct {
	// revision is the revision of the last published event.
	revision int64
	// closed reports whether the last published event was a final
	// candle.
	closed bool
}

// PollerOptions configures one poller.
type PollerOptions struct {
	// Store is the read boundary of the poller.
	Store ChangeStore
	// Broker is the broker of the subscription server.
	Broker *Broker
	// Channels are the channels the poller publishes.
	Channels []Key
	// Interval is the time between two passes.
	Interval time.Duration
	// LookbackBars is the number of bars one pass reads.
	LookbackBars int
	// Now is the clock of the poller.
	Now func() time.Time
	// Logger is the log sink. A nil value discards the log lines.
	Logger *log.Logger
}

// NewPoller builds the poller.
func NewPoller(options PollerOptions) *Poller {
	if options.Interval <= 0 {
		options.Interval = DefaultPollInterval
	}
	if options.LookbackBars <= 0 {
		options.LookbackBars = DefaultLookbackBars
	}
	if options.Now == nil {
		options.Now = time.Now
	}
	return &Poller{
		options:  options,
		store:    options.Store,
		broker:   options.Broker,
		channels: options.Channels,
		interval: options.Interval,
		lookback: options.LookbackBars,
		now:      options.Now,
		seen:     make(map[Key]map[string]published),
		health:   make(map[Key]string),
	}
}

// logf writes one log line of the poller.
func (p *Poller) logf(format string, args ...any) {
	if p.options.Logger == nil {
		return
	}
	p.options.Logger.Printf(format, args...)
}

// Run publishes the stored candles until the context ends. A pass that
// fails is logged and retried on the next interval: the subscription
// surface is an addition to the REST surface, so a transient read error
// of the poller must never take the query server down.
func (p *Poller) Run(ctx context.Context) error {
	ticker := time.NewTicker(p.interval)
	defer ticker.Stop()
	for {
		if err := p.Tick(ctx); err != nil && ctx.Err() == nil {
			p.logf("stream poller pass failed: %v", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

// Tick runs one pass of the poller. A pass reads the lookback window of
// every channel, publishes the candles whose revision changed and
// publishes the data health of a channel when it changed.
func (p *Poller) Tick(ctx context.Context) error {
	for _, key := range p.channels {
		if err := p.tickChannel(ctx, key); err != nil {
			return err
		}
	}
	return nil
}

// tickChannel runs one pass of one channel.
func (p *Poller) tickChannel(ctx context.Context, key Key) error {
	seconds, ok := contract.BarDurationSeconds(key.Bar)
	if !ok {
		return fmt.Errorf("stream poller: unknown bar literal %q", key.Bar)
	}
	bar := time.Duration(seconds) * time.Second
	now := p.now().UTC()
	start := now.Add(-time.Duration(p.lookback) * bar)
	rows, err := p.store.QueryCandles(ctx, store.CandleFilter{
		Exchange:   contract.ExchangeOkx,
		InstID:     key.InstID,
		Bar:        key.Bar,
		Start:      serverTime(start),
		End:        serverTime(now),
		OnlyClosed: false,
	})
	if err != nil {
		return fmt.Errorf("stream poller: the candles of %s/%s could not be read: %w", key.InstID, key.Bar, err)
	}
	closed := make([]string, 0, len(rows))
	oldest := time.Time{}
	p.prune(key, serverTime(start))
	for _, row := range rows {
		if opened, parseErr := time.Parse(timeLayout, row.OpenTime); parseErr == nil {
			if oldest.IsZero() || opened.Before(oldest) {
				oldest = opened
			}
		}
		if row.State == contract.StateClosed {
			closed = append(closed, row.OpenTime)
		}
		if !p.changed(key, row) {
			continue
		}
		kind := TypeKlineUpdate
		if row.State == contract.StateClosed {
			kind = TypeKlineClosed
		}
		if _, err := p.broker.PublishKline(key, kind, candleOf(row, bar)); err != nil {
			return fmt.Errorf("stream poller: the candle of %s/%s could not be published: %w", key.InstID, key.Bar, err)
		}
	}
	return p.publishStatus(ctx, key, bar, closed, oldest)
}

// prune drops the published state of the candles that fell out of the
// lookback window, so the state of a long running poller stays bounded by
// the window it reads.
func (p *Poller) prune(key Key, windowStart string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	states, present := p.seen[key]
	if !present {
		return
	}
	for openTime := range states {
		if openTime < windowStart {
			delete(states, openTime)
		}
	}
}

// changed reports whether one row has to be published. A row is published
// when its revision grew, and a candle key that was already published as
// closed is never published as provisional again: a closed candle does not
// fall back to an unfinished one.
func (p *Poller) changed(key Key, row store.CandleRow) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	states, present := p.seen[key]
	if !present {
		states = make(map[string]published)
		p.seen[key] = states
	}
	previous, seen := states[row.OpenTime]
	if seen {
		if previous.closed && row.State != contract.StateClosed {
			return false
		}
		if previous.revision >= row.Revision {
			return false
		}
	}
	states[row.OpenTime] = published{revision: row.Revision, closed: row.State == contract.StateClosed}
	return true
}

// publishStatus publishes the data health of one channel when the health
// or the newest closed candle changed.
func (p *Poller) publishStatus(ctx context.Context, key Key, bar time.Duration, closed []string, oldest time.Time) error {
	lastClosed, present, err := p.store.LatestClosedOpenTime(ctx, contract.ExchangeOkx, key.InstID, key.Bar)
	if err != nil {
		return fmt.Errorf("stream poller: the newest closed candle of %s/%s could not be read: %w", key.InstID, key.Bar, err)
	}
	status := Status{Health: contract.HealthUnavailable}
	if present {
		opened, parseErr := time.Parse(timeLayout, lastClosed)
		if parseErr != nil {
			return fmt.Errorf("stream poller: the stored open_time %q is not a contract timestamp", lastClosed)
		}
		status.LastClosedOpenTime = &lastClosed
		gaps := countGapSegments(closed, oldest, opened, bar)
		status.UnresolvedGaps = gaps
		age := p.now().UTC().Sub(opened.Add(bar))
		switch {
		case age < 0:
			// The clock is behind the stored data, so the age cannot be
			// measured and the channel is unavailable.
			status.Health = contract.HealthUnavailable
		case age.Milliseconds() >= StaleAfterMS:
			milliseconds := age.Milliseconds()
			status.DataAgeMS = &milliseconds
			status.Health = contract.HealthStale
		case age.Milliseconds() >= DelayedAfterMS:
			milliseconds := age.Milliseconds()
			status.DataAgeMS = &milliseconds
			status.Health = contract.HealthDelayed
		case gaps > 0:
			milliseconds := age.Milliseconds()
			status.DataAgeMS = &milliseconds
			status.Health = contract.HealthDelayed
		default:
			milliseconds := age.Milliseconds()
			status.DataAgeMS = &milliseconds
			status.Health = contract.HealthHealthy
		}
	}
	signature := status.Health + "|" + stringOf(status.LastClosedOpenTime) + "|" + intString(status.UnresolvedGaps)
	p.mu.Lock()
	previous, published := p.health[key]
	p.health[key] = signature
	p.mu.Unlock()
	if published && previous == signature {
		return nil
	}
	if _, err := p.broker.PublishStatus(key, status); err != nil {
		return fmt.Errorf("stream poller: the status of %s/%s could not be published: %w", key.InstID, key.Bar, err)
	}
	return nil
}

// candleOf turns one stored row into a contract candle. The close_time is
// derived from the open_time and the bar duration, never read from a
// second time source.
func candleOf(row store.CandleRow, bar time.Duration) contract.Candle {
	opened, err := time.Parse(timeLayout, row.OpenTime)
	closeTime := row.OpenTime
	if err == nil {
		closeTime = serverTime(opened.Add(bar))
	}
	return contract.Candle{
		OpenTime:    row.OpenTime,
		CloseTime:   closeTime,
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
	}
}

// countGapSegments returns the number of missing segments between the
// oldest candle of the window and the newest closed candle. A missing bar
// is one segment and a run of missing bars is one segment as well, because
// the contract counts gap segments and not bars. The interval before the
// oldest candle of the window is not counted: a deployment that starts
// collecting later has no data there, which is not a hole of the data it
// serves.
func countGapSegments(closed []string, oldest time.Time, lastClosed time.Time, bar time.Duration) int {
	if oldest.IsZero() || oldest.After(lastClosed) {
		return 0
	}
	known := make(map[string]bool, len(closed))
	for _, openTime := range closed {
		known[openTime] = true
	}
	segments := 0
	missing := false
	for cursor := lastClosed; !cursor.Before(oldest); cursor = cursor.Add(-bar) {
		if known[serverTime(cursor)] {
			if missing {
				segments++
				missing = false
			}
			continue
		}
		missing = true
	}
	if missing {
		segments++
	}
	return segments
}

// stringOf renders an optional string for the signature of a status.
func stringOf(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

// intString renders an integer for the signature of a status.
func intString(value int) string {
	return fmt.Sprintf("%d", value)
}
