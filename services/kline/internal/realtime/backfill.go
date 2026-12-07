package realtime

import (
	"context"
	"sort"
	"strconv"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
)

// maxBackfillPages bounds the page requests of one backfill window.
const maxBackfillPages = 8

// fetchClosedRange fetches the closed candles of one instrument and bar that
// are newer than from. It pages backwards with the after cursor, the same
// way the K1 collector pages, and it keeps the closed rows only: an
// unfinished candle never fills a hole in the closed history.
func fetchClosedRange(ctx context.Context, client *okx.Client, instID, bar string, from time.Time) ([]okx.Candle, error) {
	param, err := okx.BarParam(bar)
	if err != nil {
		return nil, err
	}
	collected := make(map[string]okx.Candle)
	var after int64
	for page := 0; page < maxBackfillPages; page++ {
		query := okx.Query{InstID: instID, BarParam: param, After: after, Limit: okx.PageLimit}
		rows, err := client.HistoryCandles(ctx, query)
		if err != nil {
			return nil, err
		}
		if len(rows) == 0 {
			break
		}
		oldest := int64(0)
		for _, row := range rows {
			timestamp, ok := rowTimestamp(row)
			if ok && (oldest == 0 || timestamp < oldest) {
				oldest = timestamp
			}
			candle, err := okx.Normalize(instID, bar, row)
			if err != nil {
				continue
			}
			if candle.State != "closed" {
				continue
			}
			collected[candle.OpenTime] = candle
		}
		if oldest == 0 {
			break
		}
		if !from.IsZero() && oldest <= from.UnixMilli() {
			break
		}
		after = oldest
	}
	candles := make([]okx.Candle, 0, len(collected))
	for _, candle := range collected {
		candles = append(candles, candle)
	}
	sort.Slice(candles, func(first, second int) bool {
		return candles[first].OpenTime < candles[second].OpenTime
	})
	return candles, nil
}

// countGaps reports how many bars are missing between the last confirmed
// candle and now. The fetched candles must form a contiguous run on the bar
// grid: the first one starts right after the last confirmed candle and every
// next one is one bar later. A hole means the interval is not complete, so
// the push must not resume.
func countGaps(candles []okx.Candle, bar string, from time.Time, now time.Time) int {
	durationMS, err := okx.BarDuration(bar)
	if err != nil {
		return 0
	}
	duration := time.Duration(durationMS) * time.Millisecond
	window := make([]okx.Candle, 0, len(candles))
	for _, candle := range candles {
		opened, err := time.Parse(time.RFC3339, candle.OpenTime)
		if err != nil {
			continue
		}
		if !from.IsZero() && !opened.After(from) {
			continue
		}
		window = append(window, candle)
	}
	if len(window) == 0 {
		if from.IsZero() {
			return 0
		}
		if now.Before(from.Add(duration)) {
			return 0
		}
		return 1
	}
	expected := from
	if from.IsZero() {
		opened, err := time.Parse(time.RFC3339, window[0].OpenTime)
		if err != nil {
			return 0
		}
		expected = opened.Add(-duration)
	}
	gaps := 0
	for _, candle := range window {
		opened, err := time.Parse(time.RFC3339, candle.OpenTime)
		if err != nil {
			continue
		}
		expected = expected.Add(duration)
		if !opened.Equal(expected) {
			gaps++
			expected = opened
		}
	}
	return gaps
}

// contiguousPrefix returns only the closed candles that extend the confirmed
// frontier without a hole. Rows after the first hole must not be written: a
// later row would otherwise become the store's newest closed open_time and a
// subsequent retry could skip the unresolved gap permanently.
func contiguousPrefix(candles []okx.Candle, bar string, from time.Time) []okx.Candle {
	durationMS, err := okx.BarDuration(bar)
	if err != nil || len(candles) == 0 {
		return nil
	}
	duration := time.Duration(durationMS) * time.Millisecond
	prefix := make([]okx.Candle, 0, len(candles))
	expected := from
	started := false
	for _, candle := range candles {
		opened, err := time.Parse(time.RFC3339, candle.OpenTime)
		if err != nil {
			continue
		}
		if !from.IsZero() && !opened.After(from) {
			continue
		}
		if !started {
			if from.IsZero() {
				expected = opened.Add(-duration)
			}
			started = true
		}
		expected = expected.Add(duration)
		if !opened.Equal(expected) {
			break
		}
		prefix = append(prefix, candle)
	}
	return prefix
}

// rowTimestamp reads the timestamp of a raw row without validating it.
func rowTimestamp(row []string) (int64, bool) {
	if len(row) == 0 {
		return 0, false
	}
	timestamp, err := strconv.ParseInt(row[0], 10, 64)
	if err != nil {
		return 0, false
	}
	return timestamp, true
}
