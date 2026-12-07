// Package collect turns OKX history pages into candle rows. It fills the
// initial closed window for every instrument and bar, then polls the newest
// row, and it writes every candle through the idempotent store upsert.
package collect

import (
	"context"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// InitialWindow is the number of closed candles the initial fill collects for
// every instrument and bar combination.
const InitialWindow = 200

// maxPages bounds the page requests per combination: two full pages plus one
// confirmation page. OKX returns the forming candle at the head of the first
// page, so two pages carry 199 closed candles and the third page completes
// the window. The third page is also the empty-page confirmation when the
// source has no more data.
const maxPages = 3

// pollLimit is the number of rows a poll reads: the forming candle plus the
// one that just closed.
const pollLimit = 2

// Options configures a collector.
type Options struct {
	Client  *okx.Client
	Conn    *pgwire.Conn
	InstIDs []string
	Bars    []string
	Warn    io.Writer
	Info    io.Writer
}

// Stats counts what one pass did.
type Stats struct {
	Combinations int
	Collected    int
	Written      int
	NoOp         int
	Skipped      int
	Rejected     int
}

// String renders the counters for a log line.
func (s Stats) String() string {
	return fmt.Sprintf("combinations=%d collected=%d written=%d noop=%d skipped=%d rejected=%d",
		s.Combinations, s.Collected, s.Written, s.NoOp, s.Skipped, s.Rejected)
}

// Collector fills and polls candles for one configuration.
type Collector struct {
	options Options
}

// New builds a collector.
func New(options Options) *Collector {
	if options.Warn == nil {
		options.Warn = io.Discard
	}
	if options.Info == nil {
		options.Info = io.Discard
	}
	return &Collector{options: options}
}

// SyncOnce fills the initial closed window for every instrument and bar
// combination. Only closed candles are written; a provisional row is only
// observed by a poll.
func (c *Collector) SyncOnce(ctx context.Context) (Stats, error) {
	stats := Stats{}
	for _, instID := range c.options.InstIDs {
		for _, bar := range c.options.Bars {
			stats.Combinations++
			candles, pageStats, err := fetchWindow(ctx, c.options.Client, instID, bar, c.warn)
			stats.Collected += pageStats.Collected
			stats.Rejected += pageStats.Rejected
			stats.Skipped += pageStats.Skipped
			if err != nil {
				return stats, err
			}
			if len(candles) == 0 {
				return stats, fmt.Errorf("combination %s %s is unsupported: the source returned no usable closed candle",
					instID, bar)
			}
			for _, candle := range candles {
				applied, err := c.write(ctx, candle, &stats)
				if err != nil {
					return stats, err
				}
				if applied {
					stats.Written++
				}
			}
		}
	}
	return stats, nil
}

// PollOnce reads the newest rows of every combination and writes them. A
// provisional candle is accepted here and later replaced by the closed
// revision.
func (c *Collector) PollOnce(ctx context.Context) (Stats, error) {
	stats := Stats{}
	for _, instID := range c.options.InstIDs {
		for _, bar := range c.options.Bars {
			stats.Combinations++
			query, err := okx.NewQuery(instID, bar, 0, pollLimit)
			if err != nil {
				return stats, err
			}
			rows, err := c.options.Client.HistoryCandles(ctx, query)
			if err != nil {
				return stats, fmt.Errorf("poll %s %s: %w", instID, bar, err)
			}
			for _, row := range rows {
				candle, err := okx.Normalize(instID, bar, row)
				if err != nil {
					stats.Rejected++
					c.warn(err.Error())
					continue
				}
				applied, err := c.write(ctx, candle, &stats)
				if err != nil {
					return stats, err
				}
				if applied {
					stats.Written++
				}
			}
		}
	}
	return stats, nil
}

// Run fills the initial window once and then polls every combination at its
// own bar period. It returns when the context ends.
func (c *Collector) Run(ctx context.Context) error {
	stats, err := c.SyncOnce(ctx)
	if err != nil {
		return err
	}
	c.log("sync complete " + stats.String())

	next := map[string]time.Time{}
	for _, bar := range c.options.Bars {
		next[bar] = time.Now()
	}
	for {
		bar, at, ok := earliest(next)
		if !ok {
			return nil
		}
		wait := at.Sub(time.Now())
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil
			case <-timer.C:
			}
		}
		if ctx.Err() != nil {
			return nil
		}
		pollStats, err := c.PollOnce(ctx)
		if err != nil {
			return err
		}
		c.log("poll bar=" + bar + " " + pollStats.String())
		next[bar] = time.Now().Add(barPeriod(bar))
	}
}

// fetchWindow pages the source until the initial window is complete. It does
// not touch the database, so the paging rules can be tested on their own.
func fetchWindow(ctx context.Context, client *okx.Client, instID, bar string, warn func(string)) ([]okx.Candle, Stats, error) {
	stats := Stats{}
	candles := make([]okx.Candle, 0, InitialWindow)
	after := int64(0)
	for page := 0; page < maxPages; page++ {
		query, err := okx.NewQuery(instID, bar, after, okx.PageLimit)
		if err != nil {
			return nil, stats, err
		}
		rows, err := client.HistoryCandles(ctx, query)
		if err != nil {
			return nil, stats, fmt.Errorf("collect %s %s: %w", instID, bar, err)
		}
		if len(rows) == 0 {
			break
		}
		oldest := int64(0)
		for _, row := range rows {
			if timestamp, ok := oldestTimestamp(row); ok {
				if oldest == 0 || timestamp < oldest {
					oldest = timestamp
				}
			}
			candle, err := okx.Normalize(instID, bar, row)
			if err != nil {
				stats.Rejected++
				warn(err.Error())
				continue
			}
			if candle.State != "closed" {
				// The initial fill stores closed candles only.
				continue
			}
			candles = append(candles, candle)
		}
		stats.Collected = len(candles)
		if len(candles) >= InitialWindow {
			break
		}
		if oldest == 0 {
			break
		}
		after = oldest
	}
	if len(candles) > InitialWindow {
		candles = candles[:InitialWindow]
	}
	stats.Collected = len(candles)
	return candles, stats, nil
}

// write applies one candle through the idempotent store upsert. The revision
// is computed before the write: a new row starts at 1, an identical row is a
// no-op, and a changed row is one revision above the stored one.
func (c *Collector) write(ctx context.Context, candle okx.Candle, stats *Stats) (bool, error) {
	existing, present, err := store.ReadCandle(ctx, c.options.Conn, okx.Exchange, candle.InstID, candle.Bar, candle.OpenTime)
	if err != nil {
		return false, err
	}
	revision := int64(1)
	if present {
		if sameCandle(existing.Candle, candle) {
			stats.NoOp++
			return false, nil
		}
		if existing.State == "closed" && candle.State == "provisional" {
			stats.Skipped++
			c.warn(fmt.Sprintf("closed candle must not regress to provisional: inst_id=%s bar=%s open_time=%s",
				candle.InstID, candle.Bar, candle.OpenTime))
			return false, nil
		}
		revision = existing.Revision + 1
	}
	applied, err := store.UpsertCandle(ctx, c.options.Conn, store.Candle{
		Exchange:    okx.Exchange,
		InstID:      candle.InstID,
		Bar:         candle.Bar,
		OpenTime:    candle.OpenTime,
		State:       candle.State,
		Revision:    revision,
		Open:        candle.Open,
		High:        candle.High,
		Low:         candle.Low,
		Close:       candle.Close,
		Volume:      candle.Volume,
		QuoteVolume: candle.QuoteVolume,
	})
	if err != nil {
		return false, err
	}
	if !applied {
		stats.NoOp++
		return false, nil
	}
	return true, nil
}

// sameCandle reports whether the stored row already carries exactly this
// content.
func sameCandle(stored store.Candle, candle okx.Candle) bool {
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

// oldestTimestamp reads the timestamp of a raw row without validating it.
func oldestTimestamp(row []string) (int64, bool) {
	if len(row) == 0 {
		return 0, false
	}
	timestamp, err := strconv.ParseInt(row[0], 10, 64)
	if err != nil {
		return 0, false
	}
	return timestamp, true
}

// earliest finds the bar whose poll is due first. Ties keep a stable order so
// the poll sequence does not depend on the map iteration order.
func earliest(next map[string]time.Time) (string, time.Time, bool) {
	bars := make([]string, 0, len(next))
	for bar := range next {
		bars = append(bars, bar)
	}
	sort.Strings(bars)
	chosen := ""
	var at time.Time
	for _, bar := range bars {
		candidate, ok := next[bar]
		if !ok {
			continue
		}
		if chosen == "" || candidate.Before(at) {
			chosen = bar
			at = candidate
		}
	}
	if chosen == "" {
		return "", time.Time{}, false
	}
	return chosen, at, true
}

// barPeriod returns the poll period of one bar.
func barPeriod(bar string) time.Duration {
	durationMS, err := okx.BarDuration(bar)
	if err != nil {
		return time.Minute
	}
	return time.Duration(durationMS) * time.Millisecond
}

func (c *Collector) warn(message string) {
	for _, line := range strings.Split(message, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		fmt.Fprintln(c.options.Warn, "warn: "+strings.TrimSpace(line))
	}
}

func (c *Collector) log(message string) {
	fmt.Fprintln(c.options.Info, message)
}
