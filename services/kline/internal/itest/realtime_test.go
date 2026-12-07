package itest

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/migrate"
	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/realtime"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
	"github.com/zengyufei/trade-keel/services/kline/internal/wstest"
)

type integrationClock struct {
	mu   sync.Mutex
	now  time.Time
	real time.Time
}

func newIntegrationClock(now time.Time) *integrationClock {
	return &integrationClock{now: now, real: time.Now()}
}

func (c *integrationClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now.Add(time.Since(c.real))
}

func (c *integrationClock) Sleep(ctx context.Context, duration time.Duration) error {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (c *integrationClock) Backoff(ctx context.Context, duration time.Duration) error {
	return c.Sleep(ctx, duration)
}

// realtimeRows serves one closed history page for the K2 backfill.
func realtimeRows(instID, bar string) [][]string {
	base := int64(1796581200000)
	rows := make([][]string, 0, 7)
	for index := -3; index < 4; index++ {
		timestamp := base - int64(index)*300000
		rows = append(rows, []string{
			strconv.FormatInt(timestamp, 10), "100", "110", "90", "105", "12.5", "12.5", "1250.5", "1",
		})
	}
	return rows
}

// TestRealtimePersistenceIntegration writes K2 candles into a real isolated
// PostgreSQL database, then restarts the session and verifies that the
// second pass is idempotent: no new row, no updated_at change and no second
// close event for the same candle_key.
func TestRealtimePersistenceIntegration(t *testing.T) {
	env := loadEnvironment(t)
	admin := connect(t, env.connection(env.adminDB))
	database := "tk_test_" + env.runID + "_realtime"
	execSQL(t, admin, "DROP DATABASE IF EXISTS "+database)
	execSQL(t, admin, "CREATE DATABASE "+database)
	t.Cleanup(func() {
		_, _ = admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+database+" WITH (FORCE)")
	})
	conn := connect(t, env.connection(database))
	ctx := context.Background()
	runner := migrate.New(conn, migrate.Default(), migrate.Options{Out: os.Stdout, Err: os.Stderr})
	if err := runner.Up(ctx); err != nil {
		t.Fatal(err)
	}
	base := time.UnixMilli(1796581200000).UTC()
	clock := newIntegrationClock(base.Add(16 * time.Minute))
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		rows := realtimeRows(request.URL.Query().Get("instId"), request.URL.Query().Get("bar"))
		_ = json.NewEncoder(writer).Encode(map[string]any{"code": "0", "msg": "", "data": rows})
	}))
	defer server.Close()
	rest, err := okx.NewClient(okx.ClientConfig{
		RestBaseURL: server.URL, RequestTimeout: 2 * time.Second, RequestsPerSecond: 10, Clock: clock,
	})
	if err != nil {
		t.Fatal(err)
	}
	feed, err := wstest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer feed.Close()
	websocket, err := okx.NewWSClient(okx.WSConfig{
		URL: feed.URL(), RequestTimeout: 2 * time.Second, RequestsPerSecond: 10, Clock: clock,
	})
	if err != nil {
		t.Fatal(err)
	}
	first := realtime.New(realtime.Options{
		REST: rest, WebSocket: websocket, Conn: conn, InstIDs: []string{"BTC-USDT"},
		Bars: []string{"5m"}, Clock: clock, Logger: &integrationLogger{t: t},
	})
	firstContext, cancelFirst := context.WithCancel(ctx)
	firstDone := make(chan error, 1)
	go func() { firstDone <- first.Run(firstContext) }()
	if !feed.WaitForClient(2 * time.Second) {
		t.Fatal("the realtime session did not connect")
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !strings.Contains(strings.Join(feed.Received(), " "), `"op":"subscribe"`) {
		time.Sleep(time.Millisecond)
	}
	if !strings.Contains(strings.Join(feed.Received(), " "), `"op":"subscribe"`) {
		t.Fatalf("received frames=%v, want subscribe", feed.Received())
	}
	newOpen := base.Add(20 * time.Minute)
	closedFrame := map[string]any{
		"arg":  map[string]string{"channel": "candle5m", "instId": "BTC-USDT"},
		"data": [][]string{realtimeRow(newOpen.UnixMilli(), "1", "106")},
	}
	encoded, _ := json.Marshal(closedFrame)
	if err := feed.Send(string(encoded)); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 2*time.Second, func() bool { return len(first.Events()) == 1 })
	cancelFirst()
	select {
	case err := <-firstDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the first realtime session did not stop")
	}
	latest, present, err := store.LatestClosedOpenTime(ctx, conn, okx.Exchange, "BTC-USDT", "5m")
	if err != nil || !present {
		t.Fatalf("latest=%q present=%t err=%v", latest, present, err)
	}
	if latest != newOpen.Format(time.RFC3339) {
		t.Fatalf("latest=%s, want %s", latest, newOpen.Format(time.RFC3339))
	}
	before := scalar(t, conn, "SELECT md5(string_agg(open_time::text || ':' || state || ':' || revision::text || ':' || updated_at::text, ',' ORDER BY open_time)) FROM candle")
	secondFeed, err := wstest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer secondFeed.Close()
	secondWebSocket, err := okx.NewWSClient(okx.WSConfig{
		URL: secondFeed.URL(), RequestTimeout: 2 * time.Second, RequestsPerSecond: 10, Clock: clock,
	})
	if err != nil {
		t.Fatal(err)
	}
	second := realtime.New(realtime.Options{
		REST: rest, WebSocket: secondWebSocket, Conn: conn, InstIDs: []string{"BTC-USDT"},
		Bars: []string{"5m"}, Clock: clock, Logger: &integrationLogger{t: t},
	})
	secondContext, cancelSecond := context.WithCancel(ctx)
	secondDone := make(chan error, 1)
	go func() { secondDone <- second.Run(secondContext) }()
	if !secondFeed.WaitForClient(2 * time.Second) {
		t.Fatal("the restarted realtime session did not connect")
	}
	if err := secondFeed.Send(string(encoded)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	if got := len(second.Events()); got != 0 {
		t.Fatalf("restart events=%d, want 0", got)
	}
	cancelSecond()
	select {
	case err := <-secondDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the restarted realtime session did not stop")
	}
	after := scalar(t, conn, "SELECT md5(string_agg(open_time::text || ':' || state || ':' || revision::text || ':' || updated_at::text, ',' ORDER BY open_time)) FROM candle")
	if before != after {
		t.Fatalf("restart changed the stored rows: %s -> %s", before, after)
	}
	if got := scalar(t, conn, "SELECT count(*) FROM candle"); got != "8" {
		t.Fatalf("rows=%s, want 8", got)
	}
}

type integrationLogger struct{ t *testing.T }

func (l *integrationLogger) Log(event string, fields map[string]string) {
	l.t.Logf("%s %v", event, fields)
}

func realtimeRow(timestamp int64, state, close string) []string {
	return []string{strconv.FormatInt(timestamp, 10), "100", "110", "90", close, "12.5", "12.5", "1250.5", state}
}

func waitFor(t *testing.T, timeout time.Duration, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !condition() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if !condition() {
		t.Fatal("condition was not met before timeout")
	}
}
