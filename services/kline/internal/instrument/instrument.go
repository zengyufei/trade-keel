// Package instrument holds the instrument catalog of the first version. The
// catalog is the frozen whitelist of the K1 configuration contract, so the
// query service and the collector agree on which instruments exist and on
// which product category each of them belongs to.
package instrument

// The product categories of the contract.
const (
	CategorySpot = "SPOT"
	CategorySwap = "SWAP"
)

// Instrument is one catalog entry.
type Instrument struct {
	// ID is the OKX native instrument id.
	ID string
	// Category is the product category: SPOT or SWAP.
	Category string
}

// catalog is the first version instrument set. The ids are the ones the
// collector stores, and the category follows the frozen rule that a -SWAP
// suffix means SWAP and everything else means SPOT.
func catalog() [4]Instrument {
	return [4]Instrument{
		{ID: "BTC-USDT", Category: CategorySpot},
		{ID: "ETH-USDT", Category: CategorySpot},
		{ID: "BTC-USDT-SWAP", Category: CategorySwap},
		{ID: "ETH-USDT-SWAP", Category: CategorySwap},
	}
}

// Lookup returns the catalog entry of one instrument id.
func Lookup(id string) (Instrument, bool) {
	for _, entry := range catalog() {
		if entry.ID == id {
			return entry, true
		}
	}
	return Instrument{}, false
}

// IDs returns the catalog instrument ids in catalog order.
func IDs() []string {
	entries := catalog()
	ids := make([]string, 0, len(entries))
	for _, entry := range entries {
		ids = append(ids, entry.ID)
	}
	return ids
}

// CategoryOf derives the product category of one instrument id. The rule is
// the frozen one: a -SWAP suffix means SWAP, everything else means SPOT. An
// empty id has no category.
func CategoryOf(id string) (string, bool) {
	if id == "" {
		return "", false
	}
	if len(id) >= len("-SWAP") && id[len(id)-len("-SWAP"):] == "-SWAP" {
		return CategorySwap, true
	}
	return CategorySpot, true
}
