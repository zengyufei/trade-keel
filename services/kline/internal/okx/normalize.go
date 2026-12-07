package okx

import (
	"fmt"
	"strconv"
	"time"
)

// Candle is one validated candle. Every numeric field stays a decimal string
// so no value ever passes through a float. QuoteVolume is nil when the
// source does not provide it: a missing quote volume is stored as NULL and
// never as an empty string.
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
	QuoteVolume *string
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

// rowFieldsWithoutQuoteVolume is the width of a row that does not carry the
// quote volume field at all.
const rowFieldsWithoutQuoteVolume = 8

// Normalize turns one OKX row into a validated candle. The row layout is
// [ts, open, high, low, close, volume, volume_currency, quote_volume,
// confirm]. A missing quote volume keeps the row and leaves the quote volume
// unset, so the stored column is NULL and never an empty string; an invalid
// one rejects the whole row. Any other rule failure rejects the whole row
// too; a half-valid row is never returned.
func Normalize(instID, bar string, row []string) (Candle, error) {
	durationMS, err := BarDuration(bar)
	if err != nil {
		return Candle{}, &RejectError{InstID: instID, Bar: bar, Reason: err.Error()}
	}
	fields, err := alignRow(instID, bar, row)
	if err != nil {
		return Candle{}, err
	}

	timestamp, err := parseTimestamp(fields[0])
	if err != nil {
		return Candle{}, reject(instID, bar, "timestamp %q is not an integer number of milliseconds", fields[0])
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
		{"open", fields[1]},
		{"high", fields[2]},
		{"low", fields[3]},
		{"close", fields[4]},
		{"volume", fields[5]},
	}
	for _, entry := range values {
		if !DecimalSyntax(entry.value) {
			return Candle{}, reject(instID, bar, "%s %q is not a decimal string", entry.name, entry.value)
		}
		if !DecimalUnsigned(entry.value) {
			return Candle{}, reject(instID, bar, "%s %q must be a non-negative decimal", entry.name, entry.value)
		}
	}
	quoteVolume, err := quoteVolumeValue(instID, bar, fields[7])
	if err != nil {
		return Candle{}, err
	}

	open, high, low, close := fields[1], fields[2], fields[3], fields[4]
	if CompareDecimal(low, high) > 0 {
		return Candle{}, reject(instID, bar, "low %s is above high %s", low, high)
	}
	if CompareDecimal(open, low) < 0 || CompareDecimal(open, high) > 0 {
		return Candle{}, reject(instID, bar, "open %s is outside low..high (%s..%s)", open, low, high)
	}
	if CompareDecimal(close, low) < 0 || CompareDecimal(close, high) > 0 {
		return Candle{}, reject(instID, bar, "close %s is outside low..high (%s..%s)", close, low, high)
	}

	state, err := stateFromConfirm(fields[8])
	if err != nil {
		return Candle{}, reject(instID, bar, "confirm %q is not a known state", fields[8])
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
		Volume:      fields[5],
		QuoteVolume: quoteVolume,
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

// alignRow maps one raw row onto the frozen nine field layout. A row that
// does not carry the quote volume field at all is padded with an empty quote
// volume, so the row is kept and the quote volume ends up NULL. The confirm
// flag is required and has a two value domain, so a short row only counts as
// a row without a quote volume when its last field is that flag. Every other
// width is a malformed row.
func alignRow(instID, bar string, row []string) ([]string, error) {
	switch len(row) {
	case rowFields:
		return row, nil
	case rowFieldsWithoutQuoteVolume:
		last := row[rowFieldsWithoutQuoteVolume-1]
		if _, err := stateFromConfirm(last); err != nil {
			return nil, reject(instID, bar, "row has %d fields, want %d: %s",
				len(row), rowFields, err.Error())
		}
		aligned := make([]string, 0, rowFields)
		aligned = append(aligned, row[:rowFieldsWithoutQuoteVolume-1]...)
		aligned = append(aligned, "")
		aligned = append(aligned, last)
		return aligned, nil
	default:
		return nil, reject(instID, bar, "row has %d fields, want %d", len(row), rowFields)
	}
}

// quoteVolumeValue reads the quote volume slot. A slot that carries no value
// is a missing quote volume: the candle carries no quote volume and the row
// is stored with a NULL quote volume. The decoder reads a JSON null as an
// empty string, so an absent value and a null value are the same case here.
// A slot that carries a value must be a non-negative decimal; anything else
// rejects the whole row.
func quoteVolumeValue(instID, bar, value string) (*string, error) {
	if value == "" {
		return nil, nil
	}
	if !DecimalSyntax(value) {
		return nil, reject(instID, bar, "quote_volume %q is not a decimal string", value)
	}
	if !DecimalUnsigned(value) {
		return nil, reject(instID, bar, "quote_volume %q must be a non-negative decimal", value)
	}
	kept := value
	return &kept, nil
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
