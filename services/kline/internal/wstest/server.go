// Package wstest provides a local WebSocket server for the K-line tests.
//
// It is a test asset: only test files import it, so it is never linked into
// the service binary. The server speaks the same handshake and framing as
// wsconn, so a test drives the real protocol instead of a mock.
package wstest

import (
	"bufio"
	"errors"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/wsconn"
)

// ErrNoClient reports that no client is connected.
var ErrNoClient = errors.New("wstest: no client is connected")

// Server is a local WebSocket server.
type Server struct {
	listener    net.Listener
	mutex       sync.Mutex
	write       sync.Mutex
	client      net.Conn
	open        map[net.Conn]bool
	connections int
	received    []string
}

// Start starts the server on the loopback interface with a dynamic port.
func Start() (*Server, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	server := &Server{listener: listener}
	go server.accept()
	return server, nil
}

// URL is the ws URL of the server.
func (s *Server) URL() string {
	return "ws://" + s.listener.Addr().String()
}

// Close stops the server and drops the current client.
func (s *Server) Close() error {
	s.mutex.Lock()
	s.client = nil
	open := make([]net.Conn, 0, len(s.open))
	for conn := range s.open {
		open = append(open, conn)
	}
	s.mutex.Unlock()
	for _, conn := range open {
		_ = conn.Close()
	}
	_ = s.listener.Close()
	deadline := time.Now().Add(time.Second)
	for {
		s.mutex.Lock()
		pending := len(s.open)
		s.mutex.Unlock()
		if pending == 0 || time.Now().After(deadline) {
			return nil
		}
		time.Sleep(time.Millisecond)
	}
}

// accept takes the connections and serves them one by one.
func (s *Server) accept() {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		go s.serve(conn)
	}
}

// serve performs the server handshake and then reads the client frames.
func (s *Server) serve(conn net.Conn) {
	reader := bufio.NewReader(conn)
	request, err := http.ReadRequest(reader)
	if err != nil {
		_ = conn.Close()
		return
	}
	key := request.Header.Get("Sec-WebSocket-Key")
	response := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + wsconn.AcceptKey(key) + "\r\n\r\n"
	if _, err := conn.Write([]byte(response)); err != nil {
		_ = conn.Close()
		return
	}
	s.mutex.Lock()
	if s.open == nil {
		s.open = make(map[net.Conn]bool)
	}
	s.open[conn] = true
	s.connections++
	s.client = conn
	s.mutex.Unlock()
	for {
		frame, err := wsconn.ReadFrame(reader)
		if err != nil {
			break
		}
		if frame.Opcode == wsconn.OpClose {
			break
		}
		if frame.Opcode == wsconn.OpText || frame.Opcode == wsconn.OpBinary {
			s.mutex.Lock()
			s.received = append(s.received, string(frame.Payload))
			s.mutex.Unlock()
		}
	}
	_ = conn.Close()
	s.mutex.Lock()
	delete(s.open, conn)
	if s.client == conn {
		s.client = nil
	}
	s.mutex.Unlock()
}

// Send writes one text message to the connected client.
func (s *Server) Send(payload string) error {
	return s.SendControl(wsconn.OpText, payload)
}

// SendControl writes one frame to the connected client. A server frame is
// never masked.
func (s *Server) SendControl(opcode byte, payload string) error {
	s.write.Lock()
	defer s.write.Unlock()
	s.mutex.Lock()
	client := s.client
	s.mutex.Unlock()
	if client == nil {
		return ErrNoClient
	}
	return wsconn.WriteFrame(client, wsconn.Frame{Final: true, Opcode: opcode, Payload: []byte(payload)}, false)
}

// DropClient closes the current client connection without a close frame, so
// the client observes a broken connection.
func (s *Server) DropClient() error {
	s.mutex.Lock()
	client := s.client
	s.client = nil
	s.mutex.Unlock()
	if client == nil {
		return ErrNoClient
	}
	return client.Close()
}

// Received returns the text frames the client sent, in order.
func (s *Server) Received() []string {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	out := make([]string, len(s.received))
	copy(out, s.received)
	return out
}

// WaitForText waits until the client has sent an occurrence of a text frame.
func (s *Server) WaitForText(text string, occurrence int) bool {
	for attempt := 0; attempt < 2000; attempt++ {
		frames := s.Received()
		if countText(frames, text) >= occurrence {
			return true
		}
		time.Sleep(time.Millisecond)
	}
	return false
}

func countText(frames []string, text string) int {
	count := 0
	for _, frame := range frames {
		if frame == text || (text == "" && frame == "") {
			count++
		}
	}
	return count
}

// WaitForClient waits until a client is connected.
func (s *Server) WaitForClient(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		s.mutex.Lock()
		connected := s.client != nil
		s.mutex.Unlock()
		if connected {
			return true
		}
		time.Sleep(2 * time.Millisecond)
	}
	return false
}

// ConnectionID returns a value that changes for every accepted connection.
func (s *Server) ConnectionID() int {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	return s.connections
}
