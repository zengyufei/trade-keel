package okx

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/wsconn"
)

// The OKX keepalive frames. They are JSON strings, not bare words.
const (
	wsPingPayload = `"ping"`
	wsPongPayload = `"pong"`
)

// WSMessageKind classifies one decoded server message.
type WSMessageKind string

const (
	// WSMessageCandle carries candle rows for one subscribed channel.
	WSMessageCandle WSMessageKind = "candle"
	// WSMessageEvent carries a subscription or channel event.
	WSMessageEvent WSMessageKind = "event"
	// WSMessageError carries a connection level error.
	WSMessageError WSMessageKind = "error"
	// WSMessagePing is the server keepalive request.
	WSMessagePing WSMessageKind = "ping"
	// WSMessagePong is the server keepalive answer.
	WSMessagePong WSMessageKind = "pong"
)

// WSMessage is one decoded server message.
type WSMessage struct {
	Kind    WSMessageKind
	Event   string
	Channel string
	InstID  string
	Bar     string
	Rows    [][]string
	Code    string
	Text    string
}

// wsEnvelope is the OKX server message shape.
type wsEnvelope struct {
	Event string `json:"event"`
	Code  string `json:"code"`
	Msg   string `json:"msg"`
	Arg   struct {
		Channel string `json:"channel"`
		InstID  string `json:"instId"`
	} `json:"arg"`
	Data []json.RawMessage `json:"data"`
}

// DecodeWSMessage decodes one server message. A frame that is not a known
// shape is refused with a protocol error, so a broken frame never reaches
// the collector.
func DecodeWSMessage(payload string) (WSMessage, error) {
	trimmed := strings.TrimSpace(payload)
	switch trimmed {
	case "":
		return WSMessage{}, &Error{Category: CategoryProtocol, Detail: "the frame is empty"}
	case wsPingPayload:
		return WSMessage{Kind: WSMessagePing}, nil
	case wsPongPayload:
		return WSMessage{Kind: WSMessagePong}, nil
	}
	var envelope wsEnvelope
	if err := json.Unmarshal([]byte(trimmed), &envelope); err != nil {
		return WSMessage{}, &Error{Category: CategoryProtocol, Detail: "the frame is not a JSON object"}
	}
	message := WSMessage{Event: envelope.Event, Code: envelope.Code, Text: envelope.Msg}
	if envelope.Arg.Channel != "" {
		message.Channel = envelope.Arg.Channel
		message.InstID = envelope.Arg.InstID
		bar, err := BarFromChannel(envelope.Arg.Channel)
		if err != nil {
			return message, &Error{Category: CategoryProtocol, Detail: err.Error()}
		}
		message.Bar = bar
	}
	if envelope.Event == "error" {
		message.Kind = WSMessageError
		return message, nil
	}
	if len(envelope.Data) > 0 {
		message.Kind = WSMessageCandle
		message.Rows = make([][]string, 0, len(envelope.Data))
		for _, raw := range envelope.Data {
			message.Rows = append(message.Rows, decodeRow(raw))
		}
		return message, nil
	}
	message.Kind = WSMessageEvent
	return message, nil
}

// WSChannel is one subscribed channel: one instrument and one bar.
type WSChannel struct {
	InstID string
	Bar    string
}

// WSConfig configures the OKX public WebSocket client.
type WSConfig struct {
	// URL is the wss endpoint of the public channel.
	URL string
	// RequestTimeout bounds the dial and the handshake.
	RequestTimeout time.Duration
	// HeartbeatInterval is the expected interval between frames. The
	// contract marks the real interval as pending calibration.
	HeartbeatInterval time.Duration
	// RequestsPerSecond paces the frames the client sends.
	RequestsPerSecond int
	// Proxy is the explicit outbound proxy. A nil value keeps the direct
	// path; the environment never introduces a third one.
	Proxy *ProxyConfig
	// TLSConfig carries extra trust roots for the endpoint.
	TLSConfig *tls.Config
	// Clock lets tests drive the rate limiter and the backoff.
	Clock Clock
}

// WSClient is the OKX public WebSocket client.
type WSClient struct {
	config  WSConfig
	clock   Clock
	limiter *limiter
}

// ProxyConfigured reports whether the client routes through an explicit proxy.
func (c *WSClient) ProxyConfigured() bool { return c.config.Proxy != nil }

// NewWSClient builds a WebSocket client.
func NewWSClient(cfg WSConfig) (*WSClient, error) {
	if cfg.URL == "" {
		return nil, fmt.Errorf("okx: the websocket url is empty")
	}
	if cfg.RequestTimeout <= 0 {
		return nil, fmt.Errorf("okx: the websocket request timeout must be positive")
	}
	if cfg.RequestsPerSecond <= 0 {
		return nil, fmt.Errorf("okx: the websocket requests per second must be positive")
	}
	clock := cfg.Clock
	if clock == nil {
		clock = realClock{}
	}
	return &WSClient{
		config:  cfg,
		clock:   clock,
		limiter: newLimiter(time.Second/time.Duration(cfg.RequestsPerSecond), clock),
	}, nil
}

// Connect opens the WebSocket connection. When a proxy is configured the
// connection always goes through it, so a proxy failure can never be
// answered by a direct connection.
func (c *WSClient) Connect(ctx context.Context) (*wsconn.Conn, error) {
	if err := c.limiter.wait(ctx); err != nil {
		return nil, &Error{Category: CategoryInterrupted, Detail: "context ended"}
	}
	conn, err := wsconn.Dial(ctx, wsconn.Config{
		URL:         c.config.URL,
		Timeout:     c.config.RequestTimeout,
		TLSConfig:   c.config.TLSConfig,
		DialContext: c.dialContext(),
	})
	if err != nil {
		return nil, c.classify(err)
	}
	return conn, nil
}

// dialContext returns the dialer of the configured outbound path.
func (c *WSClient) dialContext() func(context.Context, string, string) (net.Conn, error) {
	if c.config.Proxy != nil {
		return proxyDialContext(*c.config.Proxy, c.config.RequestTimeout, c.config.TLSConfig)
	}
	dialer := &net.Dialer{Timeout: c.config.RequestTimeout}
	return dialer.DialContext
}

// classify maps a transport failure onto a category without keeping the
// address the failure mentioned.
func (c *WSClient) classify(err error) error {
	var okxErr *Error
	if errors.As(err, &okxErr) {
		return okxErr
	}
	var handshake *wsconn.HandshakeError
	if errors.As(err, &handshake) {
		return &Error{Category: ClassifyWSStatus(handshake.Status)}
	}
	if c.config.Proxy != nil {
		category := classifyNetError(err)
		if category == CategoryNetwork {
			category = CategoryProxyUnreachable
		}
		return &Error{Category: category}
	}
	return &Error{Category: classifyNetError(err)}
}

// ClassifyWSStatus maps an HTTP status seen during the WebSocket handshake
// onto a stable failure category.
func ClassifyWSStatus(status int) string {
	switch {
	case status == 429:
		return CategoryRateLimited
	case status == 401 || status == 403:
		return CategoryAuthFailed
	default:
		return CategoryProtocol
	}
}

// ClassifyWSErrorCode maps an OKX server error code onto a stable failure
// category. The codes are grouped rather than enumerated one by one, so an
// unknown code stays a protocol failure instead of a guessed cause.
func ClassifyWSErrorCode(code string) string {
	switch code {
	case "50011", "50061", "50062", "50013":
		return CategoryRateLimited
	case "60004", "60005", "60006", "60007", "60009", "60011", "60012", "60014":
		return CategoryAuthFailed
	case "60018", "60020", "60024":
		return CategoryDataInvalid
	default:
		return CategoryProtocol
	}
}

// Subscribe sends one subscribe frame for the given channels.
func (c *WSClient) Subscribe(ctx context.Context, conn *wsconn.Conn, channels []WSChannel) error {
	if len(channels) == 0 {
		return nil
	}
	args := make([]map[string]string, 0, len(channels))
	for _, channel := range channels {
		name, err := ChannelName(channel.Bar)
		if err != nil {
			return &Error{Category: CategoryProtocol, Detail: err.Error()}
		}
		if channel.InstID == "" {
			return &Error{Category: CategoryProtocol, Detail: "the instrument id is empty"}
		}
		args = append(args, map[string]string{"channel": name, "instId": channel.InstID})
	}
	payload, err := json.Marshal(map[string]any{"op": "subscribe", "args": args})
	if err != nil {
		return &Error{Category: CategoryProtocol, Detail: "the subscribe frame could not be built"}
	}
	return c.write(ctx, conn, string(payload))
}

// ReplyPing answers the server keepalive request.
func (c *WSClient) ReplyPing(ctx context.Context, conn *wsconn.Conn) error {
	return c.write(ctx, conn, wsPongPayload)
}

// SendPing asks the server for a keepalive answer.
func (c *WSClient) SendPing(ctx context.Context, conn *wsconn.Conn) error {
	return c.write(ctx, conn, wsPingPayload)
}

// write sends one frame under the configured rate limit.
func (c *WSClient) write(ctx context.Context, conn *wsconn.Conn, payload string) error {
	if err := c.limiter.wait(ctx); err != nil {
		return &Error{Category: CategoryInterrupted, Detail: "context ended"}
	}
	if err := conn.WriteMessage(payload); err != nil {
		return &Error{Category: CategoryNetwork, Detail: "the frame could not be written"}
	}
	return nil
}
