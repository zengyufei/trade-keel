package realtime

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/wstest"
)

// testLogger records the stable log fields for assertions.
type testLogger struct {
	mutex  sync.Mutex
	events []map[string]string
}

func (l *testLogger) Log(event string, fields map[string]string) {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	copyFields := map[string]string{"event": event}
	for key, value := range fields {
		copyFields[key] = value
	}
	l.events = append(l.events, copyFields)
}

func (l *testLogger) count(event string) int {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	count := 0
	for _, fields := range l.events {
		if fields["event"] == event {
			count++
		}
	}
	return count
}

// testEndpoint serves the OKX history pages and records the requests.
type testEndpoint struct {
	server   *httptest.Server
	mutex    sync.Mutex
	pages    [][][]string
	requests []string
}

func newTestEndpoint(t *testing.T, pages [][][]string) *testEndpoint {
	t.Helper()
	endpoint := &testEndpoint{pages: pages}
	endpoint.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		query := request.URL.Query()
		endpoint.mutex.Lock()
		endpoint.requests = append(endpoint.requests, query.Get("bar")+"/"+query.Get("after"))
		rows := [][]string{}
		if len(endpoint.pages) > 0 {
			rows = endpoint.pages[0]
			endpoint.pages = endpoint.pages[1:]
		}
		endpoint.mutex.Unlock()
		writer.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(writer).Encode(map[string]any{"code": "0", "msg": "", "data": rows})
	}))
	t.Cleanup(endpoint.server.Close)
	return endpoint
}

func (e *testEndpoint) requestCount() int {
	e.mutex.Lock()
	defer e.mutex.Unlock()
	return len(e.requests)
}

// subscribeCount returns how many subscribe frames the client sent.
func subscribeCount(frames []string) int {
	count := 0
	for _, frame := range frames {
		if strings.Contains(frame, `"op":"subscribe"`) {
			count++
		}
	}
	return count
}

func subscribeFrame(instID, bar string) string {
	name, _ := okx.ChannelName(bar)
	payload, _ := json.Marshal(map[string]any{
		"op":   "subscribe",
		"args": []map[string]string{{"channel": name, "instId": instID}},
	})
	return string(payload)
}

func testREST(t *testing.T, endpoint *testEndpoint, clock okx.Clock) *okx.Client {
	t.Helper()
	client, err := okx.NewClient(okx.ClientConfig{
		RestBaseURL: endpoint.server.URL, RequestTimeout: 2 * time.Second,
		RequestsPerSecond: 10, Clock: clock,
	})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func testWS(t *testing.T, server *wstest.Server, clock okx.Clock) *okx.WSClient {
	t.Helper()
	client, err := okx.NewWSClient(okx.WSConfig{
		URL: server.URL(), RequestTimeout: 2 * time.Second,
		RequestsPerSecond: 10, Clock: clock,
	})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func row(openTime int64, state, close string) []string {
	return []string{strconv.FormatInt(openTime, 10), "100", "110", "90", close, "12.5", "12.5", "1250.5", state}
}

func candleFrame(instID, bar string, rows [][]string) string {
	name, _ := okx.ChannelName(bar)
	payload, _ := json.Marshal(map[string]any{
		"arg":  map[string]string{"channel": name, "instId": instID},
		"data": rows,
	})
	return string(payload)
}

func TestTrackerEmitsOneEventPerClose(t *testing.T) {
	tracker := newTracker()
	candle := okx.Candle{InstID: "BTC-USDT", Bar: "5m", OpenTime: "2026-12-07T00:00:00Z", State: "closed"}
	if !tracker.confirmClose(candle) {
		t.Fatal("the first close must emit an event")
	}
	if tracker.confirmClose(candle) {
		t.Fatal("a repeated close must not emit a second event")
	}
	if len(tracker.events()) != 1 {
		t.Fatalf("events=%d, want 1", len(tracker.events()))
	}
}

func TestGapErrorIsClassifiedAsDataInvalid(t *testing.T) {
	if got := errorCategory(ErrGapUnresolved); got != okx.CategoryDataInvalid {
		t.Fatalf("category=%q, want %q", got, okx.CategoryDataInvalid)
	}
}

func TestBackfillGapDetection(t *testing.T) {
	base := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	from := base.Add(-10 * time.Minute)
	now := base.Add(10 * time.Minute)
	contiguous := []okx.Candle{
		{OpenTime: base.Add(-5 * time.Minute).Format(time.RFC3339)},
		{OpenTime: base.Format(time.RFC3339)},
		{OpenTime: base.Add(5 * time.Minute).Format(time.RFC3339)},
	}
	if gaps := countGaps(contiguous, "5m", from, now); gaps != 0 {
		t.Fatalf("contiguous gaps=%d, want 0", gaps)
	}
	hole := []okx.Candle{contiguous[0], contiguous[2]}
	if gaps := countGaps(hole, "5m", from, now); gaps == 0 {
		t.Fatal("a missing bar must be reported as a gap")
	}
	if gaps := countGaps(nil, "5m", from, now); gaps == 0 {
		t.Fatal("an empty window with a closed last bar must be a gap")
	}
}

func TestSubscribeAndLivenessBoundaries(t *testing.T) {
	clock := newFakeClock()
	server, err := wstest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	logger := &testLogger{}
	session := New(Options{
		REST: testREST(t, newTestEndpoint(t, nil), clock), WebSocket: testWS(t, server, clock), Store: newFakeStore(),
		InstIDs: []string{"BTC-USDT"}, Bars: []string{"5m"}, Clock: clock, Logger: logger,
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- session.Run(ctx) }()
	if !server.WaitForClient(2 * time.Second) {
		t.Fatal("the client did not connect")
	}
	frames := server.Received()
	if len(frames) == 0 || !strings.Contains(frames[0], `"op":"subscribe"`) {
		deadline := time.Now().Add(time.Second)
		for (len(frames) == 0 || !strings.Contains(frames[0], `"op":"subscribe"`)) && time.Now().Before(deadline) {
			time.Sleep(time.Millisecond)
			frames = server.Received()
		}
		if len(frames) == 0 || !strings.Contains(frames[0], `"op":"subscribe"`) {
			t.Fatalf("subscribe frames=%v", frames)
		}
	}
	// A keepalive frame answers a ping with a pong and counts as life.
	if err := server.Send(`"ping"`); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(strings.Join(server.Received(), " "), `"pong"`) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !strings.Contains(strings.Join(server.Received(), " "), `"pong"`) {
		t.Fatal("the client did not answer the keepalive")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("the session did not stop")
	}
}

func TestSessionReconnectFillsBeforeResubscribe(t *testing.T) {
	clock := newFakeClock()
	clientClock := newFakeClock()
	base := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	// The REST source serves the initial history, then one page of the
	// interrupted interval on reconnect.
	endpoint := newTestEndpoint(t, [][][]string{
		{row(base.UnixMilli(), "1", "105")},
		{row(base.Add(5*time.Minute).UnixMilli(), "1", "106")},
	})
	server, err := wstest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	logger := &testLogger{}
	session := New(Options{
		REST: testREST(t, endpoint, clientClock), WebSocket: testWS(t, server, clientClock), Store: newFakeStore(),
		InstIDs: []string{"BTC-USDT"}, Bars: []string{"5m"}, Clock: clock, Logger: logger,
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- session.Run(ctx) }()
	if !server.WaitForClient(2 * time.Second) {
		t.Fatal("the client did not connect")
	}
	// Wait for the first subscribe before breaking the connection. Dropping
	// it during the handshake would make the reconnect the first subscribe
	// and the test could not prove that a resumed connection subscribes
	// again.
	if !waitForCount(logger.count, "feed.subscribed", 1, 2*time.Second) {
		t.Fatalf("the initial subscribe did not complete: frames=%v", server.Received())
	}
	if !waitForSubscribeFrames(server, 1, 2*time.Second) {
		t.Fatalf("the initial subscribe frame did not arrive: frames=%v", server.Received())
	}
	server.DropClient()
	if !server.WaitForClient(2 * time.Second) {
		t.Fatal("the second connection was not accepted")
	}
	// The reconnect must fill the interrupted interval before it subscribes
	// again. The fake clock advances through the backoff immediately.
	if !waitForCount(logger.count, "feed.subscribed", 2, 2*time.Second) {
		t.Fatalf("the session did not subscribe again after the reconnect: stats=%s frames=%v",
			session.Stats(), server.Received())
	}
	if endpoint.requestCount() < 2 {
		t.Fatalf("REST requests=%d, want at least 2 (initial + reconnect backfill)", endpoint.requestCount())
	}
	if !waitForSubscribeFrames(server, 2, 2*time.Second) {
		t.Fatalf("the second subscribe frame did not arrive: frames=%v", server.Received())
	}
	logger.mutex.Lock()
	events := append([]map[string]string(nil), logger.events...)
	logger.mutex.Unlock()
	secondSubscribe := -1
	for index, fields := range events {
		if fields["event"] == "feed.subscribed" {
			secondSubscribe = index
		}
	}
	backfillAfterDisconnect := false
	for index := 0; index < secondSubscribe; index++ {
		if events[index]["event"] == "feed.disconnected" {
			for next := index + 1; next < secondSubscribe; next++ {
				if events[next]["event"] == "backfill.complete" {
					backfillAfterDisconnect = true
				}
			}
		}
	}
	if !backfillAfterDisconnect {
		t.Fatalf("the reconnect subscribed before its backfill completed: events=%v", events)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("the session did not stop")
	}
}

// waitForCount polls a logger counter until it reaches want.
func waitForCount(count func(string) int, event string, want int, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if count(event) >= want {
			return true
		}
		time.Sleep(time.Millisecond)
	}
	return count(event) >= want
}

// waitForSubscribeFrames polls the test server until it has recorded want
// subscribe frames.
func waitForSubscribeFrames(server *wstest.Server, want int, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if subscribeCount(server.Received()) >= want {
			return true
		}
		time.Sleep(time.Millisecond)
	}
	return subscribeCount(server.Received()) >= want
}

func TestMalformedFrameIsRejectedWithoutPayloadInLogs(t *testing.T) {
	clock := newFakeClock()
	clientClock := newFakeClock()
	endpoint := newTestEndpoint(t, [][][]string{{row(time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC).UnixMilli(), "1", "105")}})
	server, err := wstest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	logger := &testLogger{}
	session := New(Options{
		REST: testREST(t, endpoint, clientClock), WebSocket: testWS(t, server, clientClock), Store: newFakeStore(),
		InstIDs: []string{"BTC-USDT"}, Bars: []string{"5m"}, Clock: clock, Logger: logger,
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- session.Run(ctx) }()
	if !server.WaitForClient(2 * time.Second) {
		t.Fatal("the client did not connect")
	}
	if err := server.Send("sk-test-fake-credential"); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && logger.count("frame.rejected") == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	if logger.count("frame.rejected") == 0 {
		t.Fatal("a malformed frame must be refused")
	}
	logger.mutex.Lock()
	logs := ""
	for _, fields := range logger.events {
		for _, value := range fields {
			logs += value + " "
		}
	}
	logger.mutex.Unlock()
	if strings.Contains(logs, "sk-test-fake-credential") {
		t.Fatal("a log line disclosed the frame payload")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("the session did not stop")
	}
}
