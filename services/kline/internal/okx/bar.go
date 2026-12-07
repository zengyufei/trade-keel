// Package okx talks to the OKX public market REST API and turns its rows into
// validated K1 candles. It never guesses: a row that fails any rule is
// rejected with a reason instead of being repaired.
package okx

import (
	"fmt"
	"strings"
)

// Exchange is the only exchange literal K1 stores.
const Exchange = "okx"

// The frozen bar mapping (#17, ArchBot ruling of 2026-12-07). The contract bar
// literal stays lower case in the database; only the OKX request parameter
// changes.
const (
	Param5m    = "5m"
	Param1H    = "1H"
	Param4H    = "4H"
	Param1DUTC = "1Dutc"
)

// Param1D is the OKX daily parameter K1 must never send: it opens at 00:00
// UTC+8 (16:00 UTC), which is not a UTC day. It is named here only so the
// guard can reject it explicitly.
const Param1D = "1D"

type barSpec struct {
	param      string
	durationMS int64
}

var barSpecs = map[string]barSpec{
	"5m": {Param5m, 5 * 60 * 1000},
	"1h": {Param1H, 60 * 60 * 1000},
	"4h": {Param4H, 4 * 60 * 60 * 1000},
	"1d": {Param1DUTC, 24 * 60 * 60 * 1000},
}

// BarParam resolves a contract bar literal to the OKX bar parameter.
func BarParam(bar string) (string, error) {
	spec, ok := barSpecs[bar]
	if !ok {
		return "", fmt.Errorf("bar %q is not a contract bar", bar)
	}
	return spec.param, nil
}

// BarDuration returns the bar duration in milliseconds.
func BarDuration(bar string) (int64, error) {
	spec, ok := barSpecs[bar]
	if !ok {
		return 0, fmt.Errorf("bar %q is not a contract bar", bar)
	}
	return spec.durationMS, nil
}

// GuardBarParam rejects any OKX bar parameter K1 must not send. It runs before
// every request, so a 1D request is refused rather than merely unused.
func GuardBarParam(param string) error {
	switch param {
	case Param5m, Param1H, Param4H, Param1DUTC:
		return nil
	case Param1D:
		return fmt.Errorf("bar parameter %q is refused: OKX %s opens at 00:00 UTC+8, so 1d must use %s",
			Param1D, Param1D, Param1DUTC)
	default:
		return fmt.Errorf("bar parameter %q is not in the frozen mapping", param)
	}
}

// Category derives SPOT or SWAP from the instrument id: a -SWAP suffix means
// SWAP, everything else is SPOT.
func Category(instID string) (string, error) {
	if instID == "" {
		return "", fmt.Errorf("instrument id is empty")
	}
	if strings.HasSuffix(instID, "-SWAP") {
		return "SWAP", nil
	}
	return "SPOT", nil
}

// BarFromParam resolves an OKX bar parameter back to the contract bar
// literal. It is the inverse of BarParam, so the service keeps the contract
// literal lower case and only the wire format changes.
func BarFromParam(param string) (string, error) {
	switch param {
	case Param5m:
		return "5m", nil
	case Param1H:
		return "1h", nil
	case Param4H:
		return "4h", nil
	case Param1DUTC:
		return "1d", nil
	case Param1D:
		return "", fmt.Errorf("bar parameter %q is refused: OKX %s opens at 00:00 UTC+8, so 1d must use %s",
			Param1D, Param1D, Param1DUTC)
	default:
		return "", fmt.Errorf("bar parameter %q is not in the frozen mapping", param)
	}
}

// ChannelName returns the OKX WebSocket channel name of one contract bar.
func ChannelName(bar string) (string, error) {
	param, err := BarParam(bar)
	if err != nil {
		return "", err
	}
	return "candle" + param, nil
}

// BarFromChannel returns the contract bar of one OKX channel. A channel that
// is not a candle channel carries no bar.
func BarFromChannel(channel string) (string, error) {
	if !strings.HasPrefix(channel, "candle") {
		return "", nil
	}
	return BarFromParam(strings.TrimPrefix(channel, "candle"))
}
