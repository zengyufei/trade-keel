package realtime

import (
	"context"
	"strconv"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// consume applies one candle frame. An unfinished update is stored but never
// becomes a final event; the first close confirmation of a candle_key emits
// one event, and an exchange revision of the same close emits none.
func (s *Session) consume(ctx context.Context, message okx.WSMessage) error {
	if message.InstID == "" || message.Bar == "" {
		s.reject(&okx.Error{Category: okx.CategoryDataInvalid, Detail: "the channel is unknown"})
		return nil
	}
	if !s.channelConfigured(message.InstID, message.Bar) {
		s.reject(&okx.Error{Category: okx.CategoryDataInvalid, Detail: "the channel is not configured"})
		return nil
	}
	for _, row := range message.Rows {
		candle, err := okx.Normalize(message.InstID, message.Bar, row)
		if err != nil {
			s.reject(err)
			continue
		}
		if candle.State == "provisional" && s.tracker.isClosed(candle.InstID, candle.Bar, candle.OpenTime) {
			s.reject(&okx.Error{Category: okx.CategoryDataInvalid, Detail: "a closed candle regressed to provisional"})
			continue
		}
		result, err := writeStore(ctx, s, candle)
		if err != nil {
			return err
		}
		if result.Outcome == store.OutcomeRegression {
			s.reject(&okx.Error{Category: okx.CategoryDataInvalid, Detail: "a closed candle regressed to provisional"})
			continue
		}
		if candle.State != "closed" {
			continue
		}
		// A row that already carried the closed state is a duplicate or an
		// exchange revision, not a new final close. This also keeps a
		// restarted session from repeating an event the previous session
		// already emitted for the same candle_key.
		if result.PreviousState == "closed" {
			continue
		}
		if !s.tracker.confirmClose(candle) {
			continue
		}
		closeTime, err := okx.CloseTime(candle.OpenTime, candle.Bar)
		if err != nil {
			return err
		}
		s.statsMu.Lock()
		s.stats.Events++
		s.statsMu.Unlock()
		s.log.Log("candle.closed", map[string]string{
			"inst_id":    candle.InstID,
			"bar":        candle.Bar,
			"open_time":  candle.OpenTime,
			"close_time": closeTime,
			"revision":   itoa64(result.Revision),
		})
	}
	return nil
}

func (s *Session) channelConfigured(instID, bar string) bool {
	if len(s.options.InstIDs) == 0 && len(s.options.Bars) == 0 {
		return true
	}
	instMatch := false
	for _, configured := range s.options.InstIDs {
		if configured == instID {
			instMatch = true
			break
		}
	}
	if !instMatch {
		return false
	}
	for _, configured := range s.options.Bars {
		if configured == bar {
			return true
		}
	}
	return false
}

// itoa64 renders a revision for a stable log field.
func itoa64(value int64) string {
	return strconv.FormatInt(value, 10)
}
