// Package history answers the REST history query of the market data
// contract. It validates the request, reads the stored normalized candles
// and reports the coverage, the missing intervals, the data age and the
// health of the queried channel.
package history

import (
	"fmt"
	"net/url"
	"strconv"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/instrument"
)

// The request limits of the contract. The limit is the number of bars one
// request may carry. A request that asks for more is refused instead of
// being truncated.
const (
	// DefaultLimit is the limit of a request that states none.
	DefaultLimit = 500
	// MaxLimit is the largest limit a request may state.
	MaxLimit = 5000
)

// The request parameters of the REST history query.
const (
	ParamExchange   = "exchange"
	ParamCategory   = "category"
	ParamInstID     = "instId"
	ParamBar        = "bar"
	ParamStart      = "start"
	ParamEnd        = "end"
	ParamOnlyClosed = "only_closed"
	ParamLimit      = "limit"
)

// knownParameter reports whether a parameter is one the contract defines. A
// parameter outside the list is refused: an unknown parameter is never
// ignored, because a silently dropped filter would answer a different
// question than the one that was asked. The set is a function and not a
// package level table, so the contract surface cannot be edited at run time.
func knownParameter(name string) bool {
	switch name {
	case ParamExchange, ParamCategory, ParamInstID, ParamBar, ParamStart, ParamEnd, ParamOnlyClosed, ParamLimit:
		return true
	default:
		return false
	}
}

// timeLayout is the contract time format: RFC3339 UTC with second
// precision and a Z suffix.
const timeLayout = "2006-01-02T15:04:05Z"

// Request is a validated history request. Every field is normalized: the
// times are UTC instants and the limit is inside its range.
type Request struct {
	Exchange   string
	Category   string
	InstID     string
	Bar        string
	Start      time.Time
	End        time.Time
	OnlyClosed bool
	Limit      int
}

// ParseRequest validates the query parameters of one request. The rules
// follow the contract: a missing field, a wrong type and an out of range
// value are invalid_request, an unknown bar literal is unsupported_bar, an
// empty or future interval is invalid_time_range, an unknown instrument is
// instrument_not_found and a category that does not belong to the
// instrument is instrument_category_mismatch.
func ParseRequest(values url.Values, now time.Time) (Request, *contract.APIError) {
	for name := range values {
		if !knownParameter(name) {
			return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
		}
	}
	for _, list := range values {
		if len(list) > 1 {
			return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
		}
	}
	for _, name := range []string{ParamExchange, ParamCategory, ParamInstID, ParamBar, ParamStart, ParamEnd} {
		if !values.Has(name) {
			return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
		}
	}
	request := Request{}
	request.Exchange = values.Get(ParamExchange)
	if request.Exchange != contract.ExchangeOkx {
		return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
	}
	request.Category = values.Get(ParamCategory)
	if request.Category != instrument.CategorySpot && request.Category != instrument.CategorySwap {
		return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
	}
	request.Bar = values.Get(ParamBar)
	if !contract.ValidBar(request.Bar) {
		return Request{}, contract.BadRequest(contract.CodeUnsupportedBar)
	}
	request.InstID = values.Get(ParamInstID)
	if request.InstID == "" {
		return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
	}
	entry, known := instrument.Lookup(request.InstID)
	if !known {
		return Request{}, contract.NotFound(contract.CodeInstrumentNotFound)
	}
	if entry.Category != request.Category {
		return Request{}, contract.BadRequest(contract.CodeInstrumentCategoryMismatch)
	}
	start, err := parseTime(values.Get(ParamStart))
	if err != nil {
		return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
	}
	end, err := parseTime(values.Get(ParamEnd))
	if err != nil {
		return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
	}
	if !end.After(start) {
		return Request{}, contract.BadRequest(contract.CodeInvalidTimeRange)
	}
	if end.After(now) {
		return Request{}, contract.BadRequest(contract.CodeInvalidTimeRange)
	}
	request.Start = start
	request.End = end
	request.OnlyClosed = true
	if values.Has(ParamOnlyClosed) {
		raw := values.Get(ParamOnlyClosed)
		switch raw {
		case "true":
			request.OnlyClosed = true
		case "false":
			request.OnlyClosed = false
		default:
			return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
		}
	}
	request.Limit = DefaultLimit
	if values.Has(ParamLimit) {
		raw := values.Get(ParamLimit)
		limit, err := strconv.Atoi(raw)
		if err != nil {
			return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
		}
		if limit < 1 || limit > MaxLimit {
			return Request{}, contract.BadRequest(contract.CodeInvalidRequest)
		}
		request.Limit = limit
	}
	return request, nil
}

// parseTime reads one contract timestamp. Only the contract format is
// accepted: RFC3339 UTC with second precision and a Z suffix. The standard
// library would accept a fractional second, so the rendered value is
// compared with the input to keep the second precision of the contract.
func parseTime(value string) (time.Time, error) {
	parsed, err := time.Parse(timeLayout, value)
	if err != nil {
		return time.Time{}, err
	}
	if parsed.Format(timeLayout) != value {
		return time.Time{}, fmt.Errorf("time %q is not in the contract format", value)
	}
	return parsed, nil
}

// FormatTime renders a timestamp in the contract format.
func FormatTime(value time.Time) string {
	return value.UTC().Format(timeLayout)
}

// Echo renders the normalized request parameters of the contract query
// object. The limit is not part of the echo: the contract query object
// carries exactly seven fields.
func (r Request) Echo() contract.Query {
	return contract.Query{
		Exchange:   r.Exchange,
		Category:   r.Category,
		InstID:     r.InstID,
		Bar:        r.Bar,
		Start:      FormatTime(r.Start),
		End:        FormatTime(r.End),
		OnlyClosed: r.OnlyClosed,
	}
}
