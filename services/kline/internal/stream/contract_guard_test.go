package stream

import (
	"strings"
	"testing"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/history"
)

// TestHealthThresholdsMatchTheRestSurface keeps the subscription surface
// and the REST surface on the same frozen thresholds of section 9.4.
func TestHealthThresholdsMatchTheRestSurface(t *testing.T) {
	if DelayedAfterMS != history.DelayedAfterMS || StaleAfterMS != history.StaleAfterMS {
		t.Fatalf("stream thresholds %d/%d differ from the REST thresholds %d/%d",
			DelayedAfterMS, StaleAfterMS, history.DelayedAfterMS, history.StaleAfterMS)
	}
}

// TestPublishRefusesAnEventKindThatDoesNotMatchTheCandleState keeps the
// two candle events of the contract apart: an unfinished candle is a
// kline.update and a final candle is a kline.closed.
func TestPublishRefusesAnEventKindThatDoesNotMatchTheCandleState(t *testing.T) {
	broker := NewBroker(Options{})
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	if _, err := broker.PublishKline(key, TypeKlineUpdate, contract.Candle{
		OpenTime: "2026-12-09T08:00:00Z",
		State:    contract.StateClosed,
		Revision: 1,
	}); err == nil {
		t.Fatal("a closed candle was published as kline.update")
	}
}

// TestPublishDerivesTheCloseTime keeps the close_time a derived quantity:
// it always equals the open_time plus the bar duration.
func TestPublishDerivesTheCloseTime(t *testing.T) {
	broker := NewBroker(Options{})
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "5m"}
	if _, err := broker.PublishKline(key, TypeKlineClosed, contract.Candle{
		OpenTime:  "2026-12-09T08:00:00Z",
		CloseTime: "2026-12-09T09:00:00Z",
		State:     contract.StateClosed,
		Revision:  1,
	}); err != nil {
		t.Fatal(err)
	}
	state := broker.channelLocked(key)
	if len(state.frames) != 1 {
		t.Fatalf("frames=%d, want one", len(state.frames))
	}
	if !strings.Contains(string(state.frames[0].payload), `"close_time":"2026-12-09T08:05:00Z"`) {
		t.Fatalf("frame=%s, want the derived close_time", state.frames[0].payload)
	}
}
