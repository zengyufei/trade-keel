package okx

import (
	"fmt"
	"strconv"
	"time"
)

// Candle is one validated candle. Every numeric field stays a decimal string
// so no value ever passes through a float.
type Candle struct {
	InstID      string
	Bar         string
	OpenTime    string
	State       string
	Open        string
	High        string
	Low         string
	Close       string
	Volume      string
	QuoteVolume string
}

// RejectError reports why one row was refused. It never carries the raw row.
type RejectError struct {
	InstID string
	Bar    string
	Reason string
}

func (e *RejectError) Error() string {
	return fmt.Sprintf("okx candle rejected: inst_id=%s bar=%s: %s", e.InstID, e.Bar, e.Reason)
}

// rowFields is the OKX candle row width.
const rowFields = 9

// Normalize turns one OKX row into a validated candle. The row layout is
// [ts, open, high, low, close, volume, volume_currency, quote_volume,
// confirm]. Any rule failure rejects the whole row; a half-valid row is
// never returned.
func Normalize(instID, bar string, row []string) (Candle, error) {
	durationMS, err := BarDuration(bar)
	if err != nil {
		return Candle{}, &RejectError{InstID: instID, Bar: bar, Reason: err.Error()}
	}
	if len(row) != rowFields {
		return Candle{}, reject(instID, bar, "row has %d fields, want %d", len(row), rowFields)
	}

	timestamp, err := parseTimestamp(row[0])
	if err != nil {
		return Candle{}, reject(instID, bar, "timestamp %q is not an integer number of milliseconds", row[0])
	}
	// The alignment rule lives in the validation layer, not at the request
	// entry, so every row is checked wherever it came from.
	if timestamp%durationMS != 0 {
		return Candle{}, reject(instID, bar,
			"open_time %s is not aligned to the %s epoch grid (ts %% %d == %d)",
			openTimeString(timestamp), bar, durationMS, timestamp%durationMS)
	}

	values := []struct {
		name  string
		value string
	}{
		{"open", row[1]},
		{"high", row[2]},
		{"low", row[3]},
		{"close", row[4]},
		{"volume", row[5]},
	}
	for _, entry := range values {
		if !DecimalSyntax(entry.value) {
			return Candle{}, reject(instID, bar, "%s %q is not a decimal string", entry.name, entry.value)
		}
		if !DecimalUnsigned(entry.value) {
			return Candle{}, reject(instID, bar, "%s %q must be a non-negative decimal", entry.name, entry.value)
		}
	}
	if row[7] == "" {
		return Candle{}, reject(instID, bar, "quote_volume is missing")
	}
	if !DecimalSyntax(row[7]) {
		return Candle{}, reject(instID, bar, "quote_volume %q is not a decimal string", row[7])
	}
	if !DecimalUnsigned(row[7]) {
		return Candle{}, reject(instID, bar, "quote_volume %q must be a non-negative decimal", row[7])
	}

	open, high, low, close := row[1], row[2], row[3], row[4]
	if CompareDecimal(low, high) > 0 {
		return Candle{}, reject(instID, bar, "low %s is above high %s", low, high)
	}
	if CompareDecimal(open, low) < 0 || CompareDecimal(open, high) > 0 {
		return Candle{}, reject(instID, bar, "open %s is outside low..high (%s..%s)", open, low, high)
	}
	if CompareDecimal(close, low) < 0 || CompareDecimal(close, high) > 0 {
		return Candle{}, reject(instID, bar, "close %s is outside low..high (%s..%s)", close, low, high)
	}

	state, err := stateFromConfirm(row[8])
	if err != nil {
		return Candle{}, reject(instID, bar, "confirm %q is not a known state", row[8])
	}

	return Candle{
		InstID:      instID,
		Bar:         bar,
		OpenTime:    openTimeString(timestamp),
		State:       state,
		Open:        open,
		High:        high,
		Low:         low,
		Close:       close,
		Volume:      row[5],
		QuoteVolume: row[7],
	}, nil
}

// CloseTime derives the close time from the open time and the bar duration.
// It is a derived value and is never stored.
func CloseTime(openTime string, bar string) (string, error) {
	durationMS, err := BarDuration(bar)
	if err != nil {
		return "", err
	}
	parsed, err := time.Parse(time.RFC3339, openTime)
	if err != nil {
		return "", fmt.Errorf("open_time %q is not RFC3339: %w", openTime, err)
	}
	return parsed.UTC().Add(time.Duration(durationMS) * time.Millisecond).Format(time.RFC3339), nil
}

// stateFromConfirm maps the OKX confirm flag onto the candle state.
func stateFromConfirm(confirm string) (string, error) {
	switch confirm {
	case "1":
		return "closed", nil
	case "0":
		return "provisional", nil
	default:
		return "", fmt.Errorf("confirm %q is unknown", confirm)
	}
}

// parseTimestamp reads a millisecond timestamp without touching a float.
func parseTimestamp(value string) (int64, error) {
	if value == "" {
		return 0, fmt.Errorf("timestamp is empty")
	}
	for index := 0; index < len(value); index++ {
		if value[index] < '0' || value[index] > '9' {
			return 0, fmt.Errorf("timestamp %q is not a non-negative integer", value)
		}
	}
	return strconv.ParseInt(value, 10, 64)
}

// openTimeString renders a millisecond timestamp as RFC3339 UTC seconds.
func openTimeString(timestamp int64) string {
	return time.UnixMilli(timestamp).UTC().Format(time.RFC3339)
}

func reject(instID, bar, format string, args ...any) error {
	return &RejectError{InstID: instID, Bar: bar, Reason: fmt.Sprintf(format, args...)}
}
