package history

import (
	"net/url"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
)

// testNow is the reference instant of the request tests.
var testNow = time.Date(2026, 12, 4, 9, 5, 0, 0, time.UTC)

// validValues returns a complete and valid query.
func validValues() url.Values {
	return url.Values{
		"exchange":    {"okx"},
		"category":    {"SWAP"},
		"instId":      {"BTC-USDT-SWAP"},
		"bar":         {"1h"},
		"start":       {"2026-12-04T06:00:00Z"},
		"end":         {"2026-12-04T09:00:00Z"},
		"only_closed": {"true"},
	}
}

func TestParseRequestAcceptsACompleteRequest(t *testing.T) {
	request, apiErr := ParseRequest(validValues(), testNow)
	if apiErr != nil {
		t.Fatalf("the request was refused: %v", apiErr)
	}
	if request.Exchange != "okx" || request.Category != "SWAP" || request.InstID != "BTC-USDT-SWAP" || request.Bar != "1h" {
		t.Fatalf("the request carries %+v", request)
	}
	if !request.OnlyClosed {
		t.Fatal("the request must only read closed candles")
	}
	if request.Limit != DefaultLimit {
		t.Fatalf("the default limit is %d", request.Limit)
	}
	if request.Start.Format(timeLayout) != "2026-12-04T06:00:00Z" || request.End.Format(timeLayout) != "2026-12-04T09:00:00Z" {
		t.Fatalf("the request carries %s..%s", request.Start, request.End)
	}
}

func TestParseRequestRefusesEveryInvalidParameter(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(url.Values)
		status int
		code   string
	}{
		{name: "unknown parameter", mutate: func(v url.Values) { v.Set("symbol", "BTC-USDT") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "duplicated parameter", mutate: func(v url.Values) { v.Add("bar", "5m") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "missing exchange", mutate: func(v url.Values) { v.Del("exchange") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "missing category", mutate: func(v url.Values) { v.Del("category") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "missing instId", mutate: func(v url.Values) { v.Del("instId") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "missing bar", mutate: func(v url.Values) { v.Del("bar") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "missing start", mutate: func(v url.Values) { v.Del("start") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "missing end", mutate: func(v url.Values) { v.Del("end") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "empty instId", mutate: func(v url.Values) { v.Set("instId", "") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "unknown exchange", mutate: func(v url.Values) { v.Set("exchange", "binance") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "unknown category", mutate: func(v url.Values) { v.Set("category", "FUTURES") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "uppercase bar", mutate: func(v url.Values) { v.Set("bar", "1H") }, status: 400, code: contract.CodeUnsupportedBar},
		{name: "unknown bar", mutate: func(v url.Values) { v.Set("bar", "60m") }, status: 400, code: contract.CodeUnsupportedBar},
		{name: "unknown instrument", mutate: func(v url.Values) { v.Set("instId", "DOGE-USDT") }, status: 404, code: contract.CodeInstrumentNotFound},
		{name: "category mismatch", mutate: func(v url.Values) { v.Set("category", "SPOT") }, status: 400, code: contract.CodeInstrumentCategoryMismatch},
		{name: "start with an offset", mutate: func(v url.Values) { v.Set("start", "2026-12-04T14:00:00+08:00") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "start with milliseconds", mutate: func(v url.Values) { v.Set("start", "2026-12-04T06:00:00.500Z") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "start that is not a time", mutate: func(v url.Values) { v.Set("start", "yesterday") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "end that is not a time", mutate: func(v url.Values) { v.Set("end", "2026-12-04") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "empty range", mutate: func(v url.Values) { v.Set("end", "2026-12-04T06:00:00Z") }, status: 400, code: contract.CodeInvalidTimeRange},
		{name: "reversed range", mutate: func(v url.Values) { v.Set("end", "2026-12-04T05:00:00Z") }, status: 400, code: contract.CodeInvalidTimeRange},
		{name: "range in the future", mutate: func(v url.Values) { v.Set("end", "2026-12-05T09:00:00Z") }, status: 400, code: contract.CodeInvalidTimeRange},
		{name: "only_closed that is not a boolean", mutate: func(v url.Values) { v.Set("only_closed", "1") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "limit that is not a number", mutate: func(v url.Values) { v.Set("limit", "many") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "limit below the range", mutate: func(v url.Values) { v.Set("limit", "0") }, status: 400, code: contract.CodeInvalidRequest},
		{name: "limit above the range", mutate: func(v url.Values) { v.Set("limit", "5001") }, status: 400, code: contract.CodeInvalidRequest},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			values := validValues()
			testCase.mutate(values)
			request, apiErr := ParseRequest(values, testNow)
			if apiErr == nil {
				t.Fatalf("the request was accepted: %+v", request)
			}
			if apiErr.Code != testCase.code {
				t.Fatalf("the code is %q, want %q", apiErr.Code, testCase.code)
			}
			if apiErr.Status != testCase.status {
				t.Fatalf("the status is %d, want %d", apiErr.Status, testCase.status)
			}
		})
	}
}

func TestParseRequestReadsTheOptionalParameters(t *testing.T) {
	values := validValues()
	values.Set("only_closed", "false")
	values.Set("limit", "12")
	request, apiErr := ParseRequest(values, testNow)
	if apiErr != nil {
		t.Fatalf("the request was refused: %v", apiErr)
	}
	if request.OnlyClosed {
		t.Fatal("the request must read every candle")
	}
	if request.Limit != 12 {
		t.Fatalf("the limit is %d", request.Limit)
	}
}

func TestEchoCarriesTheSevenContractFields(t *testing.T) {
	request, apiErr := ParseRequest(validValues(), testNow)
	if apiErr != nil {
		t.Fatal(apiErr)
	}
	echo := request.Echo()
	if echo.Exchange != "okx" || echo.Category != "SWAP" || echo.InstID != "BTC-USDT-SWAP" ||
		echo.Bar != "1h" || echo.Start != "2026-12-04T06:00:00Z" || echo.End != "2026-12-04T09:00:00Z" || !echo.OnlyClosed {
		t.Fatalf("the echo carries %+v", echo)
	}
}
