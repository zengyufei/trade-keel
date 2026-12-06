package okx

import (
	"strings"
	"testing"
)

// Fixed timestamps used across the normalization cases.
const (
	ts5m      = "1796581200000" // 2026-12-06T18:20:00Z
	ts1h      = "1796580000000" // 2026-12-06T18:00:00Z
	ts4h      = "1796572800000" // 2026-12-06T16:00:00Z
	ts1dUTC   = "1796515200000" // 2026-12-06T00:00:00Z
	ts1dPlus8 = "1796572800000" // 2026-12-06T16:00:00Z, the OKX 1D grid
)

func row(ts, open, high, low, close, volume, quote, confirm string) []string {
	return []string{ts, open, high, low, close, volume, volume, quote, confirm}
}

func TestNormalizeAcceptsAlignedRows(t *testing.T) {
	cases := []struct {
		name  string
		bar   string
		ts    string
		want  string
		state string
	}{
		{"5m", "5m", ts5m, "2026-12-06T18:20:00Z", "closed"},
		{"1h", "1h", ts1h, "2026-12-06T18:00:00Z", "closed"},
		{"4h", "4h", ts4h, "2026-12-06T16:00:00Z", "closed"},
		{"1d", "1d", ts1dUTC, "2026-12-06T00:00:00Z", "closed"},
		{"1d-provisional", "1d", ts1dUTC, "2026-12-06T00:00:00Z", "provisional"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			confirm := "1"
			if tc.state == "provisional" {
				confirm = "0"
			}
			candle, err := Normalize("BTC-USDT", tc.bar, row(tc.ts, "100", "110", "90", "105", "12.5", "1250.5", confirm))
			if err != nil {
				t.Fatalf("unexpected rejection: %v", err)
			}
			if candle.OpenTime != tc.want {
				t.Fatalf("open_time=%q, want %q", candle.OpenTime, tc.want)
			}
			if candle.State != tc.state {
				t.Fatalf("state=%q, want %q", candle.State, tc.state)
			}
			if candle.Bar != tc.bar || candle.InstID != "BTC-USDT" {
				t.Fatalf("candle=%+v", candle)
			}
			if candle.QuoteVolume != "1250.5" {
				t.Fatalf("quote_volume=%q", candle.QuoteVolume)
			}
		})
	}
}

// TestNormalizeRefusesTheOneDayPlusEightGrid is the negative sample of the
// #125 ruling: a row on the OKX 1D grid must be rejected by the validation
// layer, never shifted into a UTC day.
func TestNormalizeRefusesTheOneDayPlusEightGrid(t *testing.T) {
	_, err := Normalize("BTC-USDT", "1d", row(ts1dPlus8, "100", "110", "90", "105", "12.5", "1250.5", "1"))
	if err == nil {
		t.Fatal("a 16:00 UTC daily row must be rejected")
	}
	reject, ok := err.(*RejectError)
	if !ok {
		t.Fatalf("expected a reject error, got %T", err)
	}
	if !strings.Contains(reject.Reason, "aligned") {
		t.Fatalf("the reason must name the alignment rule: %q", reject.Reason)
	}
	if strings.Contains(reject.Reason, "shift") || strings.Contains(reject.Reason, "bucket") {
		t.Fatalf("the rejection must not suggest a re-bucketing: %q", reject.Reason)
	}
}

func TestNormalizeRejectsMalformedRows(t *testing.T) {
	cases := []struct {
		name string
		row  []string
		want string
	}{
		{"too few fields", []string{ts5m, "100"}, "fields"},
		{"too many fields", row(ts5m, "100", "110", "90", "105", "12.5", "1250.5", "1")[:8], "fields"},
		{"timestamp not a number", row("abc", "100", "110", "90", "105", "12.5", "1250.5", "1"), "timestamp"},
		{"timestamp with a sign", row("+"+ts5m, "100", "110", "90", "105", "12.5", "1250.5", "1"), "timestamp"},
		{"misaligned 5m", row("1796581200001", "100", "110", "90", "105", "12.5", "1250.5", "1"), "aligned"},
		{"misaligned 1h", row("1796580000001", "100", "110", "90", "105", "12.5", "1250.5", "1"), "aligned"},
		{"misaligned 4h", row("1796572800001", "100", "110", "90", "105", "12.5", "1250.5", "1"), "aligned"},
		{"open is not a decimal", row(ts5m, "1e3", "110", "90", "105", "12.5", "1250.5", "1"), "not a decimal"},
		{"open is negative", row(ts5m, "-1", "110", "90", "105", "12.5", "1250.5", "1"), "non-negative"},
		{"open is NaN", row(ts5m, "NaN", "110", "90", "105", "12.5", "1250.5", "1"), "not a decimal"},
		{"open is Inf", row(ts5m, "Inf", "110", "90", "105", "12.5", "1250.5", "1"), "not a decimal"},
		{"open has no fraction digits", row(ts5m, "1.", "110", "90", "105", "12.5", "1250.5", "1"), "not a decimal"},
		{"low above high", row(ts5m, "100", "90", "120", "105", "12.5", "1250.5", "1"), "low"},
		{"open below low", row(ts5m, "80", "110", "90", "105", "12.5", "1250.5", "1"), "open"},
		{"open above high", row(ts5m, "120", "110", "90", "105", "12.5", "1250.5", "1"), "open"},
		{"close below low", row(ts5m, "100", "110", "90", "80", "12.5", "1250.5", "1"), "close"},
		{"close above high", row(ts5m, "100", "110", "90", "130", "12.5", "1250.5", "1"), "close"},
		{"volume is negative", row(ts5m, "100", "110", "90", "105", "-1", "1250.5", "1"), "non-negative"},
		{"quote volume is missing", row(ts5m, "100", "110", "90", "105", "12.5", "", "1"), "quote_volume"},
		{"quote volume is not a decimal", row(ts5m, "100", "110", "90", "105", "12.5", "1e3", "1"), "quote_volume"},
		{"confirm is unknown", row(ts5m, "100", "110", "90", "105", "12.5", "1250.5", "2"), "confirm"},
		{"confirm is empty", row(ts5m, "100", "110", "90", "105", "12.5", "1250.5", ""), "confirm"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Normalize("BTC-USDT", "5m", tc.row)
			if err == nil {
				t.Fatal("expected rejection")
			}
			reject, ok := err.(*RejectError)
			if !ok {
				t.Fatalf("expected a reject error, got %T", err)
			}
			if !strings.Contains(reject.Reason, tc.want) {
				t.Fatalf("reason=%q, want it to mention %q", reject.Reason, tc.want)
			}
		})
	}
}

func TestNormalizeRefusesAnUnknownBar(t *testing.T) {
	_, err := Normalize("BTC-USDT", "1m", row(ts5m, "100", "110", "90", "105", "12.5", "1250.5", "1"))
	if err == nil {
		t.Fatal("an unknown bar must be rejected")
	}
}

func TestCloseTimeIsDerived(t *testing.T) {
	cases := map[string]string{
		"5m": "2026-12-06T18:25:00Z",
		"1h": "2026-12-06T19:00:00Z",
		"4h": "2026-12-06T20:00:00Z",
		"1d": "2026-12-07T00:00:00Z",
	}
	opens := map[string]string{
		"5m": "2026-12-06T18:20:00Z",
		"1h": "2026-12-06T18:00:00Z",
		"4h": "2026-12-06T16:00:00Z",
		"1d": "2026-12-06T00:00:00Z",
	}
	for bar, want := range cases {
		got, err := CloseTime(opens[bar], bar)
		if err != nil {
			t.Fatalf("bar %q: %v", bar, err)
		}
		if got != want {
			t.Fatalf("bar %q close_time=%q, want %q", bar, got, want)
		}
	}
}

func TestDecimalSyntax(t *testing.T) {
	valid := []string{"0", "1", "1.5", "0.000001", "12345678901234567890.123456789"}
	for _, value := range valid {
		if !DecimalSyntax(value) {
			t.Fatalf("%q must be a decimal", value)
		}
		if !DecimalUnsigned(value) {
			t.Fatalf("%q must be unsigned", value)
		}
	}
	signed := []string{"+1", "-1", "-0"}
	for _, value := range signed {
		if !DecimalSyntax(value) {
			t.Fatalf("%q must be a decimal", value)
		}
		if DecimalUnsigned(value) {
			t.Fatalf("%q must not be unsigned", value)
		}
	}
	invalid := []string{"", ".", "1.", ".5", "1e3", "1E3", "NaN", "Inf", "-Inf", "1,5", " 1", "1 ", "0x10", "1.2.3"}
	for _, value := range invalid {
		if DecimalSyntax(value) {
			t.Fatalf("%q must not be a decimal", value)
		}
	}
}

func TestCompareDecimal(t *testing.T) {
	cases := []struct {
		a    string
		b    string
		want int
	}{
		{"1", "1", 0},
		{"1.0", "1", 0},
		{"1.00", "1.0", 0},
		{"2", "10", -1},
		{"10", "9", 1},
		{"0.1", "0.09", 1},
		{"0.09", "0.1", -1},
		{"00012.5", "12.500", 0},
		{"12.51", "12.5", 1},
	}
	for _, tc := range cases {
		got := CompareDecimal(tc.a, tc.b)
		if got != tc.want {
			t.Fatalf("CompareDecimal(%q,%q)=%d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}
