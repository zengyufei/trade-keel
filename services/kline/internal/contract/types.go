package contract

import (
	"encoding/json"
	"fmt"
)

// VersionHeader is the request and response header that carries the
// contract version of the exchange.
const VersionHeader = "X-Contract-Version"

// Response is the successful REST envelope of the market data contract.
// The field set is exactly the one of the frozen schema in appendix A of
// the contract document: no field is added, renamed or dropped.
type Response struct {
	ContractVersion string    `json:"contract_version"`
	RequestID       string    `json:"request_id"`
	GeneratedAt     string    `json:"generated_at"`
	Query           Query     `json:"query"`
	Coverage        Coverage  `json:"coverage"`
	Freshness       Freshness `json:"freshness"`
	Backfill        Backfill  `json:"backfill"`
	Candles         []Candle  `json:"candles"`
}

// Query echoes the normalized request parameters.
type Query struct {
	Exchange   string `json:"exchange"`
	Category   string `json:"category"`
	InstID     string `json:"instId"`
	Bar        string `json:"bar"`
	Start      string `json:"start"`
	End        string `json:"end"`
	OnlyClosed bool   `json:"only_closed"`
}

// Coverage reports how much of the requested interval the service holds.
type Coverage struct {
	RequestedStart string  `json:"requested_start"`
	RequestedEnd   string  `json:"requested_end"`
	CoveredRatio   float64 `json:"covered_ratio"`
	Gaps           []Gap   `json:"gaps"`
}

// Gap is one missing interval of the requested range, left closed and right
// open.
type Gap struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// Freshness reports the data age and the health of one instrument and bar.
type Freshness struct {
	LastClosedOpenTime *string `json:"last_closed_open_time"`
	DataAgeMS          *int64  `json:"data_age_ms"`
	Health             string  `json:"health"`
}

// Backfill reports the state of the backfill task of the queried channel.
type Backfill struct {
	State  string  `json:"state"`
	TaskID *string `json:"task_id"`
}

// Candle is one normalized K-line. Every numeric field stays a decimal
// string, so no value ever passes through a float.
type Candle struct {
	OpenTime    string  `json:"open_time"`
	CloseTime   string  `json:"close_time"`
	Open        string  `json:"open"`
	High        string  `json:"high"`
	Low         string  `json:"low"`
	Close       string  `json:"close"`
	Volume      string  `json:"volume"`
	QuoteVolume *string `json:"quote_volume"`
	TradeCount  *int64  `json:"trade_count"`
	State       string  `json:"state"`
	Revision    int64   `json:"revision"`
	UpdatedAt   string  `json:"updated_at"`
}

// ErrorResponse is the error envelope of the contract. Every non 2xx
// response uses exactly these fields.
type ErrorResponse struct {
	ContractVersion string    `json:"contract_version"`
	RequestID       string    `json:"request_id"`
	GeneratedAt     string    `json:"generated_at"`
	Error           ErrorBody `json:"error"`
}

// ErrorBody carries the stable code and the fixed short message.
type ErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// The stable error codes. The list is closed: an implementation never
// invents a code, so a consumer can branch on it.
const (
	// CodeUnsupportedBar reports a bar literal outside the contract set.
	CodeUnsupportedBar = "unsupported_bar"
	// CodeInvalidTimeRange reports an interval that is empty or that ends
	// in the future.
	CodeInvalidTimeRange = "invalid_time_range"
	// CodeInvalidRequest reports a missing field, a wrong type or an
	// out of range value.
	CodeInvalidRequest = "invalid_request"
	// CodeContractVersionUnsupported reports a version this service
	// refuses to interpret.
	CodeContractVersionUnsupported = "contract_version_unsupported"
	// CodeRangeTooLarge reports a request that asks for more bars than
	// the limit allows. The service refuses it instead of truncating it.
	CodeRangeTooLarge = "range_too_large"
	// CodeInstrumentNotFound reports an instrument the service does not
	// serve.
	CodeInstrumentNotFound = "instrument_not_found"
	// CodeInstrumentCategoryMismatch reports a product category that does
	// not belong to the instrument.
	CodeInstrumentCategoryMismatch = "instrument_category_mismatch"
)

// The HTTP status of every stable code.
const (
	StatusOK                  = 200
	StatusBadRequest          = 400
	StatusNotFound            = 404
	StatusMethodNotAllowed    = 405
	StatusConflict            = 409
	StatusInternalServerError = 500
	StatusServiceUnavailable  = 503
)

// errorMessage returns the fixed short message of one stable code. The
// message never carries a path, a SQL fragment, a credential or a stack, so
// an error envelope is safe to log and to hand to a consumer. The table is
// a function and not a package level map, so the text cannot be edited at
// run time.
func errorMessage(code string) string {
	switch code {
	case CodeUnsupportedBar:
		return "unsupported bar literal"
	case CodeInvalidTimeRange:
		return "invalid time range"
	case CodeInvalidRequest:
		return "invalid request"
	case CodeContractVersionUnsupported:
		return "unsupported contract version"
	case CodeRangeTooLarge:
		return "requested range exceeds limit"
	case CodeInstrumentNotFound:
		return "unknown instrument"
	case CodeInstrumentCategoryMismatch:
		return "instrument does not match category"
	default:
		return "invalid request"
	}
}

// APIError is a contract error with its HTTP status and its stable code.
type APIError struct {
	// Status is the HTTP status of the response.
	Status int
	// Code is the stable error code.
	Code string
	// Message is the fixed short message of the code.
	Message string
}

// Error renders the error as "code: message".
func (e *APIError) Error() string {
	return e.Code + ": " + e.Message
}

// NewError builds a contract error from a stable code. The message is
// taken from the closed table, so no caller can inject free text into an
// error envelope.
func NewError(status int, code string) *APIError {
	return &APIError{Status: status, Code: code, Message: errorMessage(code)}
}

// BadRequest builds a 400 error with the given stable code.
func BadRequest(code string) *APIError { return NewError(StatusBadRequest, code) }

// NotFound builds a 404 error with the given stable code.
func NotFound(code string) *APIError { return NewError(StatusNotFound, code) }

// Conflict builds a 409 error with the given stable code.
func Conflict(code string) *APIError { return NewError(StatusConflict, code) }

// Envelope renders the error envelope of the contract.
func (e *APIError) Envelope(requestID, generatedAt string) ErrorResponse {
	return ErrorResponse{
		ContractVersion: Version,
		RequestID:       requestID,
		GeneratedAt:     generatedAt,
		Error:           ErrorBody{Code: e.Code, Message: e.Message},
	}
}

// MarshalResponse renders the successful envelope. The candles array is
// never null, so a consumer always reads an array.
func MarshalResponse(response Response) ([]byte, error) {
	if response.Candles == nil {
		response.Candles = []Candle{}
	}
	if response.Coverage.Gaps == nil {
		response.Coverage.Gaps = []Gap{}
	}
	data, err := json.Marshal(response)
	if err != nil {
		return nil, fmt.Errorf("encode contract response: %w", err)
	}
	return data, nil
}

// MarshalError renders the error envelope.
func MarshalError(response ErrorResponse) ([]byte, error) {
	data, err := json.Marshal(response)
	if err != nil {
		return nil, fmt.Errorf("encode contract error: %w", err)
	}
	return data, nil
}
