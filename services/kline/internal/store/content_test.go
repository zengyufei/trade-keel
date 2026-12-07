package store

import "testing"

// TestSameCandleDetectsContentChanges covers the no-op rule of the revision
// semantics. It moved here with the function when the K2 realtime path
// started sharing the same idempotent write.
func TestSameCandleDetectsContentChanges(t *testing.T) {
	quoteVolume := "1250.5"
	base := Candle{
		InstID: "BTC-USDT", Bar: "5m", OpenTime: "2026-12-06T18:20:00Z", State: "closed",
		Open: "100", High: "110", Low: "90", Close: "105", Volume: "12.5", QuoteVolume: &quoteVolume,
	}
	if !sameCandle(base, base) {
		t.Fatal("identical content must be a no-op")
	}
	changed := base
	changed.Close = "106"
	if sameCandle(base, changed) {
		t.Fatal("a changed close must not be a no-op")
	}
	provisional := base
	provisional.State = "provisional"
	if sameCandle(base, provisional) {
		t.Fatal("a changed state must not be a no-op")
	}
	withoutQuote := base
	withoutQuote.QuoteVolume = nil
	if sameCandle(base, withoutQuote) {
		t.Fatal("a changed quote volume must not be a no-op")
	}
	if !sameCandle(withoutQuote, withoutQuote) {
		t.Fatal("two rows without a quote volume must be a no-op")
	}
	if sameCandle(withoutQuote, base) {
		t.Fatal("a row without a quote volume must differ from a row with one")
	}
}
