package streamclient_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/history"
	"github.com/zengyufei/trade-keel/services/kline/internal/httpapi"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
	"github.com/zengyufei/trade-keel/services/kline/internal/stream"
	"github.com/zengyufei/trade-keel/services/kline/internal/streamclient"
)

// memoryStore is the read boundary of the REST query in the test. It
// holds the same rows the collector would have stored.
type memoryStore struct {
	mu   sync.Mutex
	rows []store.CandleRow
}

func (m *memoryStore) QueryCandles(_ context.Context, filter store.CandleFilter) ([]store.CandleRow, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rows := make([]store.CandleRow, 0, len(m.rows))
	for _, row := range m.rows {
		if row.InstID != filter.InstID || row.Bar != filter.Bar {
			continue
		}
		if row.OpenTime < filter.Start || row.OpenTime >= filter.End {
			continue
		}
		if filter.OnlyClosed && row.State != contract.StateClosed {
			continue
		}
		rows = append(rows, row)
	}
	return rows, nil
}

func (m *memoryStore) LatestClosedOpenTime(_ context.Context, _, instID, bar string) (string, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	latest := ""
	for _, row := range m.rows {
		if row.InstID != instID || row.Bar != bar || row.State != contract.StateClosed {
			continue
		}
		if row.OpenTime > latest {
			latest = row.OpenTime
		}
	}
	return latest, latest != "", nil
}

func (m *memoryStore) LatestTask(context.Context, string, string, string) (store.TaskSummary, bool, error) {
	return store.TaskSummary{}, false, nil
}

func (m *memoryStore) set(rows []store.CandleRow) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.rows = rows
}

func closedRow(openTime string, revision int64) store.CandleRow {
	return store.CandleRow{
		Candle: store.Candle{
			Exchange: contract.ExchangeOkx,
			InstID:   "BTC-USDT-SWAP",
			Bar:      "1h",
			OpenTime: openTime,
			State:    contract.StateClosed,
			Revision: revision,
			Open:     "100.0",
			High:     "101.0",
			Low:      "99.0",
			Close:    "100.5",
			Volume:   "12.5",
		},
		UpdatedAt: "2026-12-09T10:00:00Z",
	}
}

// harness is the running service of the test: the REST query and the
// subscription surface on one dynamic port.
type harness struct {
	server  *httptest.Server
	stream  *stream.Server
	store   *memoryStore
	channel streamclient.Channel
	key     stream.Key
	now     time.Time
}

func newHarness(t *testing.T, rows []store.CandleRow, retention int, now time.Time) *harness {
	t.Helper()
	read := &memoryStore{}
	read.set(rows)
	clock := func() time.Time { return now }
	service := history.NewService(read, clock)
	rest := httpapi.NewServer(service, clock, nil)
	subscription := stream.NewServer(stream.Options{Retention: retention, SendQueue: 64, Now: clock})
	mux := http.NewServeMux()
	mux.Handle(httpapi.KlinesPath, rest.KlinesHandler())
	mux.Handle(stream.Path, subscription)
	mux.Handle("/", rest.UnknownPathHandler())
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return &harness{
		server:  server,
		stream:  subscription,
		store:   read,
		channel: streamclient.Channel{InstID: "BTC-USDT-SWAP", Bar: "1h"},
		key:     stream.Key{InstID: "BTC-USDT-SWAP", Bar: "1h"},
		now:     now,
	}
}

func (h *harness) publish(t *testing.T, openTime string, revision int64) {
	t.Helper()
	kind := stream.TypeKlineClosed
	if _, err := h.stream.Broker().PublishKline(h.key, kind, contract.Candle{
		OpenTime:  openTime,
		State:     contract.StateClosed,
		Revision:  revision,
		Open:      "100.0",
		High:      "101.0",
		Low:       "99.0",
		Close:     "100.5",
		Volume:    "12.5",
		UpdatedAt: "2026-12-09T10:00:00Z",
	}); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) client(t *testing.T, config streamclient.Config) *streamclient.Client {
	t.Helper()
	config.URL = "ws" + strings.TrimPrefix(h.server.URL, "http") + stream.Path
	config.HTTPBaseURL = h.server.URL
	config.Now = func() time.Time { return h.now }
	return streamclient.New(config)
}

func assertContiguous(t *testing.T, candles []streamclient.Candle, first string, count int) {
	t.Helper()
	if len(candles) != count {
		t.Fatalf("candles=%d, want %d: %+v", len(candles), count, candles)
	}
	opened, err := time.Parse("2006-01-02T15:04:05Z", first)
	if err != nil {
		t.Fatal(err)
	}
	for index, candle := range candles {
		want := opened.Add(time.Duration(index) * time.Hour).Format("2006-01-02T15:04:05Z")
		if candle.OpenTime != want {
			t.Fatalf("candle %d open_time=%s, want %s", index, candle.OpenTime, want)
		}
		if candle.State != contract.StateClosed {
			t.Fatalf("candle %d state=%s, want closed", index, candle.State)
		}
	}
}

// TestRestoreAfterDisconnectHasNoDuplicateAndNoGap drives the documented
// order of section 9.3: the REST backfill first, the cursor subscription
// second and the merge by candle key and revision last.
func TestRestoreAfterDisconnectHasNoDuplicateAndNoGap(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 0, 5, 0, time.UTC)
	rows := []store.CandleRow{
		closedRow("2026-12-09T05:00:00Z", 1),
		closedRow("2026-12-09T06:00:00Z", 1),
		closedRow("2026-12-09T07:00:00Z", 1),
		closedRow("2026-12-09T08:00:00Z", 1),
		closedRow("2026-12-09T09:00:00Z", 1),
	}
	h := newHarness(t, rows, 32, now)
	ctx := context.Background()
	consumer := h.client(t, streamclient.Config{Timeout: 5 * time.Second, InitialBackfillBars: 4})
	if err := consumer.Connect(ctx); err != nil {
		t.Fatal(err)
	}
	// The consumer subscribes first and receives the four candles the
	// service publishes while it is connected.
	if err := consumer.Subscribe(ctx, h.channel, nil); err != nil {
		t.Fatal(err)
	}
	if frame, err := consumer.Next(ctx); err != nil || frame.Op != "subscribed" || frame.FromSeq != 1 {
		t.Fatalf("subscribe answer frame=%+v err=%v, want subscribed from_seq=1", frame, err)
	}
	for _, openTime := range []string{
		"2026-12-09T05:00:00Z",
		"2026-12-09T06:00:00Z",
		"2026-12-09T07:00:00Z",
		"2026-12-09T08:00:00Z",
	} {
		h.publish(t, openTime, 1)
		frame, err := consumer.Next(ctx)
		if err != nil || frame.Type != "kline.closed" {
			t.Fatalf("event frame=%+v err=%v", frame, err)
		}
	}
	state := consumer.State(h.channel)
	if state.LastSeq != 4 || state.LastClosedOpenTime != "2026-12-09T08:00:00Z" {
		t.Fatalf("state=%+v", state)
	}

	// The connection drops while the service keeps publishing: a new
	// candle, a duplicate of an already consumed candle and a revision of
	// an older candle.
	if err := consumer.Close(); err != nil {
		t.Fatal(err)
	}
	h.publish(t, "2026-12-09T09:00:00Z", 1)
	h.publish(t, "2026-12-09T08:00:00Z", 1)
	h.publish(t, "2026-12-09T07:00:00Z", 2)

	recovery, err := consumer.Restore(ctx, h.channel)
	if err != nil {
		t.Fatal(err)
	}
	if !recovery.CoverageComplete || !recovery.Resubscribed || recovery.Widened {
		t.Fatalf("recovery=%+v, want a confirmed coverage and a cursor subscription", recovery)
	}
	if recovery.Cursor == nil || *recovery.Cursor != 4 {
		t.Fatalf("recovery cursor=%v, want 4", recovery.Cursor)
	}
	for index := 0; index < 3; index++ {
		if _, err := consumer.Next(ctx); err != nil {
			t.Fatalf("replayed event %d: %v", index, err)
		}
	}
	candles := consumer.Store().Candles(h.channel)
	assertContiguous(t, candles, "2026-12-09T05:00:00Z", 5)
	if candles[2].Revision != 2 {
		t.Fatalf("the revision of 07:00 is %d, want 2", candles[2].Revision)
	}
	if consumer.State(h.channel).LastSeq != 7 {
		t.Fatalf("last seq=%d, want 7", consumer.State(h.channel).LastSeq)
	}
}

// TestRestoreWidensTheWindowWhenTheCursorExpired covers the fallback of
// section 9.3: a cursor_expired rejection widens the REST window and the
// consumer subscribes again without a cursor.
func TestRestoreWidensTheWindowWhenTheCursorExpired(t *testing.T) {
	now := time.Date(2026, 12, 9, 12, 0, 5, 0, time.UTC)
	rows := []store.CandleRow{
		closedRow("2026-12-09T06:00:00Z", 1),
		closedRow("2026-12-09T07:00:00Z", 1),
		closedRow("2026-12-09T08:00:00Z", 1),
		closedRow("2026-12-09T09:00:00Z", 1),
		closedRow("2026-12-09T10:00:00Z", 1),
		closedRow("2026-12-09T11:00:00Z", 1),
	}
	h := newHarness(t, rows, 2, now)
	ctx := context.Background()
	consumer := h.client(t, streamclient.Config{Timeout: 5 * time.Second, InitialBackfillBars: 2, MaxBackfillBars: 8})
	if err := consumer.Connect(ctx); err != nil {
		t.Fatal(err)
	}
	h.publish(t, "2026-12-09T06:00:00Z", 1)
	h.publish(t, "2026-12-09T07:00:00Z", 1)
	h.publish(t, "2026-12-09T08:00:00Z", 1)
	if err := consumer.Subscribe(ctx, h.channel, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := consumer.Next(ctx); err != nil {
		t.Fatal(err)
	}
	h.publish(t, "2026-12-09T09:00:00Z", 1)
	if _, err := consumer.Next(ctx); err != nil {
		t.Fatal(err)
	}
	if err := consumer.Close(); err != nil {
		t.Fatal(err)
	}
	// Three more events push the retained window past the cursor of the
	// consumer.
	h.publish(t, "2026-12-09T10:00:00Z", 1)
	h.publish(t, "2026-12-09T11:00:00Z", 1)
	h.publish(t, "2026-12-09T09:00:00Z", 1)

	recovery, err := consumer.Restore(ctx, h.channel)
	if err != nil {
		t.Fatal(err)
	}
	if !recovery.Widened || !recovery.Resubscribed || recovery.Cursor != nil {
		t.Fatalf("recovery=%+v, want a widened window and a subscription without a cursor", recovery)
	}
	candles := consumer.Store().Candles(h.channel)
	assertContiguous(t, candles, "2026-12-09T08:00:00Z", 4)
}

// TestRestoreRefusesToResumeWhileTheCoverageHasAGap keeps the consumer
// from declaring a channel recovered while the REST window still has a
// hole.
func TestRestoreRefusesToResumeWhileTheCoverageHasAGap(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 0, 5, 0, time.UTC)
	rows := []store.CandleRow{
		closedRow("2026-12-09T07:00:00Z", 1),
		closedRow("2026-12-09T09:00:00Z", 1),
	}
	h := newHarness(t, rows, 32, now)
	ctx := context.Background()
	consumer := h.client(t, streamclient.Config{Timeout: 5 * time.Second, InitialBackfillBars: 4})
	if err := consumer.Connect(ctx); err != nil {
		t.Fatal(err)
	}
	if err := consumer.Subscribe(ctx, h.channel, nil); err != nil {
		t.Fatal(err)
	}
	if frame, err := consumer.Next(ctx); err != nil || frame.Op != "subscribed" {
		t.Fatalf("subscribe frame=%+v err=%v", frame, err)
	}
	h.publish(t, "2026-12-09T07:00:00Z", 1)
	if frame, err := consumer.Next(ctx); err != nil || frame.Type != "kline.closed" {
		t.Fatalf("event frame=%+v err=%v", frame, err)
	}
	if consumer.State(h.channel).LastClosedOpenTime != "2026-12-09T07:00:00Z" {
		t.Fatalf("state=%+v", consumer.State(h.channel))
	}
	recovery, err := consumer.Restore(ctx, h.channel)
	if err != nil {
		t.Fatal(err)
	}
	if recovery.CoverageComplete || recovery.Resubscribed {
		t.Fatalf("recovery=%+v, want an unresolved gap and no subscription", recovery)
	}
	if len(recovery.Gaps) != 1 || recovery.Gaps[0].From != "2026-12-09T08:00:00Z" {
		t.Fatalf("gaps=%+v, want the missing 08:00 bar", recovery.Gaps)
	}
}

// TestRestoreSplitsARangeTooLargeWindow covers the second step of section
// 9.3: a window the service refuses is split until it is covered.
func TestRestoreSplitsARangeTooLargeWindow(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 0, 5, 0, time.UTC)
	rows := []store.CandleRow{
		closedRow("2026-12-09T06:00:00Z", 1),
		closedRow("2026-12-09T07:00:00Z", 1),
		closedRow("2026-12-09T08:00:00Z", 1),
		closedRow("2026-12-09T09:00:00Z", 1),
	}
	h := newHarness(t, rows, 32, now)
	ctx := context.Background()
	consumer := h.client(t, streamclient.Config{Timeout: 5 * time.Second, HistoryLimit: 2, InitialBackfillBars: 4})
	if err := consumer.Connect(ctx); err != nil {
		t.Fatal(err)
	}
	if err := consumer.Subscribe(ctx, h.channel, nil); err != nil {
		t.Fatal(err)
	}
	if frame, err := consumer.Next(ctx); err != nil || frame.Op != "subscribed" {
		t.Fatalf("subscribe frame=%+v err=%v", frame, err)
	}
	h.publish(t, "2026-12-09T06:00:00Z", 1)
	if frame, err := consumer.Next(ctx); err != nil || frame.Type != "kline.closed" {
		t.Fatalf("event frame=%+v err=%v", frame, err)
	}
	if consumer.State(h.channel).LastClosedOpenTime != "2026-12-09T06:00:00Z" {
		t.Fatalf("state=%+v", consumer.State(h.channel))
	}
	recovery, err := consumer.Restore(ctx, h.channel)
	if err != nil {
		t.Fatal(err)
	}
	if !recovery.CoverageComplete || !recovery.Resubscribed {
		t.Fatalf("recovery=%+v, want a complete coverage after splitting", recovery)
	}
	assertContiguous(t, consumer.Store().Candles(h.channel), "2026-12-09T06:00:00Z", 4)
}

// TestRestoreDoesNotResumeOnDelayedOrStaleHealth covers the contract rule that
// fresh coverage alone does not permit recovery while REST reports an unhealthy channel.
func TestRestoreDoesNotResumeOnDelayedOrStaleHealth(t *testing.T) {
	for _, health := range []string{"delayed", "stale"} {
		t.Run(health, func(t *testing.T) {
			now := time.Date(2026, 12, 9, 12, 30, 5, 0, time.UTC)
			h := newHarness(t, nil, 32, now)
			ctx := context.Background()
			stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"contract_version":"kline.contract/v1","request_id":"req-test","generated_at":"2026-12-09T12:30:00Z","query":{"exchange":"okx","category":"SWAP","instId":"BTC-USDT-SWAP","bar":"1h","start":"2026-12-09T10:00:00Z","end":"2026-12-09T12:30:00Z","only_closed":true},"coverage":{"requested_start":"2026-12-09T10:00:00Z","requested_end":"2026-12-09T12:30:00Z","covered_ratio":1,"gaps":[]},"freshness":{"last_closed_open_time":"2026-12-09T11:00:00Z","data_age_ms":` + map[string]string{"delayed": "10000", "stale": "30000"}[health] + `,"health":"` + health + `"},"backfill":{"state":"idle","task_id":null},"candles":[]}`))
			}))
			defer stub.Close()
			consumer := streamclient.New(streamclient.Config{URL: "ws" + strings.TrimPrefix(h.server.URL, "http") + stream.Path, HTTPBaseURL: stub.URL, Timeout: 500 * time.Millisecond, Now: func() time.Time { return now }})
			if err := consumer.Connect(ctx); err != nil {
				t.Fatal(err)
			}
			defer func() { _ = consumer.Close() }()
			recovery, err := consumer.Restore(ctx, h.channel)
			if err != nil {
				t.Fatal(err)
			}
			if !recovery.CoverageComplete || recovery.Resubscribed || recovery.Health != health || len(recovery.Gaps) != 0 {
				t.Fatalf("recovery=%+v, want complete coverage, health=%s, no resume", recovery, health)
			}
		})
	}
}

// TestRestoreDoesNotResumeOnUnavailableHealth covers the contract rule
// that unavailable is an independent recovery blocker: a channel whose
// REST window has no gap left still must not be subscribed again when
// the service reports unavailable.
func TestRestoreDoesNotResumeOnUnavailableHealth(t *testing.T) {
	now := time.Date(2026, 12, 9, 12, 0, 5, 0, time.UTC)
	h := newHarness(t, nil, 32, now)
	ctx := context.Background()
	// The stub answers the real REST path of the contract with a window
	// that has no gap and a health of unavailable, which is what the
	// service reports for a channel it does not collect.
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"contract_version":"kline.contract/v1","request_id":"req-test","generated_at":"2026-12-09T12:30:00Z","query":{"exchange":"okx","category":"SWAP","instId":"BTC-USDT-SWAP","bar":"1h","start":"2026-12-09T10:00:00Z","end":"2026-12-09T12:30:00Z","only_closed":true},"coverage":{"requested_start":"2026-12-09T10:00:00Z","requested_end":"2026-12-09T12:30:00Z","covered_ratio":1,"gaps":[]},"freshness":{"last_closed_open_time":null,"data_age_ms":null,"health":"unavailable"},"backfill":{"state":"idle","task_id":null},"candles":[]}`))
	}))
	defer stub.Close()
	consumer := streamclient.New(streamclient.Config{
		URL:         "ws" + strings.TrimPrefix(h.server.URL, "http") + stream.Path,
		HTTPBaseURL: stub.URL,
		Timeout:     500 * time.Millisecond,
		Now:         func() time.Time { return now },
	})
	if err := consumer.Connect(ctx); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = consumer.Close() }()
	recovery, err := consumer.Restore(ctx, h.channel)
	if err != nil {
		t.Fatal(err)
	}
	if recovery.CoverageComplete || recovery.Resubscribed || recovery.Health != "unavailable" {
		t.Fatalf("recovery=%+v, want unavailable and no subscription", recovery)
	}
	if len(recovery.Gaps) != 0 {
		t.Fatalf("gaps=%+v, want no gap in the served window", recovery.Gaps)
	}
	if consumer.Connected() {
		if frame, err := consumer.Next(ctx); err == nil && frame.Op == "subscribed" {
			t.Fatal("the consumer subscribed to a channel the service reports as unavailable")
		}
	}
}

// TestRestoreAfterALongDisconnectReplaysEveryEvent is the regression of
// the review finding: after 300 events accumulate during a disconnect,
// the restore must replay every one of them instead of being closed as a
// slow consumer.
func TestRestoreAfterALongDisconnectReplaysEveryEvent(t *testing.T) {
	now := time.Date(2026, 12, 9, 11, 0, 5, 0, time.UTC)
	first := time.Date(2026, 12, 9, 5, 0, 0, 0, time.UTC)
	openTimes := make([]string, 0, 301)
	for index := 0; index <= 300; index++ {
		openTimes = append(openTimes, first.Add(time.Duration(index)*time.Minute).Format("2006-01-02T15:04:05Z"))
	}
	rows := make([]store.CandleRow, 0, len(openTimes))
	for _, openTime := range openTimes {
		rows = append(rows, closedRow(openTime, 1))
	}
	h := newHarness(t, rows, 400, now)
	ctx := context.Background()
	consumer := h.client(t, streamclient.Config{Timeout: 5 * time.Second, InitialBackfillBars: 400, MaxBackfillBars: 800})
	if err := consumer.Connect(ctx); err != nil {
		t.Fatal(err)
	}
	if err := consumer.Subscribe(ctx, h.channel, nil); err != nil {
		t.Fatal(err)
	}
	if frame, err := consumer.Next(ctx); err != nil || frame.Op != "subscribed" {
		t.Fatalf("subscribe frame=%+v err=%v", frame, err)
	}
	h.publish(t, openTimes[0], 1)
	if frame, err := consumer.Next(ctx); err != nil || frame.Type != "kline.closed" {
		t.Fatalf("event frame=%+v err=%v", frame, err)
	}
	if err := consumer.Close(); err != nil {
		t.Fatal(err)
	}
	for index := 1; index <= 300; index++ {
		h.publish(t, openTimes[index], 1)
	}
	recovery, err := consumer.Restore(ctx, h.channel)
	if err != nil {
		t.Fatal(err)
	}
	if !recovery.CoverageComplete || !recovery.Resubscribed || recovery.SlowConsumer {
		t.Fatalf("recovery=%+v", recovery)
	}
	for index := 0; index < 300; index++ {
		frame, err := consumer.Next(ctx)
		if err != nil {
			t.Fatalf("replayed event %d: %v", index, err)
		}
		if frame.Op == "error" || frame.Type != "kline.closed" {
			t.Fatalf("replayed event %d=%+v, want a kline.closed event", index, frame)
		}
	}
	if consumer.State(h.channel).LastSeq != 301 {
		t.Fatalf("last seq=%d, want 301", consumer.State(h.channel).LastSeq)
	}
	if consumer.Store().Count(h.channel) != 301 {
		t.Fatalf("stored candles=%d, want 301", consumer.Store().Count(h.channel))
	}
}
