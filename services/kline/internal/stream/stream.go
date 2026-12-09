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
	// before it counts as a slow consumer.
	DefaultSendQueue = 256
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
func (o Options) withDefaults() Options {
	if o.Retention <= 0 {
		o.Retention = DefaultRetention
	}
	if o.SendQueue <= 0 {
		o.SendQueue = DefaultSendQueue
	}
	if o.Heartbeat <= 0 {
		o.Heartbeat = DefaultHeartbeat
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return o
}

// OptionsFromEnvironment reads the three adjustable values from the
// environment. An unset variable keeps the default and an invalid value
// is an error: a mistyped limit is never silently replaced by the
// default, because a silent change of the retained window would change
// the meaning of every cursor.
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
	return options.withDefaults(), nil
}

// logf writes one log line of the server.
func (o Options) logf(format string, args ...any) {
	if o.Logger == nil {
		return
	}
	o.Logger.Printf(format, args...)
}
