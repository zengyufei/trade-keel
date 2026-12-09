package streamclient_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/streamclient"
	"github.com/zengyufei/trade-keel/services/kline/internal/wstest"
)

// TestConsumerRefusesAnIncompatibleEventVersion keeps the consumer from
// depending on data of a contract version it cannot read.
func TestConsumerRefusesAnIncompatibleEventVersion(t *testing.T) {
	server, err := wstest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = server.Close() }()
	consumer := streamclient.New(streamclient.Config{URL: server.URL(), Timeout: 2 * time.Second})
	if err := consumer.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = consumer.Close() }()
	if !server.WaitForClient(2 * time.Second) {
		t.Fatal("the consumer did not connect")
	}
	if err := server.Send(`{"type":"kline.closed","contract_version":"kline.contract/v2","seq":1,"instId":"BTC-USDT-SWAP","bar":"1h","candle":{"open_time":"2026-12-09T08:00:00Z","state":"closed","revision":1}}`); err != nil {
		t.Fatal(err)
	}
	if _, err := consumer.Next(context.Background()); err != streamclient.ErrIncompatibleContract {
		t.Fatalf("err=%v, want the incompatible contract error", err)
	}
	if consumer.Store().Count(streamclient.Channel{InstID: "BTC-USDT-SWAP", Bar: "1h"}) != 0 {
		t.Fatal("the consumer stored an event of an incompatible version")
	}
}

// TestConsumerTreatsThreeMissedHeartbeatsAsADeadConnection covers the
// liveness rule of the contract: a consumer that states the heartbeat
// interval stops waiting after three intervals without a frame.
func TestConsumerTreatsThreeMissedHeartbeatsAsADeadConnection(t *testing.T) {
	server, err := wstest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = server.Close() }()
	consumer := streamclient.New(streamclient.Config{
		URL:               server.URL(),
		Timeout:           5 * time.Second,
		HeartbeatInterval: 20 * time.Millisecond,
	})
	if err := consumer.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = consumer.Close() }()
	if !server.WaitForClient(2 * time.Second) {
		t.Fatal("the consumer did not connect")
	}
	started := time.Now()
	if _, err := consumer.Next(context.Background()); err == nil {
		t.Fatal("the consumer kept waiting for a frame of a silent server")
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("the consumer waited %s, want about three heartbeat intervals", elapsed)
	}
}

// TestEventsDoNotCountAsAHeartbeat covers the liveness rule: a server
// that stops its heartbeats while it keeps pushing events is a dead
// connection by the contract.
func TestEventsDoNotCountAsAHeartbeat(t *testing.T) {
	server, err := wstest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = server.Close() }()
	consumer := streamclient.New(streamclient.Config{
		URL:               server.URL(),
		Timeout:           5 * time.Second,
		HeartbeatInterval: 30 * time.Millisecond,
	})
	if err := consumer.Connect(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = consumer.Close() }()
	if !server.WaitForClient(2 * time.Second) {
		t.Fatal("the consumer did not connect")
	}
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
			}
			_ = server.Send(`{"type":"kline.closed","contract_version":"kline.contract/v1","seq":1,"instId":"BTC-USDT-SWAP","bar":"1h","candle":{"open_time":"2026-12-09T08:00:00Z","state":"closed","revision":1}}`)
			time.Sleep(5 * time.Millisecond)
		}
	}()
	deadline := time.Now().Add(2 * time.Second)
	var last error
	for time.Now().Before(deadline) {
		_, err := consumer.Next(context.Background())
		if err == streamclient.ErrHeartbeatTimeout {
			return
		}
		last = err
	}
	t.Fatalf("the consumer kept reading events of a server that stopped its heartbeats (last error: %v)", last)
}

// TestRestoreRecoversFromASlowConsumerClose covers the recovery branch of
// a slow_consumer close: the consumer rebuilds the connection, reads the
// REST window again and subscribes without a cursor.
func TestRestoreRecoversFromASlowConsumerClose(t *testing.T) {
	server, err := wstest.Start()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = server.Close() }()
	rest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"contract_version":"kline.contract/v1","request_id":"req-test","generated_at":"2026-12-09T12:30:00Z","query":{"exchange":"okx","category":"SWAP","instId":"BTC-USDT-SWAP","bar":"1h","start":"2026-12-09T10:00:00Z","end":"2026-12-09T12:30:00Z","only_closed":true},"coverage":{"requested_start":"2026-12-09T10:00:00Z","requested_end":"2026-12-09T12:30:00Z","covered_ratio":1,"gaps":[]},"freshness":{"last_closed_open_time":"2026-12-09T11:00:00Z","data_age_ms":1200,"health":"healthy"},"backfill":{"state":"idle","task_id":null},"candles":[]}`))
	}))
	defer rest.Close()

	answers := make(chan string, 4)
	waitForSubscribe := func(occurrence int) bool {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			count := 0
			for _, frame := range server.Received() {
				if strings.Contains(frame, `"op":"subscribe"`) {
					count++
				}
			}
			if count >= occurrence {
				return true
			}
			time.Sleep(time.Millisecond)
		}
		return false
	}
	go func() {
		for occurrence := 1; ; occurrence++ {
			if !waitForSubscribe(occurrence) {
				return
			}
			if occurrence == 1 {
				_ = server.Send(`{"op":"error","code":"slow_consumer","message":"the consumer did not keep up with the send queue"}`)
				_ = server.DropClient()
				answers <- "slow_consumer"
				continue
			}
			_ = server.Send(`{"op":"subscribed","channel":"kline","instId":"BTC-USDT-SWAP","bar":"1h","from_seq":42}`)
			answers <- "subscribed"
			return
		}
	}()

	consumer := streamclient.New(streamclient.Config{
		URL:         server.URL(),
		HTTPBaseURL: rest.URL,
		Timeout:     5 * time.Second,
		Now:         func() time.Time { return time.Date(2026, 12, 9, 12, 30, 0, 0, time.UTC) },
	})
	defer func() { _ = consumer.Close() }()
	recovery, err := consumer.Restore(context.Background(), streamclient.Channel{InstID: "BTC-USDT-SWAP", Bar: "1h"})
	if err != nil {
		t.Fatal(err)
	}
	if !recovery.SlowConsumer || !recovery.Resubscribed || !recovery.CoverageComplete {
		t.Fatalf("recovery=%+v, want a slow consumer recovery and a new subscription", recovery)
	}
	if recovery.Cursor != nil {
		t.Fatalf("recovery cursor=%v, want no cursor after a slow consumer close", *recovery.Cursor)
	}
	frames := server.Received()
	if len(frames) < 2 {
		t.Fatalf("subscribe frames=%d, want two", len(frames))
	}
	if strings.Contains(frames[len(frames)-1], `"cursor"`) {
		t.Fatalf("the second subscribe frame carried a cursor: %s", frames[len(frames)-1])
	}
}
