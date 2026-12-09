package contract

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// repoFile finds a file of the repository. The contract package is tested
// against the frozen schema of the contract directory, so the test walks up
// until it finds the file instead of hard coding a depth.
func repoFile(t *testing.T, parts ...string) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		candidate := filepath.Join(append([]string{dir}, parts...)...)
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("%s was not found above the working directory", filepath.Join(parts...))
		}
		dir = parent
	}
}

// frozenSchema reads the machine readable copy of the frozen contract
// schema.
func frozenSchema(t *testing.T) map[string]any {
	t.Helper()
	data, err := os.ReadFile(repoFile(t, "contracts", "kline", "v0.1", "schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var schema map[string]any
	if err := json.Unmarshal(data, &schema); err != nil {
		t.Fatal(err)
	}
	return schema
}

// schemaProperties returns the property names of one schema node.
func schemaProperties(t *testing.T, node any) []string {
	t.Helper()
	object, ok := node.(map[string]any)
	if !ok {
		t.Fatalf("schema node is %T", node)
	}
	properties, ok := object["properties"].(map[string]any)
	if !ok {
		t.Fatalf("schema node has no properties: %v", object)
	}
	names := make([]string, 0, len(properties))
	for name := range properties {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// jsonKeys returns the keys of a decoded JSON object.
func jsonKeys(t *testing.T, data []byte) []string {
	t.Helper()
	var object map[string]any
	if err := json.Unmarshal(data, &object); err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(object))
	for name := range object {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// assertSameNames fails when two name lists differ.
func assertSameNames(t *testing.T, path string, got, want []string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s carries %v, the frozen schema carries %v", path, got, want)
	}
	for index := range got {
		if got[index] != want[index] {
			t.Fatalf("%s carries %v, the frozen schema carries %v", path, got, want)
		}
	}
}

func TestResponseEnvelopeCarriesExactlyTheFrozenFields(t *testing.T) {
	schema := frozenSchema(t)
	quoteVolume := "170332112.9"
	tradeCount := int64(41221)
	response := Response{
		ContractVersion: Version,
		RequestID:       "req-20261204-0001",
		GeneratedAt:     "2026-12-04T09:05:12Z",
		Query: Query{
			Exchange:   ExchangeOkx,
			Category:   CategorySwap,
			InstID:     "BTC-USDT-SWAP",
			Bar:        Bar1h,
			Start:      "2026-12-04T06:00:00Z",
			End:        "2026-12-04T09:00:00Z",
			OnlyClosed: true,
		},
		Coverage: Coverage{
			RequestedStart: "2026-12-04T06:00:00Z",
			RequestedEnd:   "2026-12-04T09:00:00Z",
			CoveredRatio:   1,
			Gaps:           []Gap{},
		},
		Freshness: Freshness{
			LastClosedOpenTime: stringPointer("2026-12-04T08:00:00Z"),
			DataAgeMS:          int64Pointer(1200),
			Health:             HealthHealthy,
		},
		Backfill: Backfill{State: BackfillIdle},
		Candles: []Candle{{
			OpenTime:    "2026-12-04T07:00:00Z",
			CloseTime:   "2026-12-04T08:00:00Z",
			Open:        "93120.5",
			High:        "93580.0",
			Low:         "92980.0",
			Close:       "93450.0",
			Volume:      "1823.44",
			QuoteVolume: &quoteVolume,
			TradeCount:  &tradeCount,
			State:       StateClosed,
			Revision:    1,
			UpdatedAt:   "2026-12-04T08:00:08Z",
		}},
	}
	data, err := MarshalResponse(response)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	assertSameNames(t, "$", jsonKeys(t, data), schemaProperties(t, schema))

	properties := schema["properties"].(map[string]any)
	query, err := json.Marshal(response.Query)
	if err != nil {
		t.Fatal(err)
	}
	assertSameNames(t, "$.query", jsonKeys(t, query), schemaProperties(t, properties["query"]))

	coverage, err := json.Marshal(response.Coverage)
	if err != nil {
		t.Fatal(err)
	}
	assertSameNames(t, "$.coverage", jsonKeys(t, coverage), schemaProperties(t, properties["coverage"]))

	freshness, err := json.Marshal(response.Freshness)
	if err != nil {
		t.Fatal(err)
	}
	assertSameNames(t, "$.freshness", jsonKeys(t, freshness), schemaProperties(t, properties["freshness"]))

	backfill, err := json.Marshal(response.Backfill)
	if err != nil {
		t.Fatal(err)
	}
	assertSameNames(t, "$.backfill", jsonKeys(t, backfill), schemaProperties(t, properties["backfill"]))

	candle, err := json.Marshal(response.Candles[0])
	if err != nil {
		t.Fatal(err)
	}
	candleSchema := properties["candles"].(map[string]any)["items"]
	assertSameNames(t, "$.candles[]", jsonKeys(t, candle), schemaProperties(t, candleSchema))
}

func TestEmptyCandlesAndGapsAreArraysAndNeverNull(t *testing.T) {
	data, err := MarshalResponse(Response{ContractVersion: Version})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"candles":[]`) {
		t.Fatalf("the candles array is not empty: %s", data)
	}
	if !strings.Contains(string(data), `"gaps":[]`) {
		t.Fatalf("the gaps array is not empty: %s", data)
	}
}

func TestErrorEnvelopeCarriesTheStableCodeAndAFixedMessage(t *testing.T) {
	for _, code := range []string{
		CodeUnsupportedBar,
		CodeInvalidTimeRange,
		CodeInvalidRequest,
		CodeContractVersionUnsupported,
		CodeRangeTooLarge,
		CodeInstrumentNotFound,
		CodeInstrumentCategoryMismatch,
	} {
		apiErr := contractErrorFor(code)
		if apiErr.Message == "" {
			t.Fatalf("code %s has no message", code)
		}
		for _, forbidden := range []string{"select", "insert", "/users", "password", "postgres://", "stack"} {
			if strings.Contains(strings.ToLower(apiErr.Message), forbidden) {
				t.Fatalf("the message of %s discloses %q: %s", code, forbidden, apiErr.Message)
			}
		}
		envelope := apiErr.Envelope("req-20261207-0001", "2026-12-07T00:00:05Z")
		data, err := MarshalError(envelope)
		if err != nil {
			t.Fatal(err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(data, &decoded); err != nil {
			t.Fatal(err)
		}
		if len(decoded) != 4 {
			t.Fatalf("the error envelope carries %d fields: %s", len(decoded), data)
		}
		body, ok := decoded["error"].(map[string]any)
		if !ok || body["code"] != code {
			t.Fatalf("the error body is %v", decoded["error"])
		}
	}
}

// contractErrorFor builds the error of a code with its own status.
func contractErrorFor(code string) *APIError {
	switch code {
	case CodeContractVersionUnsupported:
		return Conflict(code)
	case CodeInstrumentNotFound:
		return NotFound(code)
	default:
		return BadRequest(code)
	}
}

func stringPointer(value string) *string { return &value }

func int64Pointer(value int64) *int64 { return &value }
