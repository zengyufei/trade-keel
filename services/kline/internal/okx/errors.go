package okx

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
)

// Error categories. A failure is reported by its category only: an address, a
// username or a secret never reaches an error string or a log line.
const (
	CategoryProxyUnreachable = "proxy_unreachable"
	CategoryProxyAuthFailed  = "proxy_auth_failed"
	CategoryProxyInterrupted = "proxy_interrupted"
	CategoryProxyProtocol    = "proxy_protocol_error"
	CategoryNetwork          = "network_failure"
	CategoryTimeout          = "timeout"
	CategoryInterrupted      = "interrupted"
	CategoryHTTPStatus       = "http_status"
	CategoryExchangeRejected = "exchange_rejected"
	CategoryProtocol         = "protocol_error"
	// The WebSocket failures. The rate limit and the authentication
	// failures are told apart, so an operator can read the cause off the
	// log line without a stack trace.
	CategoryRateLimited = "rate_limited"
	CategoryAuthFailed  = "auth_failed"
	CategoryDataInvalid = "data_invalid"
)

// Error is a category-only failure.
type Error struct {
	Category string
	Detail   string
}

func (e *Error) Error() string {
	if e.Detail == "" {
		return "okx " + e.Category
	}
	return "okx " + e.Category + ": " + e.Detail
}

// classifyNetError maps a transport failure onto a category without keeping
// the address the failure mentioned.
func classifyNetError(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.DeadlineExceeded) || os.IsTimeout(err) {
		return CategoryTimeout
	}
	if errors.Is(err, context.Canceled) {
		return CategoryProxyInterrupted
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return CategoryProxyInterrupted
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return CategoryTimeout
	}
	return CategoryNetwork
}
