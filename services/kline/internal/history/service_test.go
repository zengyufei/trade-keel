package history

import (
	"context"
	"strconv"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// fakeStore is the in memory read boundary of the query service.
type fakeStore struct {
	candles      []store.CandleRow
	lastClosed   string
	lastClosedOK bool
	task         store.TaskSummary
	taskOK       bool
	filter       store.CandleFilter
}

// QueryCandles records the filter and answers the prepared rows.
func (f *fakeStore) QueryCandles(ctx context.Context, filter store.CandleFilter) ([]store.CandleRow, error) {
	f.filter = filter
	return f.candles, nil
}

// LatestClosedOpenTime answers the prepared newest closed candle.
func (f *fakeStore) LatestClosedOpenTime(ctx context.Context, exchange, instID, bar string) (string, bool, error) {
	return f.lastClosed, f.lastClosedOK, nil
}

// LatestTask answers the prepared newest task.
func (f *fakeStore) LatestTask(ctx context.Context, exchange, instID, bar string) (store.TaskSummary, bool, error) {
	return f.task, f.taskOK, nil
}

// closedRow builds a stored closed candle.
func closedRow(openTime string) store.CandleRow {
	return store.CandleRow{
		Candle: store.Candle{
			Exchange: "okx",
			InstID:   "BTC-USDT-SWAP",
			Bar:      "1h",
			OpenTime: openTime,
			State:    contract.StateClosed,
			Revision: 1,
			Open:     "100.0",
			High:     "101.0",
			Low:      "99.0",
			Close:    "100.5",
			Volume:   "12.5",
		},
		UpdatedAt: openTime,
	}
}

// service builds the query service over a fake store and a fixed clock.
func service(read Store, now time.Time) *Service {
	return NewService(read, func() time.Time { return now })
}

// request builds a valid request of the tests.
func request(t *testing.T, limit int) Request {
	t.Helper()
	values := validValues()
	if limit > 0 {
		values.Set("limit", strconv.Itoa(limit))
	}
	parsed, apiErr := ParseRequest(values, testNow)
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	return parsed
}

func TestQueryReturnsTheStoredCandlesOfTheWindow(t *testing.T) {
	read := &fakeStore{
		candles: []store.CandleRow{
			closedRow("2026-12-04T06:00:00Z"),
			closedRow("2026-12-04T07:00:00Z"),
			closedRow("2026-12-04T08:00:00Z"),
		},
		lastClosed:   "2026-12-04T08:00:00Z",
		lastClosedOK: true,
	}
	response, err := service(read, testNow).Execute(context.Background(), "req-1", request(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Candles) != 3 {
		t.Fatalf("the query returned %d candles", len(response.Candles))
	}
	if response.Candles[0].OpenTime != "2026-12-04T06:00:00Z" || response.Candles[2].OpenTime != "2026-12-04T08:00:00Z" {
		t.Fatalf("the candles are %+v", response.Candles)
	}
	if response.Candles[0].CloseTime != "2026-12-04T07:00:00Z" {
		t.Fatalf("the close_time is %q", response.Candles[0].CloseTime)
	}
	if response.Coverage.CoveredRatio != 1 {
		t.Fatalf("the covered ratio is %v", response.Coverage.CoveredRatio)
	}
	if len(response.Coverage.Gaps) != 0 {
		t.Fatalf("the query reported gaps: %+v", response.Coverage.Gaps)
	}
	if read.filter.OnlyClosed != true || read.filter.Start != "2026-12-04T06:00:00Z" || read.filter.End != "2026-12-04T09:00:00Z" {
		t.Fatalf("the store received %+v", read.filter)
	}
}

func TestQueryReportsTheMissingInterval(t *testing.T) {
	read := &fakeStore{
		candles: []store.CandleRow{
			closedRow("2026-12-04T06:00:00Z"),
			closedRow("2026-12-04T08:00:00Z"),
		},
		lastClosed:   "2026-12-04T08:00:00Z",
		lastClosedOK: true,
	}
	response, err := service(read, testNow).Execute(context.Background(), "req-1", request(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Coverage.Gaps) != 1 {
		t.Fatalf("the query reported %d gaps", len(response.Coverage.Gaps))
	}
	gap := response.Coverage.Gaps[0]
	if gap.From != "2026-12-04T07:00:00Z" || gap.To != "2026-12-04T08:00:00Z" {
		t.Fatalf("the gap is %+v", gap)
	}
	if response.Coverage.CoveredRatio <= 0 || response.Coverage.CoveredRatio >= 1 {
		t.Fatalf("the covered ratio is %v", response.Coverage.CoveredRatio)
	}
}

func TestQueryReportsAnEmptyRange(t *testing.T) {
	read := &fakeStore{lastClosed: "2026-12-04T08:00:00Z", lastClosedOK: true}
	response, err := service(read, testNow).Execute(context.Background(), "req-1", request(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Candles) != 0 {
		t.Fatalf("the query returned %d candles", len(response.Candles))
	}
	if response.Coverage.CoveredRatio != 0 {
		t.Fatalf("the covered ratio is %v", response.Coverage.CoveredRatio)
	}
	if len(response.Coverage.Gaps) != 1 {
		t.Fatalf("the query reported %d gaps", len(response.Coverage.Gaps))
	}
	gap := response.Coverage.Gaps[0]
	if gap.From != "2026-12-04T06:00:00Z" || gap.To != "2026-12-04T09:00:00Z" {
		t.Fatalf("the gap is %+v", gap)
	}
}

// TestQueryPinsTheCoverageOfAnUnalignedWindow documents the coverage rule
// of a window that does not start on a bar boundary: the answered candles
// are the ones whose open_time falls into the window, so the part of the
// window before the first opening is reported as missing.
func TestQueryPinsTheCoverageOfAnUnalignedWindow(t *testing.T) {
	read := &fakeStore{
		candles: []store.CandleRow{
			closedRow("2026-12-04T07:00:00Z"),
			closedRow("2026-12-04T08:00:00Z"),
			closedRow("2026-12-04T09:00:00Z"),
		},
		lastClosed:   "2026-12-04T09:00:00Z",
		lastClosedOK: true,
	}
	values := validValues()
	values.Set("start", "2026-12-04T06:30:00Z")
	values.Set("end", "2026-12-04T09:30:00Z")
	now := time.Date(2026, 12, 4, 10, 5, 0, 0, time.UTC)
	request, apiErr := ParseRequest(values, now)
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	response, err := service(read, now).Execute(context.Background(), "req-1", request)
	if err != nil {
		t.Fatal(err)
	}
	if len(response.Candles) != 3 {
		t.Fatalf("the query returned %d candles", len(response.Candles))
	}
	if len(response.Coverage.Gaps) != 1 {
		t.Fatalf("the query reported %d gaps", len(response.Coverage.Gaps))
	}
	gap := response.Coverage.Gaps[0]
	if gap.From != "2026-12-04T06:30:00Z" || gap.To != "2026-12-04T07:00:00Z" {
		t.Fatalf("the gap is %+v", gap)
	}
	if response.Coverage.CoveredRatio < 0.8 || response.Coverage.CoveredRatio > 0.84 {
		t.Fatalf("the covered ratio is %v", response.Coverage.CoveredRatio)
	}
}

func TestQueryRefusesARangeThatExceedsTheLimit(t *testing.T) {
	read := &fakeStore{}
	_, err := service(read, testNow).Execute(context.Background(), "req-1", request(t, 2))
	apiErr, ok := err.(*contract.APIError)
	if !ok {
		t.Fatalf("the request was accepted: %v", err)
	}
	if apiErr.Code != contract.CodeRangeTooLarge {
		t.Fatalf("the code is %q", apiErr.Code)
	}
	if apiErr.Status != contract.StatusBadRequest {
		t.Fatalf("the status is %d", apiErr.Status)
	}
}

func TestQueryReportsTheDataAgeAndTheHealth(t *testing.T) {
	cases := []struct {
		name   string
		now    time.Time
		health string
		age    int64
	}{
		{name: "fresh below delayed threshold", now: time.Date(2026, 12, 4, 9, 0, 9, 999000000, time.UTC), health: contract.HealthHealthy, age: 9999},
		{name: "delayed at threshold", now: time.Date(2026, 12, 4, 9, 0, 10, 0, time.UTC), health: contract.HealthDelayed, age: 10000},
		{name: "delayed below stale threshold", now: time.Date(2026, 12, 4, 9, 0, 29, 999000000, time.UTC), health: contract.HealthDelayed, age: 29999},
		{name: "stale at threshold", now: time.Date(2026, 12, 4, 9, 0, 30, 0, time.UTC), health: contract.HealthStale, age: 30000},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			read := &fakeStore{
				candles: []store.CandleRow{
					closedRow("2026-12-04T06:00:00Z"),
					closedRow("2026-12-04T07:00:00Z"),
					closedRow("2026-12-04T08:00:00Z"),
				},
				lastClosed:   "2026-12-04T08:00:00Z",
				lastClosedOK: true,
			}
			response, err := service(read, testCase.now).Execute(context.Background(), "req-1", request(t, 0))
			if err != nil {
				t.Fatal(err)
			}
			if response.Freshness.Health != testCase.health {
				t.Fatalf("the health is %q, want %q", response.Freshness.Health, testCase.health)
			}
			if response.Freshness.DataAgeMS == nil || *response.Freshness.DataAgeMS != testCase.age {
				t.Fatalf("the data age is %v", response.Freshness.DataAgeMS)
			}
			if response.Freshness.LastClosedOpenTime == nil || *response.Freshness.LastClosedOpenTime != "2026-12-04T08:00:00Z" {
				t.Fatalf("the last closed open_time is %v", response.Freshness.LastClosedOpenTime)
			}
		})
	}
}

func TestQueryIgnoresUnclosedCoverageTailWhenCheckingHealth(t *testing.T) {
	read := &fakeStore{lastClosed: "2026-12-04T08:00:00Z", lastClosedOK: true}
	query := request(t, 0)
	freshness, err := service(read, time.Date(2026, 12, 4, 9, 0, 5, 0, time.UTC)).freshness(
		context.Background(), query, time.Hour,
		[]contract.Gap{{From: "2026-12-04T09:00:00Z", To: "2026-12-04T09:30:00Z"}},
	)
	if err != nil {
		t.Fatal(err)
	}
	if freshness.Health != contract.HealthHealthy {
		t.Fatalf("health=%q, want healthy for an unclosed tail gap", freshness.Health)
	}
}

func TestQueryReportsAnUnavailableChannelWhenNoClosedCandleExists(t *testing.T) {
	read := &fakeStore{}
	response, err := service(read, testNow).Execute(context.Background(), "req-1", request(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	if response.Freshness.Health != contract.HealthUnavailable {
		t.Fatalf("the health is %q", response.Freshness.Health)
	}
	if response.Freshness.DataAgeMS != nil || response.Freshness.LastClosedOpenTime != nil {
		t.Fatalf("the freshness carries %+v", response.Freshness)
	}
}

func TestQueryDowngradesAFreshChannelWithAGap(t *testing.T) {
	read := &fakeStore{
		candles:      []store.CandleRow{closedRow("2026-12-04T06:00:00Z")},
		lastClosed:   "2026-12-04T08:00:00Z",
		lastClosedOK: true,
	}
	response, err := service(read, time.Date(2026, 12, 4, 9, 0, 1, 0, time.UTC)).Execute(context.Background(), "req-1", request(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	if response.Freshness.Health != contract.HealthDelayed {
		t.Fatalf("the health is %q", response.Freshness.Health)
	}
}

func TestQueryReportsTheBackfillState(t *testing.T) {
	cases := []struct {
		state string
		want  string
		task  bool
	}{
		{state: "pending", want: contract.BackfillScheduled, task: true},
		{state: "running", want: contract.BackfillRunning, task: true},
		{state: "failed", want: contract.BackfillFailed, task: true},
		{state: "succeeded", want: contract.BackfillIdle, task: false},
		{state: "cancelled", want: contract.BackfillIdle, task: false},
	}
	for _, testCase := range cases {
		t.Run(testCase.state, func(t *testing.T) {
			read := &fakeStore{
				task:   store.TaskSummary{ID: 42, State: testCase.state},
				taskOK: true,
			}
			response, err := service(read, testNow).Execute(context.Background(), "req-1", request(t, 0))
			if err != nil {
				t.Fatal(err)
			}
			if response.Backfill.State != testCase.want {
				t.Fatalf("the backfill state is %q, want %q", response.Backfill.State, testCase.want)
			}
			if testCase.task {
				if response.Backfill.TaskID == nil || *response.Backfill.TaskID != "42" {
					t.Fatalf("the task id is %v", response.Backfill.TaskID)
				}
			} else if response.Backfill.TaskID != nil {
				t.Fatalf("an idle channel carries the task id %v", *response.Backfill.TaskID)
			}
		})
	}
}

func TestQueryReportsAnIdleChannelWithoutAnyTask(t *testing.T) {
	read := &fakeStore{}
	response, err := service(read, testNow).Execute(context.Background(), "req-1", request(t, 0))
	if err != nil {
		t.Fatal(err)
	}
	if response.Backfill.State != contract.BackfillIdle || response.Backfill.TaskID != nil {
		t.Fatalf("the backfill section is %+v", response.Backfill)
	}
}

func TestCountBarsCountsTheOpeningsInsideTheWindow(t *testing.T) {
	start := time.Date(2026, 12, 4, 6, 0, 0, 0, time.UTC)
	hour := time.Hour
	if got := countBars(start, start.Add(3*time.Hour), hour); got != 3 {
		t.Fatalf("the window holds %d bars", got)
	}
	if got := countBars(start, start.Add(90*time.Minute), hour); got != 2 {
		t.Fatalf("the window holds %d bars", got)
	}
	if got := countBars(start, start, hour); got != 0 {
		t.Fatalf("an empty window holds %d bars", got)
	}
}
