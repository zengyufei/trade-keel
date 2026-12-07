// Package wsconn is a WebSocket client built on the standard library only.
//
// It implements the part of RFC 6455 the K-line service needs: the opening
// handshake, masked client frames, text messages and the ping, pong and close
// control frames. It carries no credential and never logs a payload, so a
// frame can never leak a secret into a log line or an error string.
package wsconn

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// handshakeGUID is the RFC 6455 handshake constant.
const handshakeGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// The size limits keep a hostile or broken peer from growing the process
// without bound.
const (
	maxFrameSize   = 1 << 20
	maxMessageSize = 1 << 20
)

// The frame opcodes of RFC 6455.
const (
	OpContinuation byte = 0x0
	OpText         byte = 0x1
	OpBinary       byte = 0x2
	OpClose        byte = 0x8
	OpPing         byte = 0x9
	OpPong         byte = 0xA
)

// ErrClosed reports that the peer closed the connection.
var ErrClosed = errors.New("wsconn: the connection is closed")

// ProtocolError reports a frame or handshake that breaks the protocol.
type ProtocolError struct {
	Reason string
}

func (e *ProtocolError) Error() string {
	return "wsconn protocol error: " + e.Reason
}

// HandshakeError reports a handshake that was answered with a non-101
// status, so the caller can classify a 429 as a rate limit and a 401 or 403
// as an authentication failure instead of a generic protocol error.
type HandshakeError struct {
	Status int
}

func (e *HandshakeError) Error() string {
	return "wsconn: the handshake status is " + strconv.Itoa(e.Status)
}

// Frame is one WebSocket frame.
type Frame struct {
	Final   bool
	Opcode  byte
	Payload []byte
}

// AcceptKey computes the handshake accept token of one key.
func AcceptKey(key string) string {
	digest := sha1.Sum([]byte(key + handshakeGUID))
	return base64.StdEncoding.EncodeToString(digest[:])
}

// Config configures one WebSocket connection.
type Config struct {
	// URL is the ws or wss endpoint.
	URL string
	// Header carries extra request headers. It never carries a credential.
	Header http.Header
	// Timeout bounds the dial and the handshake.
	Timeout time.Duration
	// TLSConfig carries extra trust roots for the endpoint.
	TLSConfig *tls.Config
	// DialContext replaces the dialer. A nil value uses a plain dialer, so
	// the caller stays in control of the outbound path.
	DialContext func(ctx context.Context, network, address string) (net.Conn, error)
}

// Conn is one WebSocket connection.
type Conn struct {
	conn      net.Conn
	reader    *bufio.Reader
	writeLock sync.Mutex
	closeOnce sync.Once
	observers sync.Mutex
	onFrame   func()
}

// Dial opens a WebSocket connection and performs the opening handshake.
func Dial(ctx context.Context, cfg Config) (*Conn, error) {
	parsed, err := url.Parse(cfg.URL)
	if err != nil {
		return nil, &ProtocolError{Reason: "the url is not a URL"}
	}
	var defaultPort string
	switch parsed.Scheme {
	case "ws":
		defaultPort = "80"
	case "wss":
		defaultPort = "443"
	default:
		return nil, &ProtocolError{Reason: "the scheme must be ws or wss"}
	}
	hostname := parsed.Hostname()
	if hostname == "" {
		return nil, &ProtocolError{Reason: "the url has no host"}
	}
	address := net.JoinHostPort(hostname, defaultPort)
	if port := parsed.Port(); port != "" {
		address = net.JoinHostPort(hostname, port)
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	dial := cfg.DialContext
	if dial == nil {
		dialer := &net.Dialer{Timeout: timeout}
		dial = dialer.DialContext
	}
	raw, err := dial(ctx, "tcp", address)
	if err != nil {
		return nil, err
	}
	// The handshake must never hang: the deadline covers the write and the
	// response read.
	_ = raw.SetDeadline(time.Now().Add(timeout))
	if parsed.Scheme == "wss" {
		secured, err := secure(raw, hostname, cfg.TLSConfig)
		if err != nil {
			_ = raw.Close()
			return nil, err
		}
		raw = secured
	}
	conn, err := handshake(raw, parsed, cfg)
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	_ = raw.SetDeadline(time.Time{})
	return conn, nil
}

// secure wraps the connection in TLS when the endpoint is wss.
func secure(raw net.Conn, hostname string, extra *tls.Config) (net.Conn, error) {
	settings := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: hostname}
	if extra != nil {
		settings = extra.Clone()
		if settings.ServerName == "" {
			settings.ServerName = hostname
		}
		settings.MinVersion = tls.VersionTLS12
	}
	secured := tls.Client(raw, settings)
	if err := secured.Handshake(); err != nil {
		return nil, err
	}
	return secured, nil
}

// handshake performs the opening handshake and returns the ready connection.
func handshake(raw net.Conn, parsed *url.URL, cfg Config) (*Conn, error) {
	seed := make([]byte, 16)
	if _, err := rand.Read(seed); err != nil {
		return nil, &ProtocolError{Reason: "no random handshake key"}
	}
	key := base64.StdEncoding.EncodeToString(seed)
	requestURI := parsed.RequestURI()
	if requestURI == "" {
		requestURI = "/"
	}
	var request strings.Builder
	request.WriteString("GET " + requestURI + " HTTP/1.1\r\n")
	request.WriteString("Host: " + parsed.Host + "\r\n")
	request.WriteString("Upgrade: websocket\r\n")
	request.WriteString("Connection: Upgrade\r\n")
	request.WriteString("Sec-WebSocket-Key: " + key + "\r\n")
	request.WriteString("Sec-WebSocket-Version: 13\r\n")
	for name, values := range cfg.Header {
		for _, value := range values {
			request.WriteString(name + ": " + value + "\r\n")
		}
	}
	request.WriteString("\r\n")
	if _, err := raw.Write([]byte(request.String())); err != nil {
		return nil, err
	}
	reader := bufio.NewReader(raw)
	response, err := http.ReadResponse(reader, nil)
	if err != nil {
		return nil, &ProtocolError{Reason: "the handshake response is not HTTP"}
	}
	if response.StatusCode != http.StatusSwitchingProtocols {
		return nil, &HandshakeError{Status: response.StatusCode}
	}
	if !strings.EqualFold(response.Header.Get("Upgrade"), "websocket") {
		return nil, &ProtocolError{Reason: "the handshake did not upgrade the connection"}
	}
	if !headerHasToken(response.Header.Get("Connection"), "upgrade") {
		return nil, &ProtocolError{Reason: "the handshake did not ask to upgrade the connection"}
	}
	if response.Header.Get("Sec-WebSocket-Accept") != AcceptKey(key) {
		return nil, &ProtocolError{Reason: "the handshake accept token does not match"}
	}
	return &Conn{conn: raw, reader: reader}, nil
}

// headerHasToken reports whether a comma separated header carries a token.
func headerHasToken(value, want string) bool {
	for _, token := range strings.Split(value, ",") {
		if strings.EqualFold(strings.TrimSpace(token), want) {
			return true
		}
	}
	return false
}

// SetFrameObserver installs a hook that runs after every frame is read. It
// lets the caller treat any frame as a sign of life. The hook must not
// block: it runs on the read path.
func (c *Conn) SetFrameObserver(observer func()) {
	c.observers.Lock()
	defer c.observers.Unlock()
	c.onFrame = observer
}

// notify runs the frame observer, if one is installed.
func (c *Conn) notify() {
	c.observers.Lock()
	observer := c.onFrame
	c.observers.Unlock()
	if observer != nil {
		observer()
	}
}

// ReadMessage returns the next text message. A ping is answered with a pong
// and a pong is dropped, so only application messages reach the caller.
func (c *Conn) ReadMessage() (string, error) {
	var message []byte
	for {
		frame, err := ReadFrame(c.reader)
		if err != nil {
			return "", err
		}
		c.notify()
		switch frame.Opcode {
		case OpClose:
			return "", ErrClosed
		case OpPing:
			if err := c.write(Frame{Final: true, Opcode: OpPong, Payload: frame.Payload}); err != nil {
				return "", err
			}
			continue
		case OpPong:
			continue
		case OpText, OpBinary, OpContinuation:
			message = append(message, frame.Payload...)
		default:
			return "", &ProtocolError{Reason: "the frame opcode is unknown"}
		}
		if len(message) > maxMessageSize {
			return "", &ProtocolError{Reason: "the message is too large"}
		}
		if frame.Final {
			if frame.Opcode == OpBinary {
				return "", &ProtocolError{Reason: "binary messages are not accepted"}
			}
			return string(message), nil
		}
	}
}

// WriteMessage writes one text message.
func (c *Conn) WriteMessage(payload string) error {
	return c.write(Frame{Final: true, Opcode: OpText, Payload: []byte(payload)})
}

// WritePing writes one ping control frame.
func (c *Conn) WritePing(payload string) error {
	return c.write(Frame{Final: true, Opcode: OpPing, Payload: []byte(payload)})
}

// write writes one frame. The write lock keeps two writers from interleaving
// the header and the payload of a frame.
func (c *Conn) write(frame Frame) error {
	c.writeLock.Lock()
	defer c.writeLock.Unlock()
	return WriteFrame(c.conn, frame, true)
}

// Close closes the connection. It is safe to call more than once.
func (c *Conn) Close() error {
	var err error
	c.closeOnce.Do(func() {
		err = c.conn.Close()
	})
	return err
}

// SetReadDeadline sets the deadline of the next reads.
func (c *Conn) SetReadDeadline(deadline time.Time) error {
	return c.conn.SetReadDeadline(deadline)
}

// ReadFrame reads one frame. A masked frame is unmasked, so the same reader
// serves both directions of the protocol.
func ReadFrame(reader *bufio.Reader) (Frame, error) {
	var head [2]byte
	if _, err := io.ReadFull(reader, head[:]); err != nil {
		return Frame{}, err
	}
	frame := Frame{Final: head[0]&0x80 != 0, Opcode: head[0] & 0x0f}
	if head[0]&0x70 != 0 {
		return Frame{}, &ProtocolError{Reason: "the reserved bits are set"}
	}
	masked := head[1]&0x80 != 0
	length := int64(head[1] & 0x7f)
	switch length {
	case 126:
		var extended [2]byte
		if _, err := io.ReadFull(reader, extended[:]); err != nil {
			return Frame{}, err
		}
		length = int64(binary.BigEndian.Uint16(extended[:]))
	case 127:
		var extended [8]byte
		if _, err := io.ReadFull(reader, extended[:]); err != nil {
			return Frame{}, err
		}
		value := binary.BigEndian.Uint64(extended[:])
		if value > maxFrameSize {
			return Frame{}, &ProtocolError{Reason: "the frame is too large"}
		}
		length = int64(value)
	}
	if length > maxFrameSize {
		return Frame{}, &ProtocolError{Reason: "the frame is too large"}
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(reader, mask[:]); err != nil {
			return Frame{}, err
		}
	}
	if length > 0 {
		payload := make([]byte, length)
		if _, err := io.ReadFull(reader, payload); err != nil {
			return Frame{}, err
		}
		if masked {
			for index := range payload {
				payload[index] ^= mask[index%4]
			}
		}
		frame.Payload = payload
	}
	if frame.Opcode >= OpClose {
		if !frame.Final {
			return Frame{}, &ProtocolError{Reason: "the control frame is fragmented"}
		}
		if length > 125 {
			return Frame{}, &ProtocolError{Reason: "the control frame is too long"}
		}
	}
	return frame, nil
}

// WriteFrame writes one frame. A client frame is masked and a server frame
// is not, so the caller states which side it is.
func WriteFrame(writer io.Writer, frame Frame, mask bool) error {
	header := make([]byte, 0, 14)
	first := frame.Opcode & 0x0f
	if frame.Final {
		first |= 0x80
	}
	header = append(header, first)
	second := byte(0)
	if mask {
		second = 0x80
	}
	length := len(frame.Payload)
	switch {
	case length < 126:
		header = append(header, second|byte(length))
	case length <= 0xFFFF:
		header = append(header, second|126)
		header = binary.BigEndian.AppendUint16(header, uint16(length))
	default:
		header = append(header, second|127)
		header = binary.BigEndian.AppendUint64(header, uint64(length))
	}
	body := frame.Payload
	if mask {
		var key [4]byte
		if _, err := rand.Read(key[:]); err != nil {
			return err
		}
		header = append(header, key[:]...)
		body = make([]byte, length)
		for index := range body {
			body[index] = frame.Payload[index] ^ key[index%4]
		}
	}
	if _, err := writer.Write(header); err != nil {
		return fmt.Errorf("wsconn: the frame header could not be written: %w", err)
	}
	if length > 0 {
		if _, err := writer.Write(body); err != nil {
			return fmt.Errorf("wsconn: the frame payload could not be written: %w", err)
		}
	}
	return nil
}
