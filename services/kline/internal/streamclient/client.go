package streamclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/wsconn"
)

// ErrIncompatibleContract reports a frame of a version the consumer may
// not depend on. The consumer refuses the data instead of guessing the
// meaning of a field.
var ErrIncompatibleContract = errors.New("streamclient: the frame states an incompatible contract version")

// SequenceGapError reports a sequence number the consumer did not receive.
// The consumer must restore the channel through REST before processing
// this event or later events.
type SequenceGapError struct {
	// Channel is the channel where the event was missing.
	Channel Channel
	// Expected is the next sequence number the consumer expected.
	Expected int64
	// Received is the sequence number that arrived.
	Received int64
}

// Error renders the sequence gap without including event payload data.
func (e *SequenceGapError) Error() string {
	return fmt.Sprintf("streamclient: sequence gap on %s: expected %d, received %d", e.Channel.String(), e.Expected, e.Received)
}

// Config configures the consumer.
type Config struct {
	// URL is the ws endpoint of the subscription surface.
	URL string
	// HTTPBaseURL is the base URL of the REST query of the contract.
	HTTPBaseURL string
	// Timeout bounds the dial, the handshake and the read of one frame.
	Timeout time.Duration
	// Now is the clock of the consumer.
	Now func() time.Time
	// Logger is the log sink. A nil value discards the log lines.
	Logger *log.Logger
	// InitialBackfillBars is the number of bars the first backfill
	// window covers.
	InitialBackfillBars int
	// MaxBackfillBars is the largest number of bars a backfill window
	// may cover.
	MaxBackfillBars int
	// HeartbeatInterval is the interval the server sends its heartbeats
	// with. The consumer treats three missed intervals as a dead
	// connection, so the read of one frame waits three intervals.
	HeartbeatInterval time.Duration
	// HistoryLimit is the limit the REST query states. A window that
	// asks for more bars than the limit is refused, so the consumer
	// splits it.
	HistoryLimit int
}

// withDefaults fills the unset values of the configuration.
func (c Config) withDefaults() Config {
	if c.Timeout <= 0 {
		c.Timeout = 10 * time.Second
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	if c.InitialBackfillBars <= 0 {
		c.InitialBackfillBars = 100
	}
	if c.MaxBackfillBars <= 0 {
		c.MaxBackfillBars = 5000
	}
	if c.HistoryLimit <= 0 {
		c.HistoryLimit = 5000
	}
	return c
}

// State is what the consumer remembers about one channel between two
// connections: the last sequence number it processed and the last closed
// candle it confirmed.
type State struct {
	// LastSeq is the greatest sequence number the consumer processed on
	// the channel.
	LastSeq int64
	// LastClosedOpenTime is the open_time of the last closed candle the
	// consumer confirmed. It is the start of the REST backfill window.
	LastClosedOpenTime string
	// LastEventID is the identity of the last processed event.
	LastEventID string
}

// Client is one consumer connection to the subscription surface.
type Client struct {
	config Config
	mu     sync.Mutex
	conn   *wsconn.Conn
	states map[Channel]*State
	store  *Store
}

// New builds the consumer.
func New(config Config) *Client {
	return &Client{
		config: config.withDefaults(),
		states: make(map[Channel]*State),
		store:  NewStore(),
	}
}

// Store returns the merged candles of the consumer. The store holds one
// row per candle key, so a duplicate event never appears twice.
func (c *Client) Store() *Store { return c.store }

// Connect opens the connection of the consumer.
func (c *Client) Connect(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.conn != nil {
		return nil
	}
	conn, err := wsconn.Dial(ctx, wsconn.Config{URL: c.config.URL, Timeout: c.config.Timeout})
	if err != nil {
		return fmt.Errorf("streamclient: the connection failed: %w", err)
	}
	c.conn = conn
	return nil
}

// Close ends the connection of the consumer.
func (c *Client) Close() error {
	c.mu.Lock()
	conn := c.conn
	c.conn = nil
	c.mu.Unlock()
	if conn == nil {
		return nil
	}
	return conn.Close()
}

// Connected reports whether the consumer holds a connection.
func (c *Client) Connected() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.conn != nil
}

// EnsureConnected opens the connection when it is not open.
func (c *Client) EnsureConnected(ctx context.Context) error {
	if c.Connected() {
		return nil
	}
	return c.Connect(ctx)
}

// Subscribe sends the subscribe frame of one channel. A nil cursor asks
// the server for the new events only.
func (c *Client) Subscribe(ctx context.Context, channel Channel, cursor *int64) error {
	payload, err := subscribeFrame(channel, cursor)
	if err != nil {
		return err
	}
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return errors.New("streamclient: the consumer is not connected")
	}
	if err := conn.WriteMessage(string(payload)); err != nil {
		return fmt.Errorf("streamclient: the subscribe frame could not be written: %w", err)
	}
	return nil
}

// Unsubscribe sends the unsubscribe frame of one channel.
func (c *Client) Unsubscribe(ctx context.Context, channel Channel) error {
	payload, err := marshalFrame(map[string]any{
		"op":       opUnsubscribe,
		"channels": []map[string]any{{"channel": "kline", "instId": channel.InstID, "bar": channel.Bar}},
	})
	if err != nil {
		return err
	}
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return errors.New("streamclient: the consumer is not connected")
	}
	return conn.WriteMessage(string(payload))
}

// Next reads one frame of the server. An event is merged into the store
// and updates the state of its channel before the frame is returned.
func (c *Client) Next(ctx context.Context) (Frame, error) {
	c.mu.Lock()
	conn := c.conn
	c.mu.Unlock()
	if conn == nil {
		return Frame{}, errors.New("streamclient: the consumer is not connected")
	}
	// The read deadline is a transport timeout and must use the real
	// clock: the injected clock of the configuration only renders the
	// contract timestamps. A consumer that states the heartbeat interval
	// waits three intervals, which is the rule of the contract for a
	// dead connection.
	wait := c.config.Timeout
	if c.config.HeartbeatInterval > 0 {
		wait = 3 * c.config.HeartbeatInterval
	}
	deadline := time.Now().Add(wait)
	if err := conn.SetReadDeadline(deadline); err != nil {
		return Frame{}, err
	}
	payload, err := conn.ReadMessage()
	if err != nil {
		c.dropConnection(conn)
		return Frame{}, err
	}
	frame, err := parseFrame([]byte(payload))
	if err != nil {
		return Frame{}, err
	}
	if frame.Type != "" && frame.Type != opHeartbeat && !compatibleVersion(frame.ContractVersion) {
		return Frame{}, ErrIncompatibleContract
	}
	if frame.Type == typeKlineUpdate || frame.Type == typeKlineClosed || frame.Type == typeServiceStatus {
		if err := c.applyEvent(frame); err != nil {
			return Frame{}, err
		}
	} else if frame.Type != "" && frame.Type != opHeartbeat {
		return Frame{}, fmt.Errorf("streamclient: the frame type %q is not part of the contract", frame.Type)
	}
	return frame, nil
}

// dropConnection forgets a connection after a failed read. A later Restore
// must create a new transport rather than mistake the closed socket for a
// live connection.
func (c *Client) dropConnection(conn *wsconn.Conn) {
	c.mu.Lock()
	if c.conn == conn {
		c.conn = nil
	}
	c.mu.Unlock()
	_ = conn.Close()
}

// applyEvent merges one event into the store and updates the state of its
// channel.
func (c *Client) applyEvent(frame Frame) error {
	channel := Channel{InstID: frame.InstID, Bar: frame.Bar}
	c.mu.Lock()
	state, present := c.states[channel]
	if !present {
		state = &State{}
		c.states[channel] = state
	}
	if state.LastSeq > 0 && frame.Seq > state.LastSeq+1 {
		expected := state.LastSeq + 1
		c.mu.Unlock()
		return &SequenceGapError{Channel: channel, Expected: expected, Received: frame.Seq}
	}
	if frame.Seq > state.LastSeq {
		state.LastSeq = frame.Seq
	}
	state.LastEventID = frame.EventID
	c.mu.Unlock()
	if frame.Candle == nil {
		return nil
	}
	c.store.Merge(channel, *frame.Candle)
	if frame.Candle.State == "closed" {
		c.mu.Lock()
		if frame.Candle.OpenTime > state.LastClosedOpenTime {
			state.LastClosedOpenTime = frame.Candle.OpenTime
		}
		c.mu.Unlock()
	}
	return nil
}

// State returns the state of one channel.
func (c *Client) State(channel Channel) State {
	c.mu.Lock()
	defer c.mu.Unlock()
	state, present := c.states[channel]
	if !present {
		return State{}
	}
	return *state
}

// Store holds the merged candles of the consumer. One candle key is one
// row, and the row carries the greatest revision the consumer has seen.
type Store struct {
	mu      sync.Mutex
	candles map[string]Candle
}

// NewStore builds an empty store.
func NewStore() *Store { return &Store{candles: make(map[string]Candle)} }

// Merge stores one candle. It reports whether the candle changed the
// store.
//
// The rules are the ones of section 3 of the contract: the greatest
// revision of one candle key wins, a closed candle never falls back to a
// provisional one, and a repeated event with the same revision changes
// nothing.
func (s *Store) Merge(channel Channel, candle Candle) bool {
	key := candle.Key(channel)
	s.mu.Lock()
	defer s.mu.Unlock()
	existing, present := s.candles[key]
	if !present {
		s.candles[key] = candle
		return true
	}
	if candle.Revision < existing.Revision {
		return false
	}
	if candle.Revision == existing.Revision {
		if candle.State == "closed" && existing.State != "closed" {
			s.candles[key] = candle
			return true
		}
		return false
	}
	if existing.State == "closed" && candle.State == "provisional" {
		return false
	}
	s.candles[key] = candle
	return true
}

// Candles returns the stored candles of one channel, ordered by the
// open_time.
func (s *Store) Candles(channel Channel) []Candle {
	prefix := channel.InstID + "|" + channel.Bar + "|"
	s.mu.Lock()
	defer s.mu.Unlock()
	candles := make([]Candle, 0, len(s.candles))
	for key, candle := range s.candles {
		if strings.HasPrefix(key, prefix) {
			candles = append(candles, candle)
		}
	}
	sort.Slice(candles, func(first, second int) bool {
		return candles[first].OpenTime < candles[second].OpenTime
	})
	return candles
}

// Count returns the number of stored candles of one channel.
func (s *Store) Count(channel Channel) int { return len(s.Candles(channel)) }

// marshalFrame renders one client frame.
func marshalFrame(value any) ([]byte, error) {
	payload, err := json.Marshal(value)
	if err != nil {
		return nil, fmt.Errorf("streamclient: the frame could not be encoded: %w", err)
	}
	return payload, nil
}
