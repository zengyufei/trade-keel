package realtime

import (
	"context"
	"sync"
	"testing"
	"time"
)

type fakeClock struct {
	mu       sync.Mutex
	now      time.Time
	sleeps   []time.Duration
	backoffs []time.Duration
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)}
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Sleep(ctx context.Context, duration time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	c.sleeps = append(c.sleeps, duration)
	c.mu.Unlock()
	timer := time.NewTimer(time.Millisecond)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (c *fakeClock) Backoff(ctx context.Context, duration time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.backoffs = append(c.backoffs, duration)
	return nil
}

func (c *fakeClock) advance(duration time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(duration)
}

func TestLivenessBoundaries(t *testing.T) {
	clock := newFakeClock()
	liveness := NewLiveness(clock, 5*time.Second, 30*time.Second)
	liveness.Start()
	cases := []struct {
		name  string
		wait  time.Duration
		state LivenessState
	}{
		{"4.9s", 4900 * time.Millisecond, LivenessOK},
		{"5.0s", 100 * time.Millisecond, LivenessDelayed},
		{"29.9s", 24*time.Second + 900*time.Millisecond, LivenessDelayed},
		{"30.0s", 100 * time.Millisecond, LivenessFailed},
	}
	for _, tc := range cases {
		clock.advance(tc.wait)
		if got := liveness.State(); got != tc.state {
			t.Fatalf("%s: state=%s, want %s", tc.name, got, tc.state)
		}
	}
}

func TestAnyFrameCountsAsLifeAndRecoveryClearsFailure(t *testing.T) {
	clock := newFakeClock()
	liveness := NewLiveness(clock, 5*time.Second, 30*time.Second)
	liveness.Start()
	clock.advance(30 * time.Second)
	if got := liveness.State(); got != LivenessFailed {
		t.Fatalf("state=%s, want failed", got)
	}
	// A pong, a subscription acknowledgement or any other frame is a sign
	// of life; the tracker does not inspect the frame kind.
	liveness.ObserveFrame()
	if got := liveness.State(); got != LivenessOK {
		t.Fatalf("state=%s, want ok after a frame", got)
	}
	last, present := liveness.LastFrame()
	if !present || !last.Equal(clock.Now()) {
		t.Fatalf("last_frame=%v present=%t", last, present)
	}
}

// liveClock is the wall clock without the fake sleep. A live WebSocket test
// must not make the client sleep 200ms for each of six subscribe writes.
type liveClock struct{}

func (liveClock) Now() time.Time { return time.Now() }

func (liveClock) Sleep(ctx context.Context, duration time.Duration) error {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (liveClock) Backoff(ctx context.Context, duration time.Duration) error {
	return liveClock{}.Sleep(ctx, duration)
}

func TestNextBackoffCapsAtMaximum(t *testing.T) {
	got := nextBackoff(time.Second, 30*time.Second)
	if got != 2*time.Second {
		t.Fatalf("backoff=%s, want 2s", got)
	}
	if got := nextBackoff(30*time.Second, 30*time.Second); got != 30*time.Second {
		t.Fatalf("backoff=%s, want the 30s cap", got)
	}
}
