package instrument

import (
	"testing"

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
)

// TestCatalogMatchesTheCollectorWhitelist keeps the query catalog and the
// collector whitelist on the same set of instruments. The two lists live in
// different packages, so this test is the place where a drift shows up.
func TestCatalogMatchesTheCollectorWhitelist(t *testing.T) {
	ids := IDs()
	if len(ids) != len(config.AllowedInstIDs) {
		t.Fatalf("the catalog holds %d instruments, the collector whitelist holds %d", len(ids), len(config.AllowedInstIDs))
	}
	for index, id := range ids {
		if config.AllowedInstIDs[index] != id {
			t.Fatalf("instrument %d is %q in the catalog and %q in the collector whitelist", index, id, config.AllowedInstIDs[index])
		}
	}
}

func TestLookupReportsTheProductCategory(t *testing.T) {
	cases := map[string]struct {
		category string
		known    bool
	}{
		"BTC-USDT":        {category: CategorySpot, known: true},
		"ETH-USDT":        {category: CategorySpot, known: true},
		"BTC-USDT-SWAP":   {category: CategorySwap, known: true},
		"ETH-USDT-SWAP":   {category: CategorySwap, known: true},
		"DOGE-USDT":       {category: "", known: false},
		"btc-usdt":        {category: "", known: false},
		"ETH-USDT-SWAP-2": {category: "", known: false},
		"":                {category: "", known: false},
	}
	for id, want := range cases {
		entry, known := Lookup(id)
		if known != want.known {
			t.Fatalf("instrument %q is known=%t", id, known)
		}
		if known && entry.Category != want.category {
			t.Fatalf("instrument %q has category %q", id, entry.Category)
		}
	}
}

func TestCategoryOfFollowsTheFrozenSuffixRule(t *testing.T) {
	cases := map[string]string{
		"BTC-USDT":        CategorySpot,
		"ETH-USDT":        CategorySpot,
		"BTC-USDT-SWAP":   CategorySwap,
		"ETH-USDT-SWAP":   CategorySwap,
		"ETH-USDT-SWAP-X": CategorySpot,
	}
	for id, want := range cases {
		got, ok := CategoryOf(id)
		if !ok || got != want {
			t.Fatalf("instrument %q has category %q (%t)", id, got, ok)
		}
	}
	if _, ok := CategoryOf(""); ok {
		t.Fatal("an empty instrument id has no category")
	}
}
