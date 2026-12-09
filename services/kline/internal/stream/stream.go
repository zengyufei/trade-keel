// Package stream serves the WebSocket subscription surface of the market
// data contract.
//
// The package owns the transport and the semantics of section 9.2 of the
// contract: the closed frame set, the per channel cursor, the retained
// event window, the cursor_expired rejection, the slow consumer error and
// the heartbeat. It never invents a frame, a field or an error code that
// the contract does not list.
//
// The package depends on the standard library and on the contract package
// only, so the wire format of the subscription surface can never drift
// from the frozen schema of the REST surface.
package stream

import (
	"fmt"
	"log"
	"os"
	"strconv"
	"time"
)

// Path is the path of the WebSocket subscription surface.
const Path = "/api/v1/stream"

// timeLayout is the contract time format: RFC3339 UTC with second
// precision and a Z suffix.
const timeLayout = "2006-01-02T15:04:05Z"

// The stable codes of the subscription surface. Every code is one the
// contract lists; a code outside this set is never sent.
const (
	// CodeCursorExpired reports a cursor that the retained window no
	// longer covers.
	CodeCursorExpired = "cursor_expired"
	// CodeSlowConsumer reports a connection that did not keep up with the
	// send queue.
	CodeSlowConsumer = "slow_consumer"
)

// The defaults of the three values the contract marks as not frozen. Every
// default is adjustable through the environment, so a deployment can
// change a value without a new build.
const (
	// DefaultRetention is the number of events one channel keeps. It is
	// the size of the window a cursor may still point into.
	DefaultRetention = 1024
	// DefaultSendQueue is the number of frames one connection buffers
	// before it counts as a slow consumer. It is twice the retained
	// window: a cursor inside the window must be replayable in full, and
	// the events that arrive during a replay need room as well.
	DefaultSendQueue = 2048
	// DefaultHeartbeat is the interval between two heartbeats. A
	// consumer that misses three intervals treats the connection as
	// dead.
	DefaultHeartbeat = 15 * time.Second
)

// The environment variables of the three adjustable values.
const (
	// RetentionEnv sets the retained events of one channel.
	RetentionEnv = "TRADE_KEEL_STREAM_RETENTION"
	// SendQueueEnv sets the buffered frames of one connection.
	SendQueueEnv = "TRADE_KEEL_STREAM_SEND_QUEUE"
	// HeartbeatEnv sets the heartbeat interval in seconds.
	HeartbeatEnv = "TRADE_KEEL_STREAM_HEARTBEAT_SECONDS"
)

// Options configures the subscription server.
type Options struct {
	// Retention is the number of events one channel keeps. A cursor that
	// points before the retained window is refused with cursor_expired.
	Retention int
	// SendQueue is the number of frames one connection buffers. A
	// connection that fills the queue is closed with slow_consumer.
	SendQueue int
	// Heartbeat is the interval between two heartbeats.
	Heartbeat time.Duration
	// Now is the clock of the server. A nil value uses the wall clock.
	Now func() time.Time
	// Logger is the log sink. A nil value discards the log lines.
	Logger *log.Logger
}

// withDefaults fills the unset values of the options.
//
// The send queue is never smaller than the retained window: a cursor
// inside the window must be servable, and a replay that fills the queue
// would close a connection the contract says has to be served. A queue
// that states a smaller value is raised to the retained window, which is
// the safe direction: it uses more memory and never loses an event.
func (o Options) withDefaults() Options {
	if o.Retention <= 0 {
		o.Retention = DefaultRetention
	}
	if o.SendQueue <= 0 {
		o.SendQueue = DefaultSendQueue
	}
	if o.SendQueue < o.Retention {
		o.SendQueue = o.Retention
	}
	if o.Heartbeat <= 0 {
		o.Heartbeat = DefaultHeartbeat
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return o
}

// Validate reports an option set the contract cannot be served with. The
// send queue must be at least the retained window, because a cursor
// inside the window has to be replayable in full.
func (o Options) Validate() error {
	if o.Retention < 1 {
		return fmt.Errorf("the retained window must hold at least one event")
	}
	if o.SendQueue < o.Retention {
		return fmt.Errorf("the send queue (%d) must not be smaller than the retained window (%d)", o.SendQueue, o.Retention)
	}
	if o.Heartbeat <= 0 {
		return fmt.Errorf("the heartbeat interval must be positive")
	}
	return nil
}

// OptionsFromEnvironment reads the three adjustable values from the
// environment. An unset variable keeps the default and an invalid value
// is an error: a mistyped limit is never silently replaced by the
// default, because a silent change of the retained window would change
// the meaning of every cursor. A stated send queue that is smaller than
// the stated retained window is refused as well.
func OptionsFromEnvironment() (Options, error) {
	options := Options{}
	if value, present := os.LookupEnv(RetentionEnv); present && value != "" {
		retention, err := strconv.Atoi(value)
		if err != nil || retention < 1 {
			return Options{}, fmt.Errorf("environment variable %s must be a positive number", RetentionEnv)
		}
		options.Retention = retention
	}
	if value, present := os.LookupEnv(SendQueueEnv); present && value != "" {
		queue, err := strconv.Atoi(value)
		if err != nil || queue < 1 {
			return Options{}, fmt.Errorf("environment variable %s must be a positive number", SendQueueEnv)
		}
		options.SendQueue = queue
	}
	if value, present := os.LookupEnv(HeartbeatEnv); present && value != "" {
		seconds, err := strconv.Atoi(value)
		if err != nil || seconds < 1 {
			return Options{}, fmt.Errorf("environment variable %s must be a positive number of seconds", HeartbeatEnv)
		}
		options.Heartbeat = time.Duration(seconds) * time.Second
	}
	// The stated values are checked before the defaults are applied: a
	// send queue that states a smaller value than the retained window is
	// a deployment error, not something to raise silently.
	if options.Retention > 0 && options.SendQueue > 0 && options.SendQueue < options.Retention {
		return Options{}, fmt.Errorf("environment variable %s (%d) must not be smaller than %s (%d)",
			SendQueueEnv, options.SendQueue, RetentionEnv, options.Retention)
	}
	options = options.withDefaults()
	if err := options.Validate(); err != nil {
		return Options{}, err
	}
	return options, nil
}

// logf writes one log line of the server.
func (o Options) logf(format string, args ...any) {
	if o.Logger == nil {
		return
	}
	o.Logger.Printf(format, args...)
}
