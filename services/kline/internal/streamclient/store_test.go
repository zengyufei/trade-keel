package streamclient

import (
	"testing"
	"time"
)

func TestStoreDeduplicatesOverlapAndKeepsHighestClosedRevision(t *testing.T) {
	store := NewStore()
	channel := Channel{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	provisional := Candle{OpenTime: "2026-12-09T00:00:00Z", State: "provisional", Revision: 1}
	closed := Candle{OpenTime: provisional.OpenTime, State: "closed", Revision: 2}
	if !store.Merge(channel, provisional) {
		t.Fatal("first REST candle did not change the store")
	}
	if !store.Merge(channel, closed) {
		t.Fatal("closed overlap did not replace provisional candle")
	}
	if store.Merge(channel, closed) {
		t.Fatal("duplicate event changed the store")
	}
	if store.Merge(channel, Candle{OpenTime: provisional.OpenTime, State: "provisional", Revision: 3}) {
		t.Fatal("higher provisional revision regressed a closed candle")
	}
	candles := store.Candles(channel)
	if len(candles) != 1 || candles[0].State != "closed" || candles[0].Revision != 2 {
		t.Fatalf("stored candles=%+v, want one closed revision 2", candles)
	}
}

func TestUnresolvedGapsIgnoresOnlyTheOpenTail(t *testing.T) {
	result := BackfillResult{
		LastClosedOpenTime: "2026-12-09T00:00:00Z",
		Gaps: []Gap{
			{From: "2026-12-09T01:00:00Z", To: "2026-12-09T01:15:00Z"},
		},
	}
	if gaps := unresolvedGaps(result, 1*60*60*1e9); len(gaps) != 0 {
		t.Fatalf("open tail gaps=%+v, want none", gaps)
	}
	result.Gaps = append(result.Gaps, Gap{From: "2026-12-08T23:00:00Z", To: "2026-12-08T23:30:00Z"})
	if gaps := unresolvedGaps(result, 1*60*60*1e9); len(gaps) != 1 || gaps[0].From != "2026-12-08T23:00:00Z" {
		t.Fatalf("unresolved gaps=%+v, want prior hole only", gaps)
	}
}

func TestConsumerRefusesIncompatibleContractMajor(t *testing.T) {
	if compatibleVersion("kline.contract/v2") {
		t.Fatal("v2 was silently accepted")
	}
	if !compatibleVersion("kline.contract/v1.3") {
		t.Fatal("compatible minor version was rejected")
	}
}

// TestStoreDropsTheOldestCandlesBeyondItsBound keeps a long running
// consumer from growing without bound.
func TestStoreDropsTheOldestCandlesBeyondItsBound(t *testing.T) {
	store := NewStoreWithLimit(4)
	channel := Channel{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	for index := 0; index < 20; index++ {
		store.Merge(channel, Candle{
			OpenTime: time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC).Add(time.Duration(index) * time.Hour).Format("2006-01-02T15:04:05Z"),
			State:    "closed",
			Revision: 1,
		})
	}
	candles := store.Candles(channel)
	if len(candles) > 5 {
		t.Fatalf("stored candles=%d, want at most the bound plus the pruning slack", len(candles))
	}
	if candles[len(candles)-1].OpenTime != "2026-12-09T19:00:00Z" {
		t.Fatalf("newest stored candle=%s, want the newest ones to survive", candles[len(candles)-1].OpenTime)
	}
}
