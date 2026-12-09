package stream

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

type fakeChangeStore struct {
	mu   sync.Mutex
	rows []store.CandleRow
}

func (f *fakeChangeStore) QueryCandles(_ context.Context, filter store.CandleFilter) ([]store.CandleRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rows := make([]store.CandleRow, 0, len(f.rows))
	for _, row := range f.rows {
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

func (f *fakeChangeStore) LatestClosedOpenTime(_ context.Context, _, instID, bar string) (string, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	latest := ""
	for _, row := range f.rows {
		if row.InstID != instID || row.Bar != bar || row.State != contract.StateClosed {
			continue
		}
		if row.OpenTime > latest {
			latest = row.OpenTime
		}
	}
	return latest, latest != "", nil
}

func (f *fakeChangeStore) set(rows []store.CandleRow) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows = rows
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

func TestPollerPublishesCandlesAndStatusOnce(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 0, 5, 0, time.UTC)
	read := &fakeChangeStore{}
	read.set([]store.CandleRow{closedRow("2026-12-09T08:00:00Z", 1), closedRow("2026-12-09T09:00:00Z", 1)})
	server := NewServer(Options{Retention: 16, Now: func() time.Time { return now }})
	delivery := &deliveryRecorder{}
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	if _, rejected, err := server.Broker().Subscribe(key, nil, delivery, func(int64) ([]byte, error) { return []byte(`{"op":"subscribed"}`), nil }); err != nil || rejected != nil {
		t.Fatalf("subscribe: err=%v rejected=%+v", err, rejected)
	}
	delivery.frames = nil
	poller := NewPoller(PollerOptions{
		Store:    read,
		Broker:   server.Broker(),
		Channels: []Key{key},
		Now:      func() time.Time { return now },
	})
	if err := poller.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(delivery.frames) != 3 {
		t.Fatalf("frames=%d, want two candles and one status", len(delivery.frames))
	}
	first := map[string]any{}
	if err := json.Unmarshal(delivery.frames[0], &first); err != nil {
		t.Fatal(err)
	}
	if first["type"] != TypeKlineClosed || first["seq"] != float64(1) {
		t.Fatalf("first frame=%v", first)
	}
	candle := first["candle"].(map[string]any)
	if candle["close_time"] != "2026-12-09T09:00:00Z" || candle["revision"] != float64(1) {
		t.Fatalf("candle=%v", candle)
	}
	status := map[string]any{}
	if err := json.Unmarshal(delivery.frames[2], &status); err != nil {
		t.Fatal(err)
	}
	if status["type"] != TypeServiceStatus || status["health"] != contract.HealthHealthy {
		t.Fatalf("status=%v, want healthy", status)
	}
	if status["data_age_ms"] != float64(5000) || status["unresolved_gaps"] != float64(0) {
		t.Fatalf("status fields=%v", status)
	}
	if status["last_closed_open_time"] != "2026-12-09T09:00:00Z" {
		t.Fatalf("status last closed=%v", status)
	}

	delivery.frames = nil
	if err := poller.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(delivery.frames) != 0 {
		t.Fatalf("an unchanged pass published %d frames", len(delivery.frames))
	}

	read.set([]store.CandleRow{closedRow("2026-12-09T08:00:00Z", 1), closedRow("2026-12-09T09:00:00Z", 2)})
	if err := poller.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(delivery.frames) != 1 {
		t.Fatalf("a revision published %d frames, want one", len(delivery.frames))
	}
	revision := map[string]any{}
	if err := json.Unmarshal(delivery.frames[0], &revision); err != nil {
		t.Fatal(err)
	}
	if revision["type"] != TypeKlineClosed || revision["seq"] != float64(4) {
		t.Fatalf("revision frame=%v", revision)
	}
	if revision["candle"].(map[string]any)["revision"] != float64(2) {
		t.Fatalf("revision candle=%v", revision["candle"])
	}
}

func TestPollerReportsGapAsDelayed(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 0, 5, 0, time.UTC)
	read := &fakeChangeStore{}
	read.set([]store.CandleRow{closedRow("2026-12-09T07:00:00Z", 1), closedRow("2026-12-09T09:00:00Z", 1)})
	server := NewServer(Options{Retention: 16, Now: func() time.Time { return now }})
	delivery := &deliveryRecorder{}
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	if _, _, err := server.Broker().Subscribe(key, nil, delivery, func(int64) ([]byte, error) { return []byte(`{"op":"subscribed"}`), nil }); err != nil {
		t.Fatal(err)
	}
	delivery.frames = nil
	poller := NewPoller(PollerOptions{
		Store:    read,
		Broker:   server.Broker(),
		Channels: []Key{key},
		Now:      func() time.Time { return now },
	})
	if err := poller.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	status := map[string]any{}
	if err := json.Unmarshal(delivery.frames[len(delivery.frames)-1], &status); err != nil {
		t.Fatal(err)
	}
	if status["type"] != TypeServiceStatus || status["health"] != contract.HealthDelayed {
		t.Fatalf("status=%v, want delayed because of the gap", status)
	}
	if status["unresolved_gaps"] != float64(1) {
		t.Fatalf("unresolved_gaps=%v, want one segment", status["unresolved_gaps"])
	}
}

// TestPollerNeverRepublishesAClosedCandleAsProvisional keeps the order
// invariant of the contract: a closed candle does not fall back to an
// unfinished one.
func TestPollerNeverRepublishesAClosedCandleAsProvisional(t *testing.T) {
	now := time.Date(2026, 12, 9, 10, 0, 5, 0, time.UTC)
	read := &fakeChangeStore{}
	closed := closedRow("2026-12-09T09:00:00Z", 1)
	read.set([]store.CandleRow{closed})
	server := NewServer(Options{Retention: 16, Now: func() time.Time { return now }})
	delivery := &deliveryRecorder{}
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	if _, _, err := server.Broker().Subscribe(key, nil, delivery, func(int64) ([]byte, error) { return []byte(`{"op":"subscribed"}`), nil }); err != nil {
		t.Fatal(err)
	}
	delivery.frames = nil
	poller := NewPoller(PollerOptions{
		Store:    read,
		Broker:   server.Broker(),
		Channels: []Key{key},
		Now:      func() time.Time { return now },
	})
	if err := poller.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	provisional := closed
	provisional.State = contract.StateProvisional
	provisional.Revision = 2
	read.set([]store.CandleRow{provisional})
	delivery.frames = nil
	if err := poller.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, payload := range delivery.frames {
		frame := map[string]any{}
		if err := json.Unmarshal(payload, &frame); err != nil {
			t.Fatal(err)
		}
		if frame["type"] == TypeKlineUpdate {
			t.Fatalf("a closed candle was published as kline.update: %s", payload)
		}
	}
}
