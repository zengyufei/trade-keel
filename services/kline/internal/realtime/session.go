package realtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

// The default liveness windows. The contract marks the heartbeat interval
// as pending calibration; these are the stated defaults until it is measured
// against the real OKX feed.
const (
	DefaultHeartbeatInterval = 5 * time.Second
	DefaultFailureWindow     = 30 * time.Second
	DefaultBackoff           = time.Second
	MaxBackoff               = 30 * time.Second
)

// Logger is the caller supplied sink. Log fields are stable and never carry
// a credential, a proxy address or a frame payload.
type Logger interface {
	Log(event string, fields map[string]string)
}

// Options configures one realtime session.
type Options struct {
	REST      *okx.Client
	WebSocket *okx.WSClient
	Conn      *pgwire.Conn
	// Store is the persistence boundary. A nil value builds the
	// PostgreSQL adapter over Conn. A test injects an in-memory store.
	Store   Store
	InstIDs []string
	Bars    []string
	Clock   okx.Clock
	Logger  Logger
	// Warn and Info are the plain text sinks used by the CLI. When Logger
	// is nil, structured records are rendered onto Warn.
	Warn io.Writer
	Info io.Writer
	// Backoff and MaxBackoff bound the exponential reconnect delay.
	Backoff    time.Duration
	MaxBackoff time.Duration
	// Heartbeat is the expected interval between frames. It is also the
	// warning window: a silence of this long raises the warning.
	Heartbeat time.Duration
	// FailureWindow is the silence that enters the data failure state.
	FailureWindow time.Duration
}

// Stats is the observable state of one realtime session.
type Stats struct {
	Connected      bool
	Liveness       LivenessState
	Silence        time.Duration
	Reconnects     int
	Backfills      int
	UnresolvedGaps int
	Warnings       int
	Events         int
	Rejected       int
	Resumed        bool
}

// String renders the state for a status line.
func (s Stats) String() string {
	return fmt.Sprintf("connected=%t liveness=%s silence=%s reconnects=%d backfills=%d unresolved_gaps=%d warnings=%d events=%d rejected=%d resumed=%t",
		s.Connected, s.Liveness, s.Silence, s.Reconnects, s.Backfills, s.UnresolvedGaps,
		s.Warnings, s.Events, s.Rejected, s.Resumed)
}

// Session is one live collection session. A session owns one connection at
// a time; on a failure it closes the connection, fills the gap and only then
// subscribes again.
type Session struct {
	options  Options
	clock    okx.Clock
	liveness *Liveness
	tracker  *tracker
	stats    Stats
	statsMu  sync.Mutex
	log      Logger
	warn     io.Writer
	store    Store
}

// New builds a realtime session.
func New(options Options) *Session {
	clock := options.Clock
	if clock == nil {
		clock = okx.RealClock()
	}
	if options.Warn == nil {
		options.Warn = io.Discard
	}
	if options.Info == nil {
		options.Info = io.Discard
	}
	if options.Backoff <= 0 {
		options.Backoff = DefaultBackoff
	}
	if options.MaxBackoff <= 0 {
		options.MaxBackoff = MaxBackoff
	}
	if options.Heartbeat <= 0 {
		options.Heartbeat = DefaultHeartbeatInterval
	}
	if options.FailureWindow <= 0 {
		options.FailureWindow = DefaultFailureWindow
	}
	if options.Store == nil {
		options.Store = pgStore{conn: options.Conn}
	}
	logger := options.Logger
	if logger == nil {
		logger = &textLogger{out: options.Warn}
	}
	liveness := NewLiveness(clock, options.Heartbeat, options.FailureWindow)
	liveness.Start()
	return &Session{
		options:  options,
		clock:    clock,
		liveness: liveness,
		tracker:  newTracker(),
		log:      logger,
		warn:     options.Warn,
		store:    options.Store,
		stats: Stats{
			Liveness: LivenessOK,
		},
	}
}

// Stats returns a snapshot of the observable state.
func (s *Session) Stats() Stats {
	s.statsMu.Lock()
	snapshot := s.stats
	s.statsMu.Unlock()
	snapshot.Liveness = s.liveness.State()
	snapshot.Silence = s.liveness.Silence()
	return snapshot
}

// Liveness returns the session liveness tracker.
func (s *Session) Liveness() *Liveness { return s.liveness }

// Events returns the final close events emitted so far.
func (s *Session) Events() []CandleEvent { return s.tracker.events() }

// Run fills the initial closed window, opens the feed and keeps it alive
// until the context ends. Every reconnect follows the same order: fill the
// gap, verify that it is complete, then subscribe.
func (s *Session) Run(ctx context.Context) error {
	if err := s.initialFill(ctx); err != nil {
		return err
	}
	backoff := s.options.Backoff
	for {
		if ctx.Err() != nil {
			return nil
		}
		err := s.connection(ctx)
		if ctx.Err() != nil || errors.Is(err, context.Canceled) {
			return nil
		}
		s.setConnected(false)
		s.setResumed(false)
		s.incrementReconnects()
		s.addWarnings(1)
		category := errorCategory(err)
		s.log.Log("feed.disconnected", map[string]string{"error_category": category})
		if err := s.clock.Backoff(ctx, backoff); err != nil {
			return nil
		}
		backoff = nextBackoff(backoff, s.options.MaxBackoff)
	}
}

// nextBackoff doubles the delay up to the configured maximum.
func nextBackoff(current, maximum time.Duration) time.Duration {
	if current >= maximum {
		return maximum
	}
	doubled := current * 2
	if doubled > maximum {
		return maximum
	}
	return doubled
}

// textLogger renders stable fields onto a plain writer.
type textLogger struct {
	out io.Writer
	mu  sync.Mutex
}

func (l *textLogger) Log(event string, fields map[string]string) {
	keys := make([]string, 0, len(fields))
	for key := range fields {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var line strings.Builder
	line.WriteString(event)
	for _, key := range keys {
		line.WriteString(" ")
		line.WriteString(key)
		line.WriteString("=")
		line.WriteString(fields[key])
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	fmt.Fprintln(l.out, strings.TrimSpace(line.String()))
}
