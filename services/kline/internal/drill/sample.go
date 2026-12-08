package drill

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// sampleBaseTime is the first open_time of the drill sample. It is a fixed
// instant so the sample is the same on every run.
const sampleBaseTime = "2026-01-01T00:00:00Z"

var (
	// sampleInstruments and sampleBars keep the sample inside the frozen K1
	// whitelists.
	sampleInstruments = []string{"BTC-USDT", "ETH-USDT"}
	sampleBars        = []string{"5m", "1h"}
	// sampleTasks covers every collect_task state with one task each, so the
	// reconciliation compares all five state counts.
	sampleTasks = []struct {
		InstID     string
		Bar        string
		RangeStart string
		RangeEnd   string
		State      string
		LastError  string
	}{
		{"BTC-USDT", "5m", "2026-01-01T00:00:00Z", "2026-01-01T02:00:00Z", "succeeded", ""},
		{"BTC-USDT", "1h", "2026-01-01T00:00:00Z", "2026-01-01T06:00:00Z", "running", ""},
		{"ETH-USDT", "5m", "2026-01-01T00:00:00Z", "2026-01-01T02:00:00Z", "pending", ""},
		{"ETH-USDT", "1h", "2026-01-01T00:00:00Z", "2026-01-01T06:00:00Z", "failed", "synthetic drill failure marker"},
		{"BTC-USDT", "5m", "2026-01-02T00:00:00Z", "2026-01-02T02:00:00Z", "cancelled", ""},
	}
)

// SampleSummary reports what the sample seed wrote.
type SampleSummary struct {
	CandleRows int64 `json:"candle_rows"`
	TaskRows   int64 `json:"task_rows"`
	CursorRows int64 `json:"cursor_rows"`
}

// barDuration returns the duration of one bar.
func barDuration(bar string) (time.Duration, error) {
	switch bar {
	case "5m":
		return 5 * time.Minute, nil
	case "1h":
		return time.Hour, nil
	case "4h":
		return 4 * time.Hour, nil
	case "1d":
		return 24 * time.Hour, nil
	}
	return 0, fmt.Errorf("bar %q is not part of the frozen K1 whitelist", bar)
}

// SeedSample writes the small sample the drill restores. Every value is
// synthetic: no exchange payload, no credential and no real account is
// involved. The seed is idempotent, so a repeated run writes the same rows
// and adds nothing.
func SeedSample(ctx context.Context, conn *pgwire.Conn, candlesPerGroup int) (SampleSummary, error) {
	if candlesPerGroup < 1 {
		return SampleSummary{}, errors.New("the sample needs at least one candle per group")
	}
	base, err := time.Parse(time.RFC3339, sampleBaseTime)
	if err != nil {
		return SampleSummary{}, fmt.Errorf("the sample base time is invalid: %w", err)
	}
	summary := SampleSummary{}
	lastOpenTime := map[string]string{}
	for _, instID := range sampleInstruments {
		for _, bar := range sampleBars {
			step, err := barDuration(bar)
			if err != nil {
				return SampleSummary{}, err
			}
			for index := 0; index < candlesPerGroup; index++ {
				openTime := base.Add(time.Duration(index) * step).UTC().Format(time.RFC3339)
				state := "closed"
				if index == candlesPerGroup-1 {
					state = "provisional"
				}
				var quoteVolume *string
				if index%2 == 0 {
					value := fmt.Sprintf("%d.5000", 2000+index)
					quoteVolume = &value
				}
				candle := store.Candle{
					Exchange:    "okx",
					InstID:      instID,
					Bar:         bar,
					OpenTime:    openTime,
					State:       state,
					Open:        fmt.Sprintf("%d.0000", 1000+index),
					High:        fmt.Sprintf("%d.7500", 1000+index),
					Low:         fmt.Sprintf("%d.2500", 1000+index),
					Close:       fmt.Sprintf("%d.5000", 1000+index),
					Volume:      fmt.Sprintf("%d.1250", 10+index),
					QuoteVolume: quoteVolume,
				}
				if _, err := store.WriteCandle(ctx, conn, candle); err != nil {
					return SampleSummary{}, fmt.Errorf("the sample candle write failed: %w", err)
				}
				summary.CandleRows++
				lastOpenTime[instID+"/"+bar] = openTime
			}
		}
	}
	taskIDs := map[string]int64{}
	for index, sample := range sampleTasks {
		task := store.Task{
			Exchange:    "okx",
			Category:    "spot",
			InstID:      sample.InstID,
			Bar:         sample.Bar,
			RangeStart:  sample.RangeStart,
			RangeEnd:    sample.RangeEnd,
			TaskType:    "backfill",
			MaxAttempts: 3,
			Priority:    index,
		}
		row, _, err := store.SubmitTask(ctx, conn, task)
		if err != nil {
			return SampleSummary{}, fmt.Errorf("the sample task write failed: %w", err)
		}
		statement := "UPDATE collect_task SET state = '" + sample.State + "'"
		if sample.LastError != "" {
			statement += ", last_error = '" + sample.LastError + "'"
		}
		statement += " WHERE id = " + strconv.FormatInt(row.ID, 10)
		if _, err := conn.Exec(ctx, statement); err != nil {
			return SampleSummary{}, fmt.Errorf("the sample task state write failed: %w", err)
		}
		summary.TaskRows++
		if _, present := taskIDs[sample.InstID+"/"+sample.Bar]; !present {
			taskIDs[sample.InstID+"/"+sample.Bar] = row.ID
		}
	}
	for key, taskID := range taskIDs {
		openTime, present := lastOpenTime[key]
		if !present {
			continue
		}
		parts := splitKey(key)
		if _, err := store.AdvanceCursor(ctx, conn, parts[0], parts[1], taskID, openTime); err != nil {
			return SampleSummary{}, fmt.Errorf("the sample cursor write failed: %w", err)
		}
		summary.CursorRows++
	}
	return summary, nil
}

// splitKey splits an "instID/bar" key.
func splitKey(key string) [2]string {
	for index := 0; index < len(key); index++ {
		if key[index] == '/' {
			return [2]string{key[:index], key[index+1:]}
		}
	}
	return [2]string{key, ""}
}
