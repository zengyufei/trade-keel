// Package realtime drives the OKX WebSocket collection: it keeps the feed
// alive, fills the interrupted interval before it resumes the push, and
// separates an unfinished update from the final close of one candle.
package realtime

import (
	"sync"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
)

// LivenessState is the state of the live feed. It is the internal
// connection liveness, not the contract data_health of the market data
// contract: that one belongs to the consumer facing outputs of #29 and #33.
type LivenessState string

const (
	// LivenessOK means a frame arrived within the warning window.
	LivenessOK LivenessState = "ok"
	// LivenessDelayed means no frame arrived for the warning window.
	LivenessDelayed LivenessState = "delayed"
	// LivenessFailed means no frame arrived for the failure window: the
	// feed is in the explicit data failure state.
	LivenessFailed LivenessState = "failed"
)

// Liveness tracks the time of the last frame. Every frame counts, whatever
// its kind: the feed is alive while the connection speaks.
type Liveness struct {
	clock        okx.Clock
	warnAfter    time.Duration
	failureAfter time.Duration
	mutex        sync.Mutex
	lastFrame    time.Time
	armed        bool
}

// NewLiveness builds a liveness tracker. The warning window is the moment
// the feed is reported as delayed and the failure window is the moment it
// enters the data failure state.
func NewLiveness(clock okx.Clock, warnAfter, failureAfter time.Duration) *Liveness {
	return &Liveness{clock: clock, warnAfter: warnAfter, failureAfter: failureAfter}
}

// Start arms the tracker at the current time. A session arms it when the
// connection is established, before the first frame arrives.
func (l *Liveness) Start() LivenessState {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	l.lastFrame = l.clock.Now()
	l.armed = true
	return LivenessOK
}

// ObserveFrame records that a frame arrived.
func (l *Liveness) ObserveFrame() {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	l.lastFrame = l.clock.Now()
	l.armed = true
}

// ObserveFrameState records a frame and returns the state after that frame.
func (l *Liveness) ObserveFrameState() LivenessState {
	l.ObserveFrame()
	return l.State()
}

// LastFrame returns the time of the last frame and whether one arrived.
func (l *Liveness) LastFrame() (time.Time, bool) {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	return l.lastFrame, l.armed
}

// Silence returns the time since the last frame.
func (l *Liveness) Silence() time.Duration {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	if !l.armed {
		return 0
	}
	return l.clock.Now().Sub(l.lastFrame)
}

// State returns the current liveness state. The warning window is reached
// at exactly the warning duration and the failure window at exactly the
// failure duration.
func (l *Liveness) State() LivenessState {
	silence := l.Silence()
	switch {
	case silence >= l.failureAfter:
		return LivenessFailed
	case silence >= l.warnAfter:
		return LivenessDelayed
	default:
		return LivenessOK
	}
}
