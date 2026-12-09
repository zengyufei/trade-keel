package contract

import (
	"testing"
)

func TestVersionLiteralMatchesTheNameAndTheMajor(t *testing.T) {
	if Version != "kline.contract/v1" {
		t.Fatalf("version literal is %q", Version)
	}
	parsed, ok := Parse(Version)
	if !ok {
		t.Fatal("the version literal of this binary does not parse")
	}
	if parsed.Name != Name || parsed.Major != Major {
		t.Fatalf("parsed version is %+v", parsed)
	}
	if parsed.String() != Version {
		t.Fatalf("parsed version renders as %q", parsed.String())
	}
}

func TestCompatibleAcceptsTheCurrentVersionAndAMinor(t *testing.T) {
	for _, value := range []string{"", Version, "kline.contract/v1.2", "kline.contract/v1.0.1"} {
		if !Compatible(value) {
			t.Fatalf("version %q must be compatible", value)
		}
	}
}

func TestCompatibleRefusesEveryOtherVersion(t *testing.T) {
	for _, value := range []string{
		"kline.contract/v2",
		"kline.contract/v0",
		"kline.contract/garbage",
		"kline.contract",
		"kline.contract/",
		"other/v1",
		"v1",
		"1",
		"garbage",
	} {
		if Compatible(value) {
			t.Fatalf("version %q must not be compatible", value)
		}
	}
}

func TestCompatibleVersionRefusesAnEmptyPayloadVersion(t *testing.T) {
	if CompatibleVersion("") {
		t.Fatal("a payload without a version must not be readable as this contract")
	}
	if !CompatibleVersion(Version) {
		t.Fatal("the version of this contract must be readable")
	}
}

func TestParseRefusesMalformedLiterals(t *testing.T) {
	for _, value := range []string{"", "/", "v1", "kline.contract/", "/v1", "kline.contract/v", "kline.contract/vx", "kline.contract/v0"} {
		if _, ok := Parse(value); ok {
			t.Fatalf("literal %q must not parse", value)
		}
	}
}

func TestBarDurationsAreTheFrozenOnes(t *testing.T) {
	want := map[string]int64{"5m": 300, "1h": 3600, "4h": 14400, "1d": 86400}
	for bar, seconds := range want {
		got, ok := BarDurationSeconds(bar)
		if !ok || got != seconds {
			t.Fatalf("bar %s duration is %d (%t)", bar, got, ok)
		}
		if !ValidBar(bar) {
			t.Fatalf("bar %s must be valid", bar)
		}
	}
	for _, bar := range []string{"1H", "1D", "60m", "", "1h "} {
		if ValidBar(bar) {
			t.Fatalf("bar %q must not be valid", bar)
		}
	}
	if len(Bars()) != len(want) {
		t.Fatalf("the bar list carries %d entries", len(Bars()))
	}
}

// TestBarsReturnsACopy keeps the frozen bar list out of reach of a caller:
// editing the returned slice must not change the list of this package.
func TestBarsReturnsACopy(t *testing.T) {
	first := Bars()
	if len(first) != 4 {
		t.Fatalf("the bar list carries %d entries", len(first))
	}
	first[0] = "1H"
	first = append(first, "1d")
	second := Bars()
	if second[0] != Bar5m || len(second) != 4 {
		t.Fatalf("the bar list was edited from the outside: %v", second)
	}
}
