package okx

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"
)

// fakeServer records the requests it served.
type fakeServer struct {
	server   *httptest.Server
	mu       sync.Mutex
	requests []url.Values
}

// newFakeServer starts a fake OKX endpoint.
func newFakeServer(t *testing.T, handler func(url.Values) (int, [][]string)) *fakeServer {
	t.Helper()
	fake := &fakeServer{}
	fake.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		query := request.URL.Query()
		fake.mu.Lock()
		fake.requests = append(fake.requests, query)
		fake.mu.Unlock()
		status, rows := handler(query)
		writer.Header().Set("Content-Type", "application/json")
		writer.WriteHeader(status)
		_ = json.NewEncoder(writer).Encode(map[string]any{"code": "0", "msg": "", "data": rows})
	}))
	t.Cleanup(fake.server.Close)
	return fake
}

// count returns the number of served requests.
func (f *fakeServer) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.requests)
}

// query returns the nth served request.
func (f *fakeServer) query(index int) url.Values {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.requests[index]
}

// testClient builds a client against the fake endpoint.
func testClient(t *testing.T, baseURL string, clock Clock, attempts int) *Client {
	t.Helper()
	client, err := NewClient(ClientConfig{
		RestBaseURL:       baseURL,
		RequestTimeout:    5 * time.Second,
		RequestsPerSecond: 10,
		Clock:             clock,
		MaxAttempts:       attempts,
	})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestHistoryCandlesSendsTheFrozenParameters(t *testing.T) {
	fake := newFakeServer(t, func(query url.Values) (int, [][]string) {
		return http.StatusOK, [][]string{{"1796581200000", "100", "110", "90", "105", "12.5", "12.5", "1250.5", "1"}}
	})
	client := testClient(t, fake.server.URL, newFakeClock(), 1)
	query, err := NewQuery("BTC-USDT", "5m", 0, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := client.HistoryCandles(context.Background(), query)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || len(rows[0]) != 9 {
		t.Fatalf("rows=%v", rows)
	}
	served := fake.query(0)
	if served.Get("instId") != "BTC-USDT" {
		t.Fatalf("instId=%q", served.Get("instId"))
	}
	if served.Get("bar") != "5m" {
		t.Fatalf("bar=%q", served.Get("bar"))
	}
	if served.Get("limit") != "100" {
		t.Fatalf("limit=%q", served.Get("limit"))
	}
	if served.Get("after") != "" {
		t.Fatalf("after=%q must be absent on the first page", served.Get("after"))
	}
}

func TestHistoryCandlesUsesTheDailyUtcParameter(t *testing.T) {
	fake := newFakeServer(t, func(query url.Values) (int, [][]string) {
		return http.StatusOK, [][]string{{"1796515200000", "100", "110", "90", "105", "12.5", "12.5", "1250.5", "1"}}
	})
	client := testClient(t, fake.server.URL, newFakeClock(), 1)
	query, err := NewQuery("BTC-USDT", "1d", 0, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	if query.BarParam != "1Dutc" {
		t.Fatalf("bar param=%q", query.BarParam)
	}
	if _, err := client.HistoryCandles(context.Background(), query); err != nil {
		t.Fatal(err)
	}
	if served := fake.query(0); served.Get("bar") != "1Dutc" {
		t.Fatalf("bar=%q", served.Get("bar"))
	}
}

// TestHistoryCandlesRefusesTheDailyParameter is the negative sample required
// by #125: a request that carries 1D is refused before any request is sent.
func TestHistoryCandlesRefusesTheDailyParameter(t *testing.T) {
	fake := newFakeServer(t, func(query url.Values) (int, [][]string) {
		return http.StatusOK, [][]string{}
	})
	client := testClient(t, fake.server.URL, newFakeClock(), 1)
	_, err := client.HistoryCandles(context.Background(), Query{InstID: "BTC-USDT", BarParam: "1D", Limit: PageLimit})
	if err == nil {
		t.Fatal("a 1D request must be refused")
	}
	if fake.count() != 0 {
		t.Fatalf("the refused request reached the server %d times", fake.count())
	}
}

func TestHistoryCandlesPagesWithAfter(t *testing.T) {
	fake := newFakeServer(t, func(query url.Values) (int, [][]string) {
		after := query.Get("after")
		if after == "" {
			return http.StatusOK, [][]string{
				{"1796581200000", "100", "110", "90", "105", "12.5", "12.5", "1250.5", "1"},
				{"1796580900000", "100", "110", "90", "105", "12.5", "12.5", "1250.5", "1"},
			}
		}
		return http.StatusOK, [][]string{
			{"1796580600000", "100", "110", "90", "105", "12.5", "12.5", "1250.5", "1"},
		}
	})
	client := testClient(t, fake.server.URL, newFakeClock(), 1)
	first, err := NewQuery("BTC-USDT", "5m", 0, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.HistoryCandles(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	second, err := NewQuery("BTC-USDT", "5m", 1796580900000, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.HistoryCandles(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	if fake.count() != 2 {
		t.Fatalf("requests=%d", fake.count())
	}
	if served := fake.query(1); served.Get("after") != "1796580900000" {
		t.Fatalf("after=%q", served.Get("after"))
	}
}

func TestHistoryCandlesReportsAnExchangeRejection(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		_, _ = writer.Write([]byte(`{"code":"51001","data":[],"msg":"Instrument ID does not exist."}`))
	}))
	defer server.Close()
	client := testClient(t, server.URL, newFakeClock(), 1)
	query, err := NewQuery("NOPE-USDT", "5m", 0, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.HistoryCandles(context.Background(), query)
	if err == nil {
		t.Fatal("expected an exchange rejection")
	}
	okxErr, ok := err.(*Error)
	if !ok || okxErr.Category != CategoryExchangeRejected {
		t.Fatalf("err=%v", err)
	}
}

func TestHistoryCandlesTimesOut(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		time.Sleep(300 * time.Millisecond)
		_, _ = writer.Write([]byte(`{"code":"0","data":[]}`))
	}))
	defer server.Close()
	client, err := NewClient(ClientConfig{
		RestBaseURL:       server.URL,
		RequestTimeout:    40 * time.Millisecond,
		RequestsPerSecond: 10,
		Clock:             newFakeClock(),
		MaxAttempts:       1,
	})
	if err != nil {
		t.Fatal(err)
	}
	query, err := NewQuery("BTC-USDT", "5m", 0, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.HistoryCandles(context.Background(), query)
	if err == nil {
		t.Fatal("expected a timeout")
	}
	okxErr, ok := err.(*Error)
	if !ok || okxErr.Category != CategoryTimeout {
		t.Fatalf("err=%v", err)
	}
}

func TestHistoryCandlesRetriesWithoutProxy(t *testing.T) {
	var attempts int
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		attempts++
		if attempts < 3 {
			writer.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = writer.Write([]byte(`{"code":"0","data":[["1796581200000","100","110","90","105","12.5","12.5","1250.5","1"]]}`))
	}))
	defer server.Close()
	clock := newFakeClock()
	client, err := NewClient(ClientConfig{
		RestBaseURL:       server.URL,
		RequestTimeout:    5 * time.Second,
		RequestsPerSecond: 10,
		Clock:             clock,
		Backoff:           10 * time.Millisecond,
		MaxAttempts:       4,
	})
	if err != nil {
		t.Fatal(err)
	}
	query, err := NewQuery("BTC-USDT", "5m", 0, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := client.HistoryCandles(context.Background(), query)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows=%v", rows)
	}
	if attempts != 3 {
		t.Fatalf("attempts=%d", attempts)
	}
	if len(clock.backoffs) != 2 || clock.backoffs[0] != 10*time.Millisecond || clock.backoffs[1] != 20*time.Millisecond {
		t.Fatalf("backoff=%v", clock.backoffs)
	}
}

func TestHistoryCandlesGivesUpAfterTheRetryBudget(t *testing.T) {
	var attempts int
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		attempts++
		writer.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer server.Close()
	clock := newFakeClock()
	client, err := NewClient(ClientConfig{
		RestBaseURL:       server.URL,
		RequestTimeout:    5 * time.Second,
		RequestsPerSecond: 10,
		Clock:             clock,
		Backoff:           10 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	query, err := NewQuery("BTC-USDT", "5m", 0, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.HistoryCandles(context.Background(), query); err == nil {
		t.Fatal("expected the request to fail")
	}
	if attempts != 4 {
		t.Fatalf("attempts=%d, want 1 initial plus 3 backoffs", attempts)
	}
	if len(clock.backoffs) != 3 {
		t.Fatalf("backoffs=%v", clock.backoffs)
	}
	if clock.backoffs[2] != 40*time.Millisecond {
		t.Fatalf("the third backoff must double again: %v", clock.backoffs)
	}
}

// TestRateLimitIsGlobal proves that every instrument and bar shares one
// quota instead of one quota per combination.
func TestRateLimitIsGlobal(t *testing.T) {
	fake := newFakeServer(t, func(query url.Values) (int, [][]string) {
		return http.StatusOK, [][]string{{"1796581200000", "100", "110", "90", "105", "12.5", "12.5", "1250.5", "1"}}
	})
	clock := newFakeClock()
	client, err := NewClient(ClientConfig{
		RestBaseURL:       fake.server.URL,
		RequestTimeout:    5 * time.Second,
		RequestsPerSecond: 2,
		Clock:             clock,
		MaxAttempts:       1,
	})
	if err != nil {
		t.Fatal(err)
	}
	combinations := [][2]string{
		{"BTC-USDT", "5m"}, {"BTC-USDT", "1h"}, {"ETH-USDT", "5m"}, {"ETH-USDT", "1h"},
	}
	for _, combination := range combinations {
		query, err := NewQuery(combination[0], combination[1], 0, PageLimit)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := client.HistoryCandles(context.Background(), query); err != nil {
			t.Fatal(err)
		}
	}
	if fake.count() != 4 {
		t.Fatalf("requests=%d", fake.count())
	}
	if len(clock.sleeps) != 3 {
		t.Fatalf("sleeps=%v", clock.sleeps)
	}
	for index, sleep := range clock.sleeps {
		if sleep != 500*time.Millisecond {
			t.Fatalf("sleep %d=%v, want 500ms", index, sleep)
		}
	}
}

func TestHistoryCandlesRefusesABadPageLimit(t *testing.T) {
	fake := newFakeServer(t, func(query url.Values) (int, [][]string) {
		return http.StatusOK, [][]string{}
	})
	client := testClient(t, fake.server.URL, newFakeClock(), 1)
	if _, err := client.HistoryCandles(context.Background(), Query{InstID: "BTC-USDT", BarParam: "5m", Limit: 101}); err == nil {
		t.Fatal("a page limit above 100 must be refused")
	}
	if fake.count() != 0 {
		t.Fatalf("the refused request reached the server %d times", fake.count())
	}
}

func TestRequestCountTracksTheIssuedRequests(t *testing.T) {
	fake := newFakeServer(t, func(query url.Values) (int, [][]string) {
		return http.StatusOK, [][]string{}
	})
	client := testClient(t, fake.server.URL, newFakeClock(), 1)
	query, err := NewQuery("BTC-USDT", "5m", 0, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	for index := 0; index < 3; index++ {
		if _, err := client.HistoryCandles(context.Background(), query); err != nil {
			t.Fatal(err)
		}
	}
	if client.RequestCount() != 3 {
		t.Fatalf("request count=%d", client.RequestCount())
	}
}
