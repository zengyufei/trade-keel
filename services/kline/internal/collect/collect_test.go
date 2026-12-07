package collect

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// fakeEndpoint serves a fixed set of rows in pages.
type fakeEndpoint struct {
	server   *httptest.Server
	requests int
}

// newFakeEndpoint starts a fake OKX endpoint that serves rows through the
// after cursor.
func newFakeEndpoint(t *testing.T, rows func(instID, bar string) [][]string) *fakeEndpoint {
	t.Helper()
	fake := &fakeEndpoint{}
	fake.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		query := request.URL.Query()
		fake.requests++
		all := rows(query.Get("instId"), query.Get("bar"))
		after, _ := strconv.ParseInt(query.Get("after"), 10, 64)
		page := make([][]string, 0, 100)
		for _, row := range all {
			timestamp, _ := strconv.ParseInt(row[0], 10, 64)
			if after > 0 && timestamp >= after {
				continue
			}
			page = append(page, row)
			if len(page) == 100 {
				break
			}
		}
		writer.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(writer).Encode(map[string]any{"code": "0", "msg": "", "data": page})
	}))
	t.Cleanup(fake.server.Close)
	return fake
}

// syntheticRows builds a descending series of rows for one instrument and
// bar. The newest row is provisional, every older row is closed. For 1d the
// series deliberately carries the former OKX 1D grid (16:00 UTC): those rows
// must be rejected by the validation layer rather than stored.
func syntheticRows(instID, bar string) [][]string {
	base, step := int64(1796515200000), int64(86400000)
	switch bar {
	case "5m":
		base, step = 1796581200000, 300000
	case "1h":
		base, step = 1796580000000, 3600000
	case "4h":
		base, step = 1796572800000, 14400000
	case "1d":
		// The control source still answers with 1D-style timestamps; the
		// normalizer has to refuse them.
		base += 57600000
	}
	rows := make([][]string, 0, 500)
	for index := 0; index < 500; index++ {
		timestamp := base - int64(index)*step
		confirm := "1"
		if index == 0 {
			confirm = "0"
		}
		rows = append(rows, []string{
			strconv.FormatInt(timestamp, 10), "100", "110", "90", "105", "12.5", "12.5", "1250.5", confirm,
		})
	}
	return rows
}

// testClient builds a client against the fake endpoint.
func testClient(t *testing.T, baseURL string) *okx.Client {
	t.Helper()
	client, err := okx.NewClient(okx.ClientConfig{
		RestBaseURL:       baseURL,
		RequestTimeout:    5 * time.Second,
		RequestsPerSecond: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

// storeCandle renders a normalized candle as the stored row shape.
func storeCandle(candle okx.Candle) store.Candle {
	return store.Candle{
		Exchange:    okx.Exchange,
		InstID:      candle.InstID,
		Bar:         candle.Bar,
		OpenTime:    candle.OpenTime,
		State:       candle.State,
		Open:        candle.Open,
		High:        candle.High,
		Low:         candle.Low,
		Close:       candle.Close,
		Volume:      candle.Volume,
		QuoteVolume: candle.QuoteVolume,
	}
}

// TestFetchWindowFillsTwoHundredClosedCandles proves the paging rules: the
// provisional row of the first page is not stored and the window is filled
// with closed candles only.
func TestFetchWindowFillsTwoHundredClosedCandles(t *testing.T) {
	fake := newFakeEndpoint(t, syntheticRows)
	client := testClient(t, fake.server.URL)
	warnings := 0
	candles, stats, err := fetchWindow(context.Background(), client, "BTC-USDT", "5m", func(string) { warnings++ })
	if err != nil {
		t.Fatal(err)
	}
	if len(candles) != InitialWindow {
		t.Fatalf("candles=%d, want %d", len(candles), InitialWindow)
	}
	for _, candle := range candles {
		if candle.State != "closed" {
			t.Fatalf("the initial window must hold closed candles only: %+v", candle)
		}
	}
	if fake.requests != maxPages {
		t.Fatalf("requests=%d, want %d", fake.requests, maxPages)
	}
	if warnings != 0 {
		t.Fatalf("warnings=%d", warnings)
	}
	if stats.Collected != InitialWindow {
		t.Fatalf("collected=%d", stats.Collected)
	}
}

// TestFetchWindowAcceptsTheDailyUtcGrid proves the positive sample of the
// #125 ruling across all four instruments: an aligned daily row is collected.
func TestFetchWindowAcceptsTheDailyUtcGrid(t *testing.T) {
	fake := newFakeEndpoint(t, syntheticRows)
	client := testClient(t, fake.server.URL)
	for _, instID := range []string{"BTC-USDT", "BTC-USDT-SWAP", "ETH-USDT", "ETH-USDT-SWAP"} {
		candles, _, err := fetchWindow(context.Background(), client, instID, "1d", func(string) {})
		if err != nil {
			t.Fatal(err)
		}
		if len(candles) != InitialWindow {
			t.Fatalf("%s candles=%d, want %d", instID, len(candles), InitialWindow)
		}
		for _, candle := range candles {
			if !strings.HasSuffix(candle.OpenTime, "T00:00:00Z") {
				t.Fatalf("the daily grid must open at 00:00 UTC: %s", candle.OpenTime)
			}
		}
	}
}

// TestFetchWindowRejectsTheDailyPlusEightGrid proves the negative sample of
// the #125 ruling: rows on the OKX 1D grid are refused by the validation
// layer and never become UTC days.
func TestFetchWindowRejectsTheDailyPlusEightGrid(t *testing.T) {
	rows := func(instID, bar string) [][]string {
		base, step := int64(1796572800000), int64(86400000)
		series := make([][]string, 0, 500)
		for index := 0; index < 500; index++ {
			timestamp := base - int64(index)*step
			confirm := "1"
			if index == 0 {
				confirm = "0"
			}
			series = append(series, []string{
				strconv.FormatInt(timestamp, 10), "100", "110", "90", "105", "12.5", "12.5", "1250.5", confirm,
			})
		}
		return series
	}
	fake := newFakeEndpoint(t, rows)
	client := testClient(t, fake.server.URL)
	for _, instID := range []string{"BTC-USDT", "BTC-USDT-SWAP", "ETH-USDT", "ETH-USDT-SWAP"} {
		warnings := 0
		candles, stats, err := fetchWindow(context.Background(), client, instID, "1d", func(string) { warnings++ })
		if err != nil {
			t.Fatal(err)
		}
		if len(candles) != 0 {
			t.Fatalf("%s candles=%d, want 0", instID, len(candles))
		}
		if stats.Rejected == 0 {
			t.Fatalf("%s: the misaligned rows must be counted as rejected", instID)
		}
		if warnings == 0 {
			t.Fatalf("%s: the misaligned rows must produce a warning", instID)
		}
	}
}

// TestSyncOnceFailsOnAnUnsupportedCombination proves that a combination the
// source cannot serve fails the run instead of being skipped in silence.
func TestSyncOnceFailsOnAnUnsupportedCombination(t *testing.T) {
	rows := func(instID, bar string) [][]string {
		return [][]string{}
	}
	fake := newFakeEndpoint(t, rows)
	client := testClient(t, fake.server.URL)
	collector := New(Options{Client: client, InstIDs: []string{"BTC-USDT"}, Bars: []string{"1d"}})
	_, err := collector.SyncOnce(context.Background())
	if err == nil {
		t.Fatal("an unsupported combination must fail the sync")
	}
	if !strings.Contains(err.Error(), "unsupported") {
		t.Fatalf("err=%v", err)
	}
}

// TestSameCandleDetectsContentChanges covers the no-op rule of the revision
// semantics.
func TestSameCandleDetectsContentChanges(t *testing.T) {
	quoteVolume := "1250.5"
	base := okx.Candle{
		InstID: "BTC-USDT", Bar: "5m", OpenTime: "2026-12-06T18:20:00Z", State: "closed",
		Open: "100", High: "110", Low: "90", Close: "105", Volume: "12.5", QuoteVolume: &quoteVolume,
	}
	stored := storeCandle(base)
	if !sameCandle(stored, base) {
		t.Fatal("identical content must be a no-op")
	}
	changed := base
	changed.Close = "106"
	if sameCandle(stored, changed) {
		t.Fatal("a changed close must not be a no-op")
	}
	provisional := base
	provisional.State = "provisional"
	if sameCandle(stored, provisional) {
		t.Fatal("a changed state must not be a no-op")
	}
	withoutQuote := base
	withoutQuote.QuoteVolume = nil
	if sameCandle(stored, withoutQuote) {
		t.Fatal("a changed quote volume must not be a no-op")
	}
	missingStored := storeCandle(withoutQuote)
	if !sameCandle(missingStored, withoutQuote) {
		t.Fatal("two rows without a quote volume must be a no-op")
	}
	if sameCandle(missingStored, base) {
		t.Fatal("a row without a quote volume must differ from a row with one")
	}
}

// TestEarliestPicksTheDueBar covers the poll schedule helper.
func TestEarliestPicksTheDueBar(t *testing.T) {
	now := time.Now()
	bar, at, ok := earliest(map[string]time.Time{
		"1h": now.Add(time.Hour),
		"5m": now,
		"4h": now.Add(2 * time.Hour),
	})
	if !ok || bar != "5m" || !at.Equal(now) {
		t.Fatalf("bar=%q at=%v ok=%v", bar, at, ok)
	}
}

// TestOldestTimestampIgnoresBadRows covers the paging cursor helper.
func TestOldestTimestampIgnoresBadRows(t *testing.T) {
	if _, ok := oldestTimestamp([]string{"abc"}); ok {
		t.Fatal("a bad timestamp must be ignored")
	}
	if _, ok := oldestTimestamp(nil); ok {
		t.Fatal("an empty row must be ignored")
	}
	value, ok := oldestTimestamp([]string{"1796581200000"})
	if !ok || value != 1796581200000 {
		t.Fatalf("value=%d ok=%v", value, ok)
	}
}

// TestEndpointContractIsFrozen keeps the endpoint contract visible.
func TestEndpointContractIsFrozen(t *testing.T) {
	if okx.HistoryPath != "/api/v5/market/history-candles" {
		t.Fatalf("history path=%q", okx.HistoryPath)
	}
	if okx.PageLimit != 100 {
		t.Fatalf("page limit=%d", okx.PageLimit)
	}
	query, err := okx.NewQuery("BTC-USDT", "1d", 1796515200000, okx.PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	if query.BarParam != "1Dutc" {
		t.Fatalf("bar param=%q", query.BarParam)
	}
	values := url.Values{}
	values.Set("bar", query.BarParam)
	if values.Get("bar") != "1Dutc" {
		t.Fatalf("bar=%q", values.Get("bar"))
	}
}
