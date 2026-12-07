package okx

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// HistoryPath is the OKX public history endpoint K1 uses.
const HistoryPath = "/api/v5/market/history-candles"

// PageLimit is the OKX page size K1 requests.
const PageLimit = 100

// Clock lets tests drive the rate limiter and the retry backoff without
// waiting on the wall clock.
type Clock interface {
	Now() time.Time
	Sleep(ctx context.Context, duration time.Duration) error
	// Backoff is the retry wait. It is separate from Sleep so a test can
	// tell the rate limiter apart from the retry budget.
	Backoff(ctx context.Context, duration time.Duration) error
}

type realClock struct{}

// RealClock returns the wall clock implementation of Clock.
func RealClock() Clock { return realClock{} }

func (realClock) Now() time.Time { return time.Now() }

func (realClock) Sleep(ctx context.Context, duration time.Duration) error {
	if duration <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (realClock) Backoff(ctx context.Context, duration time.Duration) error {
	return realClock{}.Sleep(ctx, duration)
}

// ClientConfig configures one OKX client.
type ClientConfig struct {
	RestBaseURL       string
	RequestTimeout    time.Duration
	RequestsPerSecond int
	Proxy             *ProxyConfig
	// TLSConfig carries extra trust roots for the target and for an https
	// proxy. A nil value keeps the Go defaults, which verify the peer against
	// the system roots.
	TLSConfig *tls.Config

	// Test seams. Zero values select the production behaviour.
	HTTPClient *http.Client
	Clock      Clock
	Backoff    time.Duration
	// MaxAttempts bounds the total attempts of one request. Zero selects the
	// production budget: one attempt plus three exponential backoffs.
	MaxAttempts int
}

// requestCounter counts the requests the client actually issued.
type requestCounter struct {
	mu    sync.Mutex
	count int
}

func (c *requestCounter) add() {
	c.mu.Lock()
	c.count++
	c.mu.Unlock()
}

func (c *requestCounter) value() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.count
}

// Client is the OKX public API client. One client serves every instrument and
// bar, so the request rate is a single global quota.
type Client struct {
	baseURL        string
	http           *http.Client
	clock          Clock
	backoff        time.Duration
	maxAttempts    int
	proxy          *ProxyConfig
	tlsConfig      *tls.Config
	limiter        *limiter
	requestCounter *requestCounter
}

// NewClient builds a client. The proxy is explicit: when it is nil the
// transport never reads the environment, so a request either uses the
// configured proxy or the direct path, never an implicit third one.
func NewClient(cfg ClientConfig) (*Client, error) {
	if cfg.RestBaseURL == "" {
		return nil, fmt.Errorf("okx: rest base url is empty")
	}
	if cfg.RequestTimeout <= 0 {
		return nil, fmt.Errorf("okx: request timeout must be positive")
	}
	if cfg.RequestsPerSecond <= 0 {
		return nil, fmt.Errorf("okx: requests per second must be positive")
	}
	clock := cfg.Clock
	if clock == nil {
		clock = realClock{}
	}
	backoff := cfg.Backoff
	if backoff <= 0 {
		backoff = time.Second
	}
	maxAttempts := cfg.MaxAttempts
	if maxAttempts <= 0 {
		maxAttempts = 4
	}
	client := &Client{
		baseURL:        strings.TrimRight(cfg.RestBaseURL, "/"),
		clock:          clock,
		backoff:        backoff,
		maxAttempts:    maxAttempts,
		proxy:          cfg.Proxy,
		tlsConfig:      cfg.TLSConfig,
		limiter:        newLimiter(time.Second/time.Duration(cfg.RequestsPerSecond), clock),
		requestCounter: &requestCounter{},
	}
	if cfg.HTTPClient != nil {
		client.http = cfg.HTTPClient
	} else {
		client.http = &http.Client{
			Timeout: cfg.RequestTimeout,
			Transport: &http.Transport{
				// Proxy stays nil on purpose: the environment must never
				// introduce an implicit outbound path.
				Proxy:                 nil,
				DialContext:           client.dialContext(cfg),
				TLSHandshakeTimeout:   cfg.RequestTimeout,
				ResponseHeaderTimeout: cfg.RequestTimeout,
				DisableCompression:    true,
				ForceAttemptHTTP2:     false,
				TLSClientConfig:       client.tlsClientConfig(),
			},
		}
	}
	return client, nil
}

// tlsClientConfig returns the target TLS settings.
func (c *Client) tlsClientConfig() *tls.Config {
	if c.tlsConfig == nil {
		return nil
	}
	return c.tlsConfig.Clone()
}

// dialContext returns the dialer for the configured path.
func (c *Client) dialContext(cfg ClientConfig) func(context.Context, string, string) (net.Conn, error) {
	if c.proxy != nil {
		return proxyDialContext(*c.proxy, cfg.RequestTimeout, c.tlsConfig)
	}
	dialer := &net.Dialer{Timeout: cfg.RequestTimeout}
	return dialer.DialContext
}

// ProxyConfigured reports whether the client routes through an explicit proxy.
func (c *Client) ProxyConfigured() bool { return c.proxy != nil }

// RequestCount returns the number of HTTP requests the client issued.
func (c *Client) RequestCount() int { return c.requestCounter.value() }

// Query is one history-candles request.
type Query struct {
	InstID   string
	BarParam string
	After    int64
	Limit    int
}

// NewQuery resolves a contract bar literal into an OKX request.
func NewQuery(instID, bar string, after int64, limit int) (Query, error) {
	param, err := BarParam(bar)
	if err != nil {
		return Query{}, err
	}
	return Query{InstID: instID, BarParam: param, After: after, Limit: limit}, nil
}

// HistoryCandles performs one history-candles request and returns the raw
// rows in the order OKX sent them.
func (c *Client) HistoryCandles(ctx context.Context, query Query) ([][]string, error) {
	if err := GuardBarParam(query.BarParam); err != nil {
		return nil, &Error{Category: CategoryProtocol, Detail: err.Error()}
	}
	if query.InstID == "" {
		return nil, &Error{Category: CategoryProtocol, Detail: "instrument id is empty"}
	}
	if query.Limit < 1 || query.Limit > PageLimit {
		return nil, &Error{Category: CategoryProtocol, Detail: "page limit must be between 1 and 100"}
	}
	target, err := c.buildURL(query)
	if err != nil {
		return nil, &Error{Category: CategoryProtocol, Detail: err.Error()}
	}
	body, err := c.fetch(ctx, target)
	if err != nil {
		return nil, err
	}
	return decodeEnvelope(body)
}

// buildURL renders the request URL.
func (c *Client) buildURL(query Query) (string, error) {
	parsed, err := url.Parse(c.baseURL + HistoryPath)
	if err != nil {
		return "", fmt.Errorf("rest base url is not a URL")
	}
	values := parsed.Query()
	values.Set("instId", query.InstID)
	values.Set("bar", query.BarParam)
	values.Set("limit", strconv.Itoa(query.Limit))
	if query.After > 0 {
		values.Set("after", strconv.FormatInt(query.After, 10))
	}
	parsed.RawQuery = values.Encode()
	return parsed.String(), nil
}

// fetch performs the request with the retry policy: a direct request retries
// with exponential backoff, a proxied request fails closed on the first
// failure.
func (c *Client) fetch(ctx context.Context, target string) ([]byte, error) {
	attempts := c.maxAttempts
	var lastErr error
	for attempt := 0; attempt < attempts; attempt++ {
		if attempt > 0 {
			delay := c.backoff * time.Duration(1<<(attempt-1))
			if err := c.clock.Backoff(ctx, delay); err != nil {
				return nil, &Error{Category: CategoryInterrupted, Detail: "context ended"}
			}
		}
		body, err := c.attempt(ctx, target)
		if err == nil {
			return body, nil
		}
		lastErr = err
		if !c.retryable(err) {
			return nil, err
		}
	}
	return nil, lastErr
}

// attempt performs a single HTTP request.
func (c *Client) attempt(ctx context.Context, target string) ([]byte, error) {
	if err := c.limiter.wait(ctx); err != nil {
		return nil, &Error{Category: CategoryInterrupted, Detail: "context ended"}
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, &Error{Category: CategoryProtocol, Detail: "request could not be built"}
	}
	request.Header.Set("Accept", "application/json")
	c.requestCounter.add()
	response, err := c.http.Do(request)
	if err != nil {
		var okxErr *Error
		if errors.As(err, &okxErr) {
			return nil, okxErr
		}
		if c.proxy != nil {
			category := classifyNetError(err)
			if category == CategoryNetwork {
				category = CategoryProxyUnreachable
			}
			return nil, &Error{Category: category}
		}
		return nil, &Error{Category: classifyNetError(err)}
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 8<<20))
	if err != nil {
		if c.proxy != nil {
			return nil, &Error{Category: CategoryProxyInterrupted}
		}
		return nil, &Error{Category: CategoryNetwork}
	}
	if response.StatusCode != http.StatusOK {
		if c.proxy != nil && response.StatusCode == http.StatusProxyAuthRequired {
			return nil, &Error{Category: CategoryProxyAuthFailed}
		}
		return nil, &Error{Category: CategoryHTTPStatus, Detail: "status " + strconv.Itoa(response.StatusCode)}
	}
	return body, nil
}

// retryable reports whether a failure may be retried. A proxied request never
// retries, so a proxy problem can never be answered by a direct connection.
func (c *Client) retryable(err error) bool {
	if c.proxy != nil {
		return false
	}
	var okxErr *Error
	if !errors.As(err, &okxErr) {
		return false
	}
	switch okxErr.Category {
	case CategoryNetwork, CategoryTimeout:
		return true
	case CategoryHTTPStatus:
		return strings.HasPrefix(okxErr.Detail, "status 429") || strings.HasPrefix(okxErr.Detail, "status 5")
	default:
		return false
	}
}

// envelope is the OKX response envelope.
type envelope struct {
	Code string            `json:"code"`
	Msg  string            `json:"msg"`
	Data []json.RawMessage `json:"data"`
}

// decodeEnvelope validates the envelope and turns the rows into strings. A
// row that is not an array of strings becomes a row that the validation layer
// rejects, instead of failing the whole page.
func decodeEnvelope(body []byte) ([][]string, error) {
	var parsed envelope
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, &Error{Category: CategoryProtocol, Detail: "response is not a JSON envelope"}
	}
	if parsed.Code != "0" {
		detail := "code " + parsed.Code
		if parsed.Msg != "" {
			detail += " " + parsed.Msg
		}
		return nil, &Error{Category: CategoryExchangeRejected, Detail: detail}
	}
	rows := make([][]string, 0, len(parsed.Data))
	for _, raw := range parsed.Data {
		rows = append(rows, decodeRow(raw))
	}
	return rows, nil
}

// decodeRow turns one raw row into strings. A field that is not a JSON string
// is prefixed so the validation layer rejects the row.
func decodeRow(raw json.RawMessage) []string {
	var fields []json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return []string{"!" + string(raw)}
	}
	row := make([]string, 0, len(fields))
	for _, field := range fields {
		var text string
		if err := json.Unmarshal(field, &text); err == nil {
			row = append(row, text)
			continue
		}
		row = append(row, "!"+string(field))
	}
	return row
}

// limiter is the global request quota. Every instrument and bar shares it.
type limiter struct {
	interval time.Duration
	clock    Clock
	mu       sync.Mutex
	next     time.Time
}

func newLimiter(interval time.Duration, clock Clock) *limiter {
	return &limiter{interval: interval, clock: clock}
}

// wait blocks until the next request slot is free.
func (l *limiter) wait(ctx context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.clock.Now()
	if l.next.IsZero() {
		l.next = now
	}
	if now.Before(l.next) {
		delay := l.next.Sub(now)
		if err := l.clock.Sleep(ctx, delay); err != nil {
			return err
		}
		now = l.clock.Now()
	}
	l.next = now.Add(l.interval)
	return nil
}
