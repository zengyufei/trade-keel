package realtime

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
)

// consumeFrame decodes one raw frame and applies it through the session.
func consumeFrame(t *testing.T, session *Session, payload string) {
	t.Helper()
	message, err := okx.DecodeWSMessage(payload)
	if err != nil {
		t.Fatal(err)
	}
	if err := session.consume(context.Background(), message); err != nil {
		t.Fatal(err)
	}
}

// TestDuplicateAndOutOfOrderMessagesKeepOneClose proves that a duplicate
// close, an exchange revision and a late provisional frame cannot produce a
// second event or regress the stored confirmation.
func TestDuplicateAndOutOfOrderMessagesKeepOneClose(t *testing.T) {
	clock := newFakeClock()
	store := newFakeStore()
	session := New(Options{Store: store, Clock: clock, Logger: &testLogger{}})
	base := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)

	consumeFrame(t, session, frameFor("BTC-USDT", "5m", row(base.UnixMilli(), "0", "105")))
	consumeFrame(t, session, frameFor("BTC-USDT", "5m", row(base.UnixMilli(), "1", "106")))
	if got := len(session.Events()); got != 1 {
		t.Fatalf("events=%d, want 1 after the first close", got)
	}
	// A duplicate close and a revised close must not emit again.
	consumeFrame(t, session, frameFor("BTC-USDT", "5m", row(base.UnixMilli(), "1", "106")))
	consumeFrame(t, session, frameFor("BTC-USDT", "5m", row(base.UnixMilli(), "1", "107")))
	if got := len(session.Events()); got != 1 {
		t.Fatalf("events=%d, want 1 after duplicates", got)
	}
	// A late provisional frame must not undo the close.
	consumeFrame(t, session, frameFor("BTC-USDT", "5m", row(base.UnixMilli(), "0", "90")))
	stored, present := store.row("BTC-USDT", "5m", base.Format(time.RFC3339))
	if !present || stored.State != "closed" || stored.Close != "107" {
		t.Fatalf("stored row regressed: %+v present=%t", stored, present)
	}
}

// TestRestartedSessionDoesNotRepeatAClose proves the once-only rule survives
// a restart: the store, not the in-memory tracker, is the record of the
// final close.
func TestRestartedSessionDoesNotRepeatAClose(t *testing.T) {
	store := newFakeStore()
	base := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	first := New(Options{Store: store, Clock: newFakeClock(), Logger: &testLogger{}})
	payload := frameFor("BTC-USDT", "5m", row(base.UnixMilli(), "1", "106"))
	consumeFrame(t, first, payload)
	if got := len(first.Events()); got != 1 {
		t.Fatalf("first session events=%d, want 1", got)
	}
	second := New(Options{Store: store, Clock: newFakeClock(), Logger: &testLogger{}})
	consumeFrame(t, second, payload)
	if got := len(second.Events()); got != 0 {
		t.Fatalf("restarted session events=%d, want 0", got)
	}
}

// TestGapBlocksResume proves that an incomplete backfill window refuses the
// push: the session returns the gap failure before it ever subscribes.
func TestGapBlocksResume(t *testing.T) {
	clock := newFakeClock()
	base := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	// The source returns one candle for the initial fill, then a page with
	// a hole for the reconnect window.
	endpoint := newTestEndpoint(t, [][][]string{
		{row(base.Add(-5*time.Minute).UnixMilli(), "1", "105")},
		{},
		{
			row(base.Add(-5*time.Minute).UnixMilli(), "1", "105"),
			row(base.Add(5*time.Minute).UnixMilli(), "1", "106"),
		},
	})
	session := New(Options{
		REST: testREST(t, endpoint, clock), Store: newFakeStore(), Clock: clock, Logger: &testLogger{},
		InstIDs: []string{"BTC-USDT"}, Bars: []string{"5m"},
	})
	ctx := context.Background()
	if err := session.initialFill(ctx); err != nil {
		t.Fatal(err)
	}
	session.setResumed(true)
	err := session.backfillBeforeResume(ctx)
	if !errors.Is(err, ErrGapUnresolved) {
		t.Fatalf("err=%v, want ErrGapUnresolved", err)
	}
	if _, present := session.store.(*fakeStore).row("BTC-USDT", "5m", base.Add(5*time.Minute).Format(time.RFC3339)); present {
		t.Fatal("a candle after an unresolved gap must not advance the confirmed store frontier")
	}
	if session.Stats().Resumed {
		t.Fatal("an incomplete backfill must not report the push resumed")
	}
}

// frameFor builds one candle frame.
func frameFor(instID, bar string, rows []string) string {
	return candleFrame(instID, bar, [][]string{rows})
}
