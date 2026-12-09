package stream

import (
	"bufio"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/instrument"
	"github.com/zengyufei/trade-keel/services/kline/internal/wsconn"
)

// Server serves the WebSocket subscription surface.
type Server struct {
	broker  *Broker
	options Options
}

// NewServer builds the subscription server. The broker of the server is
// the place where the collector publishes its events.
func NewServer(options Options) *Server {
	options = options.withDefaults()
	return &Server{broker: NewBroker(options), options: options}
}

// Broker returns the broker of the server, so a publisher can hand its
// events to the subscribed connections.
func (s *Server) Broker() *Broker { return s.broker }

// frameSink writes the frames of one connection. The server writes through
// the interface, so a test can replace the socket with a sink that blocks
// and exercise the slow consumer path without a network.
type frameSink interface {
	// WriteFrame writes one text frame.
	WriteFrame(payload []byte) error
	// WriteControl writes one control frame.
	WriteControl(opcode byte, payload []byte) error
	// Close closes the transport.
	Close() error
}

// connSink writes the frames of one socket connection.
type connSink struct {
	conn net.Conn
	mu   sync.Mutex
}

// WriteFrame writes one text frame. A server frame is never masked.
func (s *connSink) WriteFrame(payload []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return wsconn.WriteFrame(s.conn, wsconn.Frame{Final: true, Opcode: wsconn.OpText, Payload: payload}, false)
}

// WriteControl writes one control frame. A server frame is never masked.
func (s *connSink) WriteControl(opcode byte, payload []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return wsconn.WriteFrame(s.conn, wsconn.Frame{Final: true, Opcode: opcode, Payload: payload}, false)
}

// Close closes the socket.
func (s *connSink) Close() error { return s.conn.Close() }

// ServeHTTP upgrades one request to a WebSocket connection and serves the
// subscription surface on it.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		s.writeError(w, contract.NewError(contract.StatusMethodNotAllowed, contract.CodeInvalidRequest))
		return
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		s.writeError(w, contract.BadRequest(contract.CodeInvalidRequest))
		return
	}
	if r.Header.Get("Sec-WebSocket-Key") == "" {
		s.writeError(w, contract.BadRequest(contract.CodeInvalidRequest))
		return
	}
	if version := r.Header.Get(contract.VersionHeader); version != "" && !contract.Compatible(version) {
		s.writeError(w, contract.Conflict(contract.CodeContractVersionUnsupported))
		return
	}
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		s.writeError(w, contract.NewError(contract.StatusInternalServerError, contract.CodeInvalidRequest))
		return
	}
	conn, buffered, err := hijacker.Hijack()
	if err != nil {
		s.options.logf("stream handshake failed: %v", err)
		return
	}
	accept := wsconn.AcceptKey(r.Header.Get("Sec-WebSocket-Key"))
	response := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, err := conn.Write([]byte(response)); err != nil {
		_ = conn.Close()
		return
	}
	client := newConnection(s, &connSink{conn: conn})
	go client.writeLoop()
	go client.heartbeatLoop()
	client.readLoop(buffered.Reader)
}

// writeError renders the error envelope of the contract. The message is
// the fixed short sentence of the stable code, so the answer never carries
// a path, a SQL fragment or a credential.
func (s *Server) writeError(w http.ResponseWriter, apiErr *contract.APIError) {
	envelope := apiErr.Envelope("", serverTime(s.options.Now()))
	body, err := contract.MarshalError(envelope)
	if err != nil {
		http.Error(w, `{"error":{"code":"invalid_request"}}`, contract.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set(contract.VersionHeader, contract.Version)
	w.WriteHeader(apiErr.Status)
	_, _ = w.Write(append(body, '\n'))
}

// connection is one subscribed client.
type connection struct {
	server      *Server
	sink        frameSink
	out         chan []byte
	closed      chan struct{}
	drainSignal chan struct{}
	closeOnce   sync.Once
	slow        atomic.Bool
	closing     atomic.Bool
	heartbeats  atomic.Int64
	mu          sync.Mutex
	subscribed  map[Key]bool
}

// newConnection builds the connection state of one client.
func newConnection(server *Server, sink frameSink) *connection {
	return &connection{
		server:      server,
		sink:        sink,
		out:         make(chan []byte, server.options.SendQueue),
		closed:      make(chan struct{}),
		drainSignal: make(chan struct{}, 1),
	}
}

// Deliver queues one frame for the connection. The queue never blocks: a
// connection that filled its queue is a slow consumer and is closed with
// the slow_consumer error instead of losing an event silently.
func (c *connection) Deliver(payload []byte) {
	if c.slow.Load() || c.closing.Load() {
		return
	}
	select {
	case c.out <- payload:
	default:
		c.slow.Store(true)
	}
}

// readLoop reads the frames of the client until the connection ends.
func (c *connection) readLoop(reader *bufio.Reader) {
	defer c.close()
	for {
		frame, err := wsconn.ReadFrame(reader)
		if err != nil {
			return
		}
		switch frame.Opcode {
		case wsconn.OpClose:
			return
		case wsconn.OpPing:
			if err := c.sink.WriteControl(wsconn.OpPong, frame.Payload); err != nil {
				return
			}
			continue
		case wsconn.OpPong:
			continue
		case wsconn.OpText, wsconn.OpBinary:
			c.handleMessage(frame.Payload)
		}
	}
}

// handleMessage answers one client frame.
func (c *connection) handleMessage(payload []byte) {
	var frame clientFrame
	if err := json.Unmarshal(payload, &frame); err != nil {
		c.fail(contract.CodeInvalidRequest)
		return
	}
	switch frame.Op {
	case OpSubscribe:
		c.handleSubscribe(frame)
	case OpUnsubscribe:
		c.handleUnsubscribe(frame)
	case OpPing:
		if frame.ContractVersion != "" && !contract.CompatibleVersion(frame.ContractVersion) {
			c.fail(contract.CodeContractVersionUnsupported)
			return
		}
		c.enqueueFrame(pongFrame{Op: OpPong, ServerTime: serverTime(c.server.options.Now())})
	default:
		c.fail(contract.CodeInvalidRequest)
	}
}

// handleSubscribe answers a subscribe frame. The contract version of the
// frame is mandatory: a frame without one states no version, so the
// server refuses it. A version of another major version closes the
// connection with contract_version_unsupported.
func (c *connection) handleSubscribe(frame clientFrame) {
	if frame.ContractVersion == "" {
		c.fail(contract.CodeInvalidRequest)
		return
	}
	if !contract.CompatibleVersion(frame.ContractVersion) {
		c.fail(contract.CodeContractVersionUnsupported)
		return
	}
	if len(frame.Channels) == 0 {
		c.fail(contract.CodeInvalidRequest)
		return
	}
	for _, channel := range frame.Channels {
		c.subscribeChannel(channel)
	}
}

// subscribeChannel answers one channel of a subscribe frame. A refused
// channel never affects the other channels of the same frame.
func (c *connection) subscribeChannel(channel clientChannel) {
	if channel.Channel != ChannelKline {
		c.fail(contract.CodeInvalidRequest)
		return
	}
	key := Key{InstID: channel.InstID, Bar: channel.Bar}
	if !contract.ValidBar(channel.Bar) {
		c.reject(key, contract.CodeUnsupportedBar, streamMessage(contract.CodeUnsupportedBar))
		return
	}
	if _, known := instrument.Lookup(channel.InstID); !known {
		c.reject(key, contract.CodeInstrumentNotFound, streamMessage(contract.CodeInstrumentNotFound))
		return
	}
	fromSeq, rejection, err := c.server.broker.Subscribe(key, channel.Cursor, c, func(fromSeq int64) ([]byte, error) {
		return message(subscribedFrame{
			Op:      OpSubscribed,
			Channel: ChannelKline,
			InstID:  channel.InstID,
			Bar:     channel.Bar,
			FromSeq: fromSeq,
		})
	})
	if err != nil {
		c.fail(contract.CodeInvalidRequest)
		return
	}
	if rejection != nil {
		c.rejectWithOldest(key, rejection)
		return
	}
	c.server.options.logf("stream subscribed inst_id=%s bar=%s from_seq=%d", channel.InstID, channel.Bar, fromSeq)
}

// handleUnsubscribe answers an unsubscribe frame. Closing a channel that
// is not open is answered with the same unsubscribed frame, so the
// operation stays idempotent.
func (c *connection) handleUnsubscribe(frame clientFrame) {
	if frame.ContractVersion != "" && !contract.CompatibleVersion(frame.ContractVersion) {
		c.fail(contract.CodeContractVersionUnsupported)
		return
	}
	if len(frame.Channels) == 0 {
		c.fail(contract.CodeInvalidRequest)
		return
	}
	for _, channel := range frame.Channels {
		key := Key{InstID: channel.InstID, Bar: channel.Bar}
		c.server.broker.Unsubscribe(key, c)
		c.enqueueFrame(unsubscribedFrame{
			Op:      OpUnsubscribed,
			Channel: ChannelKline,
			InstID:  channel.InstID,
			Bar:     channel.Bar,
		})
	}
}

// reject refuses one channel.
func (c *connection) reject(key Key, code, messageText string) {
	c.enqueueFrame(rejectedFrame{
		Op:      OpRejected,
		Channel: ChannelKline,
		InstID:  key.InstID,
		Bar:     key.Bar,
		Code:    code,
		Message: messageText,
	})
}

// rejectWithOldest refuses one channel and reports where the retained
// window starts.
func (c *connection) rejectWithOldest(key Key, rejection *Rejection) {
	c.enqueueFrame(rejectedFrame{
		Op:                 OpRejected,
		Channel:            ChannelKline,
		InstID:             key.InstID,
		Bar:                key.Bar,
		Code:               rejection.Code,
		Message:            rejection.Message,
		OldestAvailableSeq: rejection.OldestAvailableSeq,
	})
}

// fail reports a connection level error and closes the connection. The
// error frame is queued before the close, so the consumer learns why the
// connection ended.
func (c *connection) fail(code string) {
	c.enqueueFrame(errorFrame{Op: OpError, Code: code, Message: streamMessage(code)})
	c.closing.Store(true)
	c.drain()
}

// streamMessage returns the fixed short sentence of one stable code.
func streamMessage(code string) string {
	switch code {
	case CodeCursorExpired:
		return "the cursor is outside the retained window"
	case CodeSlowConsumer:
		return "the consumer did not keep up with the send queue"
	case contract.CodeContractVersionUnsupported:
		return "unsupported contract version"
	case contract.CodeUnsupportedBar:
		return "unsupported bar literal"
	case contract.CodeInstrumentNotFound:
		return "unknown instrument"
	default:
		return "invalid request"
	}
}

// enqueueFrame queues one server frame.
func (c *connection) enqueueFrame(frame any) {
	payload, err := message(frame)
	if err != nil {
		c.server.options.logf("stream frame could not be encoded: %v", err)
		return
	}
	c.Deliver(payload)
}

// drain asks the write loop to flush the queue and close the connection.
func (c *connection) drain() {
	select {
	case c.drainSignal <- struct{}{}:
	default:
	}
}

// writeLoop writes the queued frames to the client.
func (c *connection) writeLoop() {
	defer c.close()
	for {
		select {
		case <-c.closed:
			return
		case payload := <-c.out:
			if err := c.sink.WriteFrame(payload); err != nil {
				return
			}
			if c.slow.Load() {
				c.writeSlowConsumer()
				return
			}
		case <-c.drainSignal:
			for {
				select {
				case payload := <-c.out:
					if err := c.sink.WriteFrame(payload); err != nil {
						return
					}
				default:
					return
				}
			}
		}
	}
}

// writeSlowConsumer reports the slow consumer error and ends the
// connection. The consumer recovers with the REST backfill of section 9.3.
func (c *connection) writeSlowConsumer() {
	payload, err := message(errorFrame{
		Op:      OpError,
		Code:    CodeSlowConsumer,
		Message: streamMessage(CodeSlowConsumer),
	})
	if err != nil {
		return
	}
	_ = c.sink.WriteFrame(payload)
}

// heartbeatLoop sends the heartbeat frames of the connection.
func (c *connection) heartbeatLoop() {
	ticker := time.NewTicker(c.server.options.Heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-c.closed:
			return
		case <-ticker.C:
			c.enqueueFrame(heartbeatFrame{
				Type:       OpHeartbeat,
				Seq:        c.heartbeats.Add(1),
				ServerTime: serverTime(c.server.options.Now()),
			})
		}
	}
}

// close ends the connection and drops its subscriptions.
func (c *connection) close() {
	c.closeOnce.Do(func() {
		close(c.closed)
		c.server.broker.Remove(c)
		_ = c.sink.Close()
	})
}
