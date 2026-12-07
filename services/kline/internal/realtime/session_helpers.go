package realtime

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// itoa renders a counter for a stable log field.
func itoa(value int) string { return strconv.Itoa(value) }

// writeStore applies one candle through the shared idempotent store write.
func writeStore(ctx context.Context, s *Session, candle okx.Candle) (store.WriteResult, error) {
	return s.store.WriteCandle(ctx, okxCandle(candle))
}

// storeLatestClosed reads the last confirmed closed candle from the store.
func storeLatestClosed(ctx context.Context, s *Session, instID, bar string) (time.Time, bool, error) {
	value, present, err := s.store.LatestClosedOpenTime(ctx, okx.Exchange, instID, bar)
	if err != nil || !present {
		return time.Time{}, present, err
	}
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return time.Time{}, false, fmt.Errorf("realtime: the stored open_time is not RFC3339")
	}
	return parsed, true, nil
}

// WebSocketHeartbeat returns the read deadline the feed uses to notice a
// missing frame. The deadline is the warning window, so silence is noticed
// at the warning boundary even when the peer sends nothing at all.
func (s *Session) WebSocketHeartbeat() time.Duration {
	return s.options.Heartbeat
}

// setConnected updates the observable connection state.
func (s *Session) setConnected(connected bool) {
	s.statsMu.Lock()
	s.stats.Connected = connected
	s.statsMu.Unlock()
}

// setResumed marks whether the push has been resumed after a complete
// backfill.
func (s *Session) setResumed(resumed bool) {
	s.statsMu.Lock()
	s.stats.Resumed = resumed
	s.statsMu.Unlock()
}

// incrementReconnects records a reconnect attempt.
func (s *Session) incrementReconnects() {
	s.statsMu.Lock()
	s.stats.Reconnects++
	s.statsMu.Unlock()
}

// addWarnings increments the warning counter.
func (s *Session) addWarnings(count int) {
	s.statsMu.Lock()
	s.stats.Warnings += count
	s.statsMu.Unlock()
}

// errorCategory reads the stable category of an error.
func errorCategory(err error) string {
	if err == nil {
		return ""
	}
	var okxErr *okx.Error
	if errors.As(err, &okxErr) {
		return okxErr.Category
	}
	var reject *okx.RejectError
	if errors.As(err, &reject) {
		return okx.CategoryDataInvalid
	}
	if errors.Is(err, ErrGapUnresolved) {
		return okx.CategoryDataInvalid
	}
	if errors.Is(err, context.Canceled) {
		return okx.CategoryInterrupted
	}
	return okx.CategoryNetwork
}

// initialFill runs the K1 collector once so the realtime session starts
// from the same closed history the REST mode uses.
func (s *Session) initialFill(ctx context.Context) error {
	for _, instID := range s.options.InstIDs {
		for _, bar := range s.options.Bars {
			if err := s.fillChannel(ctx, instID, bar, time.Time{}); err != nil {
				return err
			}
		}
	}
	return nil
}

// fillChannel fetches the closed candles after from, writes each one through
// the idempotent upsert and verifies that no gap remains. A gap stops the
// caller from resuming the push; the session retries on the next reconnect.
func (s *Session) fillChannel(ctx context.Context, instID, bar string, from time.Time) error {
	candles, err := fetchClosedRange(ctx, s.options.REST, instID, bar, from)
	if err != nil {
		return err
	}
	s.statsMu.Lock()
	s.stats.Backfills++
	s.statsMu.Unlock()
	prefix := contiguousPrefix(candles, bar, from)
	written := 0
	for _, candle := range prefix {
		result, err := writeStore(ctx, s, candle)
		if err != nil {
			return err
		}
		if result.Outcome == store.OutcomeWritten {
			written++
		}
	}
	gaps := countGaps(candles, bar, from, s.clock.Now())
	s.statsMu.Lock()
	s.stats.UnresolvedGaps = gaps
	s.statsMu.Unlock()
	s.log.Log("backfill.complete", map[string]string{
		"inst_id": instID,
		"bar":     bar,
		"written": fmt.Sprint(written),
		"gaps":    fmt.Sprint(gaps),
	})
	return nil
}
