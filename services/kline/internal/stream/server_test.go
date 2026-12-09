package stream

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"net/http/httptest"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/wsconn"
)

func startTestServer(t *testing.T, options Options) (*httptest.Server, *Server) {
	t.Helper()
	server := NewServer(options)
	httpServer := httptest.NewServer(server)
	t.Cleanup(httpServer.Close)
	return httpServer, server
}

func dialTestServer(t *testing.T, httpServer *httptest.Server) *wsconn.Conn {
	t.Helper()
	url := "ws" + strings.TrimPrefix(httpServer.URL, "http") + Path
	conn, err := wsconn.Dial(context.Background(), wsconn.Config{URL: url, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	return conn
}

func readTestFrame(t *testing.T, conn *wsconn.Conn) map[string]any {
	t.Helper()
	payload, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	frame := map[string]any{}
	if err := json.Unmarshal([]byte(payload), &frame); err != nil {
		t.Fatalf("frame %q is not json: %v", payload, err)
	}
	return frame
}

func TestSubscribeAnswersFromSeqAndDeliversNewEvents(t *testing.T) {
	httpServer, server := startTestServer(t, Options{Retention: 8, SendQueue: 8})
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	if _, err := server.Broker().PublishKline(key, TypeKlineClosed, contract.Candle{OpenTime: "2026-12-09T08:00:00Z", State: contract.StateClosed, Revision: 1}); err != nil {
		t.Fatal(err)
	}
	conn := dialTestServer(t, httpServer)
	if err := conn.WriteMessage(`{"op":"subscribe","contract_version":"kline.contract/v1","channels":[{"channel":"kline","instId":"BTC-USDT-SWAP","bar":"1h"}]}`); err != nil {
		t.Fatal(err)
	}
	answer := readTestFrame(t, conn)
	if answer["op"] != OpSubscribed || answer["from_seq"] != float64(2) {
		t.Fatalf("answer=%v, want subscribed from_seq=2", answer)
	}
	if _, err := server.Broker().PublishKline(key, TypeKlineClosed, contract.Candle{OpenTime: "2026-12-09T09:00:00Z", State: contract.StateClosed, Revision: 1}); err != nil {
		t.Fatal(err)
	}
	event := readTestFrame(t, conn)
	if event["type"] != TypeKlineClosed || event["seq"] != float64(2) || event["contract_version"] != contract.Version {
		t.Fatalf("event=%v, want kline.closed seq 2", event)
	}
	if event["instId"] != "BTC-USDT-SWAP" || event["bar"] != "1h" || event["category"] != "SWAP" || event["exchange"] != "okx" {
		t.Fatalf("event channel fields=%v", event)
	}
	if _, ok := event["event_id"].(string); !ok {
		t.Fatalf("event_id missing: %v", event)
	}
	candle := event["candle"].(map[string]any)
	if candle["open_time"] != "2026-12-09T09:00:00Z" || candle["close_time"] != "2026-12-09T10:00:00Z" {
		t.Fatalf("candle=%v", candle)
	}
}

func TestRejectedChannelDoesNotAffectOtherChannels(t *testing.T) {
	httpServer, _ := startTestServer(t, Options{Retention: 8, SendQueue: 8})
	conn := dialTestServer(t, httpServer)
	if err := conn.WriteMessage(`{"op":"subscribe","contract_version":"kline.contract/v1","channels":[{"channel":"kline","instId":"BTC-USDT-SWAP","bar":"1H"},{"channel":"kline","instId":"DOGE-USDT","bar":"1h"},{"channel":"kline","instId":"ETH-USDT-SWAP","bar":"5m"}]}`); err != nil {
		t.Fatal(err)
	}
	rejectedBar := readTestFrame(t, conn)
	if rejectedBar["op"] != OpRejected || rejectedBar["code"] != contract.CodeUnsupportedBar || rejectedBar["bar"] != "1H" {
		t.Fatalf("bar rejection=%v", rejectedBar)
	}
	rejectedInstrument := readTestFrame(t, conn)
	if rejectedInstrument["op"] != OpRejected || rejectedInstrument["code"] != contract.CodeInstrumentNotFound {
		t.Fatalf("instrument rejection=%v", rejectedInstrument)
	}
	accepted := readTestFrame(t, conn)
	if accepted["op"] != OpSubscribed || accepted["instId"] != "ETH-USDT-SWAP" {
		t.Fatalf("accepted=%v, want ETH-USDT-SWAP subscription", accepted)
	}
}

func TestIncompatibleContractVersionClosesConnection(t *testing.T) {
	httpServer, _ := startTestServer(t, Options{Retention: 8, SendQueue: 8})
	conn := dialTestServer(t, httpServer)
	if err := conn.WriteMessage(`{"op":"subscribe","contract_version":"kline.contract/v2","channels":[{"channel":"kline","instId":"BTC-USDT-SWAP","bar":"1h"}]}`); err != nil {
		t.Fatal(err)
	}
	frame := readTestFrame(t, conn)
	if frame["op"] != OpError || frame["code"] != contract.CodeContractVersionUnsupported {
		t.Fatalf("frame=%v, want contract_version_unsupported error", frame)
	}
	if _, err := conn.ReadMessage(); err == nil {
		t.Fatal("the connection stayed open after a contract version error")
	}
}

func TestUnknownOperationClosesConnectionWithInvalidRequest(t *testing.T) {
	httpServer, _ := startTestServer(t, Options{Retention: 8, SendQueue: 8})
	conn := dialTestServer(t, httpServer)
	if err := conn.WriteMessage(`{"op":"resubscribe","contract_version":"kline.contract/v1"}`); err != nil {
		t.Fatal(err)
	}
	frame := readTestFrame(t, conn)
	if frame["op"] != OpError || frame["code"] != contract.CodeInvalidRequest {
		t.Fatalf("frame=%v, want invalid_request error", frame)
	}
}

func TestPingIsAnsweredWithPongAndHeartbeatArrives(t *testing.T) {
	httpServer, _ := startTestServer(t, Options{Retention: 8, SendQueue: 8, Heartbeat: 20 * time.Millisecond})
	conn := dialTestServer(t, httpServer)
	if err := conn.WriteMessage(`{"op":"ping"}`); err != nil {
		t.Fatal(err)
	}
	seenPong := false
	seenHeartbeat := false
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !(seenPong && seenHeartbeat) {
		frame := readTestFrame(t, conn)
		switch frame["op"] {
		case OpPong:
			seenPong = true
		}
		switch frame["type"] {
		case OpHeartbeat:
			seenHeartbeat = true
			if frame["seq"].(float64) < 1 {
				t.Fatalf("heartbeat=%v, want a positive sequence number", frame)
			}
		}
	}
	if !seenPong || !seenHeartbeat {
		t.Fatalf("pong=%t heartbeat=%t", seenPong, seenHeartbeat)
	}
}

type blockingSink struct {
	release chan struct{}
	mu      sync.Mutex
	frames  [][]byte
	closed  bool
}

func (s *blockingSink) WriteFrame(payload []byte) error {
	<-s.release
	s.mu.Lock()
	s.frames = append(s.frames, append([]byte(nil), payload...))
	s.mu.Unlock()
	return nil
}

func (s *blockingSink) WriteControl(byte, []byte) error { return nil }

func (s *blockingSink) Close() error {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	return nil
}

func TestSlowConsumerReceivesErrorAndIsClosed(t *testing.T) {
	server := NewServer(Options{Retention: 2, SendQueue: 2})
	sink := &blockingSink{release: make(chan struct{})}
	client := newConnection(server, sink)
	go client.writeLoop()
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	if _, rejected, err := server.Broker().Subscribe(key, nil, client, func(fromSeq int64) ([]byte, error) {
		return message(subscribedFrame{Op: OpSubscribed, Channel: ChannelKline, InstID: key.InstID, Bar: key.Bar, FromSeq: fromSeq})
	}); err != nil || rejected != nil {
		t.Fatalf("subscribe: err=%v rejected=%+v", err, rejected)
	}
	for index := 0; index < 6; index++ {
		if _, err := server.Broker().PublishKline(key, TypeKlineClosed, contract.Candle{OpenTime: "2026-12-09T0" + string(rune('0'+index)) + ":00:00Z", State: contract.StateClosed, Revision: 1}); err != nil {
			t.Fatal(err)
		}
	}
	if !client.slow.Load() {
		t.Fatal("the connection was not marked as a slow consumer")
	}
	close(sink.release)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		sink.mu.Lock()
		frames := len(sink.frames)
		closed := sink.closed
		sink.mu.Unlock()
		if closed {
			break
		}
		if frames == 0 {
			time.Sleep(time.Millisecond)
		}
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if !sink.closed {
		t.Fatal("the slow consumer connection was not closed")
	}
	last := sink.frames[len(sink.frames)-1]
	frame := map[string]any{}
	if err := json.Unmarshal(last, &frame); err != nil {
		t.Fatal(err)
	}
	if frame["op"] != OpError || frame["code"] != CodeSlowConsumer {
		t.Fatalf("last frame=%v, want slow_consumer error", frame)
	}
}

// TestCursorInsideTheRetainedWindowIsAlwaysServable is the regression of
// the review finding: with the default options a cursor that is far
// behind the newest event must be replayed in full instead of being
// killed as a slow consumer.
func TestCursorInsideTheRetainedWindowIsAlwaysServable(t *testing.T) {
	httpServer, server := startTestServer(t, Options{})
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	for index := 0; index < 300; index++ {
		openTime := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC).Add(time.Duration(index) * time.Hour).Format("2006-01-02T15:04:05Z")
		if _, err := server.Broker().PublishKline(key, TypeKlineClosed, contract.Candle{
			OpenTime: openTime,
			State:    contract.StateClosed,
			Revision: 1,
		}); err != nil {
			t.Fatal(err)
		}
	}
	conn := dialTestServer(t, httpServer)
	if err := conn.WriteMessage(`{"op":"subscribe","contract_version":"kline.contract/v1","channels":[{"channel":"kline","instId":"BTC-USDT-SWAP","bar":"1h","cursor":0}]}`); err != nil {
		t.Fatal(err)
	}
	answer := readTestFrame(t, conn)
	if answer["op"] != OpSubscribed || answer["from_seq"] != float64(1) {
		t.Fatalf("answer=%v, want subscribed from_seq=1", answer)
	}
	for index := 1; index <= 300; index++ {
		frame := readTestFrame(t, conn)
		if frame["type"] == OpError {
			t.Fatalf("frame %d=%v, want a replayed event", index, frame)
		}
		if frame["type"] != TypeKlineClosed || frame["seq"] != float64(index) {
			t.Fatalf("frame %d=%v, want kline.closed seq %d", index, frame, index)
		}
	}
}
