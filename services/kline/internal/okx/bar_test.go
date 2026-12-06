package okx

import (
	"strings"
	"testing"
)

func TestBarParamFollowsTheFrozenMapping(t *testing.T) {
	cases := map[string]string{
		"5m": Param5m,
		"1h": Param1H,
		"4h": Param4H,
		"1d": Param1DUTC,
	}
	for bar, want := range cases {
		got, err := BarParam(bar)
		if err != nil {
			t.Fatalf("bar %q: %v", bar, err)
		}
		if got != want {
			t.Fatalf("bar %q -> %q, want %q", bar, got, want)
		}
	}
	if _, err := BarParam("1D"); err == nil {
		t.Fatal("1D is not a contract bar")
	}
	if _, err := BarParam("15m"); err == nil {
		t.Fatal("15m is not a contract bar")
	}
}

func TestBarDurations(t *testing.T) {
	cases := map[string]int64{
		"5m": 300000,
		"1h": 3600000,
		"4h": 14400000,
		"1d": 86400000,
	}
	for bar, want := range cases {
		got, err := BarDuration(bar)
		if err != nil {
			t.Fatalf("bar %q: %v", bar, err)
		}
		if got != want {
			t.Fatalf("bar %q duration=%d, want %d", bar, got, want)
		}
	}
}

// TestGuardBarParamRefusesDaily is the negative sample of the #125 ruling: a
// request that carries 1D must be refused, not merely unused.
func TestGuardBarParamRefusesDaily(t *testing.T) {
	err := GuardBarParam(Param1D)
	if err == nil {
		t.Fatal("the 1D bar parameter must be refused")
	}
	if !strings.Contains(err.Error(), "1Dutc") {
		t.Fatalf("the refusal must name the replacement: %v", err)
	}
	for _, param := range []string{Param5m, Param1H, Param4H, Param1DUTC} {
		if err := GuardBarParam(param); err != nil {
			t.Fatalf("param %q must be allowed: %v", param, err)
		}
	}
	if err := GuardBarParam("1m"); err == nil {
		t.Fatal("an unknown bar parameter must be refused")
	}
}

func TestCategoryDerivesFromInstrumentId(t *testing.T) {
	cases := map[string]string{
		"BTC-USDT":      "SPOT",
		"ETH-USDT":      "SPOT",
		"BTC-USDT-SWAP": "SWAP",
		"ETH-USDT-SWAP": "SWAP",
	}
	for instID, want := range cases {
		got, err := Category(instID)
		if err != nil {
			t.Fatalf("%q: %v", instID, err)
		}
		if got != want {
			t.Fatalf("%q -> %q, want %q", instID, got, want)
		}
	}
	if _, err := Category(""); err == nil {
		t.Fatal("an empty instrument id must be refused")
	}
}

// TestNoFloatParsing keeps every numeric value a string. The package must
// never reach a float, so the sources are checked for float parsing.
func TestNoFloatParsing(t *testing.T) {
	forbidden := []string{"ParseFloat", "float64", "float32"}
	for _, name := range packageFiles(t) {
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		content := readFile(t, name)
		for _, token := range forbidden {
			if strings.Contains(content, token) {
				t.Fatalf("%s mentions %q; decimals must stay strings", name, token)
			}
		}
	}
}
