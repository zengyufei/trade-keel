package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/history"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// testNow is the reference instant of the server tests. It is one second
// after the close of the newest candle of the fixtures, so the channel is
// fresh.
var testNow = time.Date(2026, 12, 4, 9, 0, 1, 0, time.UTC)

// fakeStore is the in memory read boundary of the query service.
type fakeStore struct {
	candles      []store.CandleRow
	lastClosed   string
	lastClosedOK bool
	filter       store.CandleFilter
}

// QueryCandles records the filter and answers the prepared rows.
func (f *fakeStore) QueryCandles(ctx context.Context, filter store.CandleFilter) ([]store.CandleRow, error) {
	f.filter = filter
	return f.candles, nil
}

// LatestClosedOpenTime answers the prepared newest closed candle.
func (f *fakeStore) LatestClosedOpenTime(ctx context.Context, exchange, instID, bar string) (string, bool, error) {
	return f.lastClosed, f.lastClosedOK, nil
}

// LatestTask answers an idle channel.
func (f *fakeStore) LatestTask(ctx context.Context, exchange, instID, bar string) (store.TaskSummary, bool, error) {
	return store.TaskSummary{}, false, nil
}

// closedRow builds a stored closed candle.
func closedRow(openTime string) store.CandleRow {
	return store.CandleRow{
		Candle: store.Candle{
			Exchange: "okx",
			InstID:   "BTC-USDT-SWAP",
			Bar:      "1h",
			OpenTime: openTime,
			State:    contract.StateClosed,
			Revision: 1,
			Open:     "100.0",
			High:     "101.0",
			Low:      "99.0",
			Close:    "100.5",
			Volume:   "12.5",
		},
		UpdatedAt: openTime,
	}
}

// newTestServer starts the server on a port the operating system picks, so
// the test never competes with a running service.
func newTestServer(t *testing.T, read history.Store) *httptest.Server {
	t.Helper()
	service := history.NewService(read, func() time.Time { return testNow })
	server := NewServer(service, func() time.Time { return testNow }, nil)
	httpServer := httptest.NewServer(server.Handler())
	t.Cleanup(httpServer.Close)
	return httpServer
}

// query builds a query string of the contract request.
func query(values map[string]string) string {
	pairs := make([]string, 0, len(values))
	for name, value := range values {
		pairs = append(pairs, name+"="+value)
	}
	return strings.Join(pairs, "&")
}

// validQuery returns a complete and valid query string.
func validQuery() string {
	return query(map[string]string{
		"exchange":    "okx",
		"category":    "SWAP",
		"instId":      "BTC-USDT-SWAP",
		"bar":         "1h",
		"start":       "2026-12-04T06:00:00Z",
		"end":         "2026-12-04T09:00:00Z",
		"only_closed": "true",
	})
}

// get performs one request against the server.
func get(t *testing.T, server *httptest.Server, path string, headers map[string]string) *http.Response {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, server.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response, err := server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = response.Body.Close() })
	return response
}

func TestHistoryQueryAnswersTheContractEnvelope(t *testing.T) {
	read := &fakeStore{
		candles: []store.CandleRow{
			closedRow("2026-12-04T06:00:00Z"),
			closedRow("2026-12-04T07:00:00Z"),
			closedRow("2026-12-04T08:00:00Z"),
		},
		lastClosed:   "2026-12-04T08:00:00Z",
		lastClosedOK: true,
	}
	server := newTestServer(t, read)
	response := get(t, server, KlinesPath+"?"+validQuery(), map[string]string{contract.VersionHeader: contract.Version})
	if response.StatusCode != contract.StatusOK {
		t.Fatalf("the status is %d", response.StatusCode)
	}
	if response.Header.Get(contract.VersionHeader) != contract.Version {
		t.Fatalf("the version header is %q", response.Header.Get(contract.VersionHeader))
	}
	if contentType := response.Header.Get("Content-Type"); contentType != "application/json" {
		t.Fatalf("the content type is %q", contentType)
	}
	var payload contract.Response
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if payload.ContractVersion != contract.Version {
		t.Fatalf("the payload states %q", payload.ContractVersion)
	}
	if len(payload.Candles) != 3 {
		t.Fatalf("the payload carries %d candles", len(payload.Candles))
	}
	if payload.Coverage.CoveredRatio != 1 || len(payload.Coverage.Gaps) != 0 {
		t.Fatalf("the coverage is %+v", payload.Coverage)
	}
	if payload.Freshness.Health != contract.HealthHealthy {
		t.Fatalf("the health is %q", payload.Freshness.Health)
	}
	if payload.Query.InstID != "BTC-USDT-SWAP" || payload.Query.Bar != "1h" {
		t.Fatalf("the query echo is %+v", payload.Query)
	}
	if !strings.HasPrefix(payload.RequestID, "req-") {
		t.Fatalf("the request id is %q", payload.RequestID)
	}
}

func TestHistoryQueryFiltersByTheRequestedWindow(t *testing.T) {
	read := &fakeStore{lastClosed: "2026-12-04T08:00:00Z", lastClosedOK: true}
	server := newTestServer(t, read)
	request := query(map[string]string{
		"exchange":    "okx",
		"category":    "SPOT",
		"instId":      "ETH-USDT",
		"bar":         "5m",
		"start":       "2026-12-04T06:00:00Z",
		"end":         "2026-12-04T06:30:00Z",
		"only_closed": "false",
	})
	response := get(t, server, KlinesPath+"?"+request, nil)
	if response.StatusCode != contract.StatusOK {
		t.Fatalf("the status is %d", response.StatusCode)
	}
	if read.filter.InstID != "ETH-USDT" || read.filter.Bar != "5m" || read.filter.Exchange != "okx" {
		t.Fatalf("the store received %+v", read.filter)
	}
	if read.filter.OnlyClosed {
		t.Fatal("the query must read every candle")
	}
	if read.filter.Start != "2026-12-04T06:00:00Z" || read.filter.End != "2026-12-04T06:30:00Z" {
		t.Fatalf("the store received the window %+v", read.filter)
	}
}

func TestHistoryQueryAnswersAnEmptyRange(t *testing.T) {
	read := &fakeStore{lastClosed: "2026-12-04T08:00:00Z", lastClosedOK: true}
	server := newTestServer(t, read)
	response := get(t, server, KlinesPath+"?"+validQuery(), nil)
	if response.StatusCode != contract.StatusOK {
		t.Fatalf("the status is %d", response.StatusCode)
	}
	var payload contract.Response
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Candles) != 0 {
		t.Fatalf("the payload carries %d candles", len(payload.Candles))
	}
	if payload.Coverage.CoveredRatio != 0 {
		t.Fatalf("the covered ratio is %v", payload.Coverage.CoveredRatio)
	}
	if len(payload.Coverage.Gaps) != 1 {
		t.Fatalf("the payload carries %d gaps", len(payload.Coverage.Gaps))
	}
	if payload.Coverage.Gaps[0].From != "2026-12-04T06:00:00Z" || payload.Coverage.Gaps[0].To != "2026-12-04T09:00:00Z" {
		t.Fatalf("the gap is %+v", payload.Coverage.Gaps[0])
	}
}

func TestHistoryQueryReportsTheMissingInterval(t *testing.T) {
	read := &fakeStore{
		candles:      []store.CandleRow{closedRow("2026-12-04T06:00:00Z"), closedRow("2026-12-04T08:00:00Z")},
		lastClosed:   "2026-12-04T08:00:00Z",
		lastClosedOK: true,
	}
	server := newTestServer(t, read)
	response := get(t, server, KlinesPath+"?"+validQuery(), nil)
	if response.StatusCode != contract.StatusOK {
		t.Fatalf("the status is %d", response.StatusCode)
	}
	var payload contract.Response
	if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Coverage.Gaps) != 1 {
		t.Fatalf("the payload carries %d gaps", len(payload.Coverage.Gaps))
	}
	if payload.Coverage.Gaps[0].From != "2026-12-04T07:00:00Z" {
		t.Fatalf("the gap is %+v", payload.Coverage.Gaps[0])
	}
}

func TestHistoryQueryRefusesTheInvalidRequests(t *testing.T) {
	cases := []struct {
		name   string
		query  string
		status int
		code   string
	}{
		{name: "unknown bar", query: "exchange=okx&category=SWAP&instId=BTC-USDT-SWAP&bar=1H&start=2026-12-04T06:00:00Z&end=2026-12-04T09:00:00Z", status: 400, code: contract.CodeUnsupportedBar},
		{name: "empty range", query: "exchange=okx&category=SWAP&instId=BTC-USDT-SWAP&bar=1h&start=2026-12-04T09:00:00Z&end=2026-12-04T09:00:00Z", status: 400, code: contract.CodeInvalidTimeRange},
		{name: "missing field", query: "exchange=okx&category=SWAP&bar=1h&start=2026-12-04T06:00:00Z&end=2026-12-04T09:00:00Z", status: 400, code: contract.CodeInvalidRequest},
		{name: "unknown instrument", query: "exchange=okx&category=SWAP&instId=DOGE-USDT&bar=1h&start=2026-12-04T06:00:00Z&end=2026-12-04T09:00:00Z", status: 404, code: contract.CodeInstrumentNotFound},
		{name: "category mismatch", query: "exchange=okx&category=SWAP&instId=BTC-USDT&bar=1h&start=2026-12-04T06:00:00Z&end=2026-12-04T09:00:00Z", status: 400, code: contract.CodeInstrumentCategoryMismatch},
		{name: "range above the limit", query: "exchange=okx&category=SWAP&instId=BTC-USDT-SWAP&bar=1h&start=2026-12-04T06:00:00Z&end=2026-12-04T09:00:00Z&limit=2", status: 400, code: contract.CodeRangeTooLarge},
		{name: "limit above the maximum", query: "exchange=okx&category=SWAP&instId=BTC-USDT-SWAP&bar=1h&start=2026-12-04T06:00:00Z&end=2026-12-04T09:00:00Z&limit=5001", status: 400, code: contract.CodeInvalidRequest},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			server := newTestServer(t, &fakeStore{})
			response := get(t, server, KlinesPath+"?"+testCase.query, nil)
			if response.StatusCode != testCase.status {
				t.Fatalf("the status is %d, want %d", response.StatusCode, testCase.status)
			}
			var payload contract.ErrorResponse
			if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
				t.Fatal(err)
			}
			if payload.Error.Code != testCase.code {
				t.Fatalf("the code is %q, want %q", payload.Error.Code, testCase.code)
			}
			if payload.ContractVersion != contract.Version {
				t.Fatalf("the error envelope states %q", payload.ContractVersion)
			}
			if payload.Error.Message == "" || strings.Contains(payload.Error.Message, "SELECT") {
				t.Fatalf("the message is %q", payload.Error.Message)
			}
		})
	}
}

func TestHistoryQueryRefusesAnIncompatibleContractVersion(t *testing.T) {
	server := newTestServer(t, &fakeStore{})
	for _, version := range []string{"kline.contract/v2", "kline.contract/garbage", "other/v1"} {
		response := get(t, server, KlinesPath+"?"+validQuery(), map[string]string{contract.VersionHeader: version})
		if response.StatusCode != contract.StatusConflict {
			t.Fatalf("version %q got the status %d", version, response.StatusCode)
		}
		var payload contract.ErrorResponse
		if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Error.Code != contract.CodeContractVersionUnsupported {
			t.Fatalf("version %q got the code %q", version, payload.Error.Code)
		}
	}
}

func TestHistoryQueryRefusesAnUnknownPathAndAWrongMethod(t *testing.T) {
	server := newTestServer(t, &fakeStore{})
	response := get(t, server, "/api/v1/other", nil)
	if response.StatusCode != contract.StatusNotFound {
		t.Fatalf("the status of an unknown path is %d", response.StatusCode)
	}
	request, err := http.NewRequest(http.MethodPost, server.URL+KlinesPath+"?"+validQuery(), nil)
	if err != nil {
		t.Fatal(err)
	}
	posted, err := server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer posted.Body.Close()
	if posted.StatusCode != contract.StatusMethodNotAllowed {
		t.Fatalf("the status of a wrong method is %d", posted.StatusCode)
	}
}
