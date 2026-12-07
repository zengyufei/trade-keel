package realtime

import (
	"context"
	"errors"
	"io"
	"net"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/wsconn"
)

// connection is one connect, subscribe and read cycle. It fills the
// interrupted interval before it subscribes; the push is never resumed on
// an incomplete backfill.
func (s *Session) connection(ctx context.Context) error {
	// A connection is not resumed until the interrupted interval is filled
	// and the subscribe succeeds. Clear the previous state first so a
	// consumer of Stats never sees a stale resumed flag during a backfill.
	s.setConnected(false)
	s.setResumed(false)
	if err := s.backfillBeforeResume(ctx); err != nil {
		return err
	}
	conn, err := s.options.WebSocket.Connect(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	s.setLiveness(s.liveness.Start())
	s.setConnected(true)
	conn.SetFrameObserver(s.observeFrame)
	channels := make([]okx.WSChannel, 0, len(s.options.InstIDs)*len(s.options.Bars))
	for _, instID := range s.options.InstIDs {
		for _, bar := range s.options.Bars {
			channels = append(channels, okx.WSChannel{InstID: instID, Bar: bar})
		}
	}
	if err := s.options.WebSocket.Subscribe(ctx, conn, channels); err != nil {
		return err
	}
	s.log.Log("feed.subscribed", map[string]string{"channels": lenChannels(channels)})
	s.setResumed(true)
	return s.read(ctx, conn)
}

// observeFrame records that a frame arrived and reports recovery when the
// feed was previously warning or failed.
func (s *Session) observeFrame() {
	s.setLiveness(s.liveness.ObserveFrameState())
}

// backfillBeforeResume fills every channel from the last confirmed closed
// candle. It refuses to resume when a channel still has a gap.
func (s *Session) backfillBeforeResume(ctx context.Context) error {
	for _, instID := range s.options.InstIDs {
		for _, bar := range s.options.Bars {
			from, present, err := storeLatestClosed(ctx, s, instID, bar)
			if err != nil {
				return err
			}
			if !present {
				from = time.Time{}
			}
			if err := s.fillChannel(ctx, instID, bar, from); err != nil {
				return err
			}
			if s.Stats().UnresolvedGaps > 0 {
				s.setResumed(false)
				s.log.Log("feed.backfill_incomplete", map[string]string{
					"inst_id": instID, "bar": bar,
					"gaps": gapCount(s),
				})
				return ErrGapUnresolved
			}
		}
	}
	return nil
}

// ErrGapUnresolved reports that the backfill window still has a hole. The
// session must not resume the push until the next fill closes it.
var ErrGapUnresolved = errors.New("realtime: the backfill window still has a gap")

// read consumes frames, answers keepalives and checks liveness on every
// frame. A broken read ends the connection so the caller can reconnect.
func (s *Session) read(ctx context.Context, conn *wsconn.Conn) error {
	nextPing := s.clock.Now()
	for {
		if ctx.Err() != nil {
			return nil
		}
		// Send the client keepalive when the feed has been quiet for one
		// heartbeat interval. The answer counts as a frame and keeps the
		// connection warm in both directions.
		if now := s.clock.Now(); !now.Before(nextPing) {
			if err := s.options.WebSocket.SendPing(ctx, conn); err != nil {
				return err
			}
			nextPing = now.Add(s.options.Heartbeat)
		}
		// A missing frame must raise the warning and the failure even
		// when no frame ever arrives to wake the reader.
		if state := s.setLiveness(s.liveness.State()); state == LivenessFailed {
			return &okx.Error{Category: okx.CategoryTimeout, Detail: "the feed went silent"}
		}
		_ = conn.SetReadDeadline(readDeadline(s.clock.Now(), nextPing))
		payload, err := conn.ReadMessage()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			// The failure can be crossed while the read blocks: store and
			// log the transition before the connection is torn down.
			if state := s.setLiveness(s.liveness.State()); state == LivenessFailed {
				return &okx.Error{Category: okx.CategoryTimeout, Detail: "the feed went silent"}
			}
			if netErr, ok := err.(net.Error); ok && netErr.Timeout() {
				continue
			}
			if errors.Is(err, io.EOF) || errors.Is(err, wsconn.ErrClosed) {
				return &okx.Error{Category: okx.CategoryNetwork}
			}
			var protocol *wsconn.ProtocolError
			if errors.As(err, &protocol) {
				return &okx.Error{Category: okx.CategoryProtocol}
			}
			return &okx.Error{Category: okx.CategoryNetwork}
		}
		s.setLiveness(s.liveness.State())
		message, err := okx.DecodeWSMessage(payload)
		if err != nil {
			s.reject(err)
			continue
		}
		switch message.Kind {
		case okx.WSMessagePing:
			if err := s.options.WebSocket.ReplyPing(ctx, conn); err != nil {
				return err
			}
		case okx.WSMessagePong:
			// The pong is a sign of life and needs no answer.
		case okx.WSMessageError:
			category := okx.ClassifyWSErrorCode(message.Code)
			s.log.Log("feed.error", map[string]string{"code": message.Code, "error_category": category})
			return &okx.Error{Category: category}
		case okx.WSMessageCandle:
			if err := s.consume(ctx, message); err != nil {
				return err
			}
		case okx.WSMessageEvent:
			// Subscription acknowledgements carry no candle data.
		}
	}
}

// readDeadline wakes the reader before the next keepalive is due, so a
// quiet feed cannot block the ping and the liveness check indefinitely.
func readDeadline(now, nextPing time.Time) time.Time {
	bounded := now.Add(250 * time.Millisecond)
	if nextPing.Before(bounded) {
		bounded = nextPing
	}
	if !bounded.After(now) {
		bounded = now.Add(time.Millisecond)
	}
	return time.Now().Add(bounded.Sub(now))
}

// logState writes the record of a changed liveness state.
func (s *Session) logState(state LivenessState) {
	fields := map[string]string{"state": string(state), "silence": s.liveness.Silence().String()}
	switch state {
	case LivenessDelayed:
		s.log.Log("feed.liveness_warning", fields)
		s.addWarnings(1)
	case LivenessFailed:
		s.log.Log("feed.data_failure", fields)
		s.addWarnings(1)
	case LivenessOK:
		s.log.Log("feed.liveness_recovered", fields)
	}
}

// setLiveness stores a changed state and writes its record exactly once. The
// state is read before the stats lock is taken: Stats also reads the live
// liveness state, so the reverse order would deadlock under a slow reader.
func (s *Session) setLiveness(state LivenessState) LivenessState {
	s.statsMu.Lock()
	previous := s.stats.Liveness
	s.stats.Liveness = state
	s.statsMu.Unlock()
	if state != previous {
		s.logState(state)
	}
	return state
}

// reject records a refused frame. It never logs the payload.
func (s *Session) reject(err error) {
	s.statsMu.Lock()
	s.stats.Rejected++
	s.statsMu.Unlock()
	s.log.Log("frame.rejected", map[string]string{"error_category": errorCategory(err)})
}

func lenChannels(channels []okx.WSChannel) string {
	return itoa(len(channels))
}

func gapCount(s *Session) string {
	return itoa(s.Stats().UnresolvedGaps)
}
