package streamclient_test

import (
	"context"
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
