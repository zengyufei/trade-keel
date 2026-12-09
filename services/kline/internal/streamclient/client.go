package streamclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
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

// ErrHeartbeatTimeout reports that the consumer saw no heartbeat frame
// for three heartbeat intervals. The contract treats that as a dead
// connection, so the consumer has to restore the channel.
var ErrHeartbeatTimeout = errors.New("streamclient: no heartbeat for three intervals")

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
	// It is only used when no heartbeat interval is configured.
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
	// MaxStoredCandles is the number of merged candles one channel
	// keeps. The oldest candles are dropped beyond it, so a long running
	// consumer does not grow without bound; a dropped candle is read
	// again by the next REST backfill.
	MaxStoredCandles int
}

// withDefaults fills the unset values of the configuration.
func (c Config) withDefaults() Config {
	if c.Timeout <= 0 {
		// The default is longer than three intervals of the default
		// server heartbeat, so a quiet channel never looks like a dead
		// connection to a consumer that states no heartbeat interval.
		c.Timeout = 60 * time.Second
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
	if c.MaxStoredCandles <= 0 {
		c.MaxStoredCandles = 5000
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
	// lastHeartbeat is the moment the consumer last saw a heartbeat
	// frame. Only heartbeats count as a sign of life: a server that
	// stops its heartbeats while it keeps pushing events is a dead
	// connection by the contract.
	lastHeartbeat time.Time
}

// New builds the consumer.
func New(config Config) *Client {
	config = config.withDefaults()
	return &Client{
		config: config,
		states: make(map[Channel]*State),
		store:  NewStoreWithLimit(config.MaxStoredCandles),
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
	c.lastHeartbeat = time.Now()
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
		c.mu.Lock()
		last := c.lastHeartbeat
		c.mu.Unlock()
		wait = time.Until(last.Add(3 * c.config.HeartbeatInterval))
		if wait <= 0 {
			c.dropConnection(conn)
			return Frame{}, ErrHeartbeatTimeout
		}
	}
	deadline := time.Now().Add(wait)
	if err := conn.SetReadDeadline(deadline); err != nil {
		return Frame{}, err
	}
	payload, err := conn.ReadMessage()
	if err != nil {
		c.dropConnection(conn)
		if c.config.HeartbeatInterval > 0 && isTimeout(err) {
			// The read deadline is the moment three heartbeat intervals
			// have passed without a heartbeat frame, so a timeout here
			// is the dead connection of the contract.
			return Frame{}, ErrHeartbeatTimeout
		}
		return Frame{}, err
	}
	frame, err := parseFrame([]byte(payload))
	if err != nil {
		return Frame{}, err
	}
	if frame.Type != "" && frame.Type != opHeartbeat && !compatibleVersion(frame.ContractVersion) {
		return Frame{}, ErrIncompatibleContract
	}
	if frame.Type == opHeartbeat {
		c.mu.Lock()
		c.lastHeartbeat = time.Now()
		c.mu.Unlock()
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

// isTimeout reports whether a read failed because the deadline passed.
func isTimeout(err error) bool {
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	return errors.Is(err, os.ErrDeadlineExceeded)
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
	max     int
}

// NewStore builds an empty store with the default bound.
func NewStore() *Store { return NewStoreWithLimit(5000) }

// NewStoreWithLimit builds an empty store that keeps at most max candles
// per channel.
func NewStoreWithLimit(max int) *Store {
	if max <= 0 {
		max = 5000
	}
	return &Store{candles: make(map[string]Candle), max: max}
}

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
		s.pruneLocked(channel)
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
	s.pruneLocked(channel)
	return true
}

// pruneLocked drops the oldest candles of one channel when the channel
// grew past its bound. The pruning runs at a quarter above the bound, so
// a long running consumer does not pay for it on every candle.
func (s *Store) pruneLocked(channel Channel) {
	prefix := channel.InstID + "|" + channel.Bar + "|"
	keys := make([]string, 0, len(s.candles))
	for key := range s.candles {
		if strings.HasPrefix(key, prefix) {
			keys = append(keys, key)
		}
	}
	if len(keys) <= s.max+s.max/4 {
		return
	}
	sort.Strings(keys)
	for _, key := range keys[:len(keys)-s.max] {
		delete(s.candles, key)
	}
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
