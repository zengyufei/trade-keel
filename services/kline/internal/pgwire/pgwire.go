// Package pgwire is a minimal PostgreSQL frontend/backend protocol v3 client
// built on the standard library only, so services/kline keeps a dependency-free
// go.mod. It supports the subset K1 needs: startup, trust/cleartext/MD5/
// SCRAM-SHA-256 authentication, optional TLS, and the simple query protocol.
package pgwire

import (
	"bufio"
	"bytes"
	"context"
	"crypto/md5"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"time"
)

const protocolVersion = 196608 // 3.0

// Config describes a single connection. The secret is passed in by the caller
// and is never echoed in any error produced by this package.
type Config struct {
	Host           string
	Port           int
	User           string
	Database       string
	Secret         string
	SSLMode        string
	ConnectTimeout time.Duration
}

// Error is a PostgreSQL ErrorResponse.
type Error struct {
	Severity string
	Code     string
	Message  string
	Detail   string
	Hint     string
}

func (e *Error) Error() string {
	text := "postgres: "
	if e.Severity != "" {
		text += e.Severity + ": "
	}
	text += e.Message
	if e.Code != "" {
		text += " (SQLSTATE " + e.Code + ")"
	}
	if e.Detail != "" {
		text += ": " + e.Detail
	}
	return text
}

// Column is one RowDescription field.
type Column struct {
	Name    string
	TypeOID uint32
}

// Result is the outcome of one simple query.
type Result struct {
	Columns []Column
	Rows    [][]*string
	Tag     string
}

// Value returns the text of a column, and whether it was present and not NULL.
func (r *Result) Value(row, column int) (string, bool) {
	if row < 0 || row >= len(r.Rows) || column < 0 || column >= len(r.Rows[row]) {
		return "", false
	}
	value := r.Rows[row][column]
	if value == nil {
		return "", false
	}
	return *value, true
}

// Conn is a single PostgreSQL session.
type Conn struct {
	conn    net.Conn
	reader  *bufio.Reader
	params  map[string]string
	txState byte
	broken  bool
	scram   *scramState
}

// Dial opens and authenticates one session.
func Dial(ctx context.Context, cfg Config) (*Conn, error) {
	if cfg.ConnectTimeout <= 0 {
		cfg.ConnectTimeout = 10 * time.Second
	}
	address := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
	dialer := net.Dialer{Timeout: cfg.ConnectTimeout}
	raw, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return nil, fmt.Errorf("postgres: unable to connect to %s: %w", address, err)
	}
	conn := &Conn{conn: raw, reader: bufio.NewReader(raw), params: map[string]string{}}
	if cfg.SSLMode != "" && cfg.SSLMode != "disable" {
		secured, err := conn.startTLS(ctx, cfg)
		if err != nil {
			_ = raw.Close()
			return nil, err
		}
		conn.conn = secured
		conn.reader = bufio.NewReader(secured)
	}
	if err := conn.startup(ctx, cfg); err != nil {
		_ = conn.conn.Close()
		return nil, err
	}
	return conn, nil
}

// Parameter returns a ParameterStatus value reported by the server.
func (c *Conn) Parameter(name string) string { return c.params[name] }

// TransactionStatus returns the last ReadyForQuery status byte.
func (c *Conn) TransactionStatus() byte { return c.txState }

// Close terminates the session.
func (c *Conn) Close() error {
	if c.conn == nil {
		return nil
	}
	_ = c.send('X', nil)
	err := c.conn.Close()
	c.conn = nil
	return err
}

// SimpleQuery runs one simple-protocol query and collects every row.
func (c *Conn) SimpleQuery(ctx context.Context, sql string) (*Result, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.broken {
		return nil, errors.New("postgres: connection is no longer usable")
	}
	result := &Result{}
	var queryErr error
	err := c.withContext(ctx, func() error {
		if err := c.send('Q', append([]byte(sql), 0)); err != nil {
			return err
		}
		for {
			kind, payload, err := c.readMessage()
			if err != nil {
				return err
			}
			switch kind {
			case 'T':
				columns, err := parseRowDescription(payload)
				if err != nil {
					return err
				}
				result.Columns = columns
			case 'D':
				row, err := parseDataRow(payload)
				if err != nil {
					return err
				}
				result.Rows = append(result.Rows, row)
			case 'C':
				result.Tag = readCString(payload)
			case 'I':
				result.Tag = ""
			case 'E':
				if queryErr == nil {
					queryErr = parseError(payload)
				}
			case 'S':
				c.setParameter(payload)
			case 'Z':
				if len(payload) > 0 {
					c.txState = payload[0]
				}
				return nil
			default:
				// Notices, notifications and unknown messages are ignored.
			}
		}
	})
	if err != nil {
		return nil, err
	}
	if queryErr != nil {
		return nil, queryErr
	}
	return result, nil
}

// Exec runs a statement and returns its command tag.
func (c *Conn) Exec(ctx context.Context, sql string) (string, error) {
	result, err := c.SimpleQuery(ctx, sql)
	if err != nil {
		return "", err
	}
	return result.Tag, nil
}

func (c *Conn) startTLS(ctx context.Context, cfg Config) (net.Conn, error) {
	request := make([]byte, 8)
	binary.BigEndian.PutUint32(request[0:4], 8)
	binary.BigEndian.PutUint32(request[4:8], 80877103)
	if err := c.withContext(ctx, func() error {
		_, err := c.conn.Write(request)
		return err
	}); err != nil {
		return nil, fmt.Errorf("postgres: SSL request failed: %w", err)
	}
	reply := make([]byte, 1)
	if err := c.withContext(ctx, func() error {
		_, err := io.ReadFull(c.conn, reply)
		return err
	}); err != nil {
		return nil, fmt.Errorf("postgres: SSL negotiation failed: %w", err)
	}
	if reply[0] != 'S' {
		return nil, errors.New("postgres: server does not support SSL")
	}
	settings, err := tlsSettings(cfg)
	if err != nil {
		return nil, err
	}
	secured := tls.Client(c.conn, settings)
	if err := secured.HandshakeContext(ctx); err != nil {
		return nil, fmt.Errorf("postgres: TLS handshake failed: %w", err)
	}
	return secured, nil
}

func tlsSettings(cfg Config) (*tls.Config, error) {
	switch cfg.SSLMode {
	case "require":
		// PostgreSQL semantics: encrypt, do not validate the certificate chain.
		return &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12}, nil
	case "verify-ca", "verify-full":
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		settings := &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool}
		if cfg.SSLMode == "verify-full" {
			settings.ServerName = cfg.Host
			return settings, nil
		}
		settings.InsecureSkipVerify = true
		settings.VerifyPeerCertificate = func(raw [][]byte, _ [][]*x509.Certificate) error {
			certificates := make([]*x509.Certificate, 0, len(raw))
			for _, block := range raw {
				certificate, err := x509.ParseCertificate(block)
				if err != nil {
					return err
				}
				certificates = append(certificates, certificate)
			}
			if len(certificates) == 0 {
				return errors.New("postgres: server presented no certificate")
			}
			intermediates := x509.NewCertPool()
			for _, certificate := range certificates[1:] {
				intermediates.AddCert(certificate)
			}
			_, err := certificates[0].Verify(x509.VerifyOptions{Roots: pool, Intermediates: intermediates})
			return err
		}
		return settings, nil
	default:
		return nil, fmt.Errorf("postgres: unsupported sslmode %q", cfg.SSLMode)
	}
}

func (c *Conn) startup(ctx context.Context, cfg Config) error {
	payload := binary.BigEndian.AppendUint32(nil, protocolVersion)
	for _, pair := range [][2]string{
		{"user", cfg.User},
		{"database", cfg.Database},
		{"application_name", "trade-keel-kline"},
		{"client_encoding", "UTF8"},
	} {
		payload = append(payload, pair[0]...)
		payload = append(payload, 0)
		payload = append(payload, pair[1]...)
		payload = append(payload, 0)
	}
	payload = append(payload, 0)
	message := binary.BigEndian.AppendUint32(nil, uint32(len(payload)+4))
	message = append(message, payload...)
	if err := c.withContext(ctx, func() error {
		_, err := c.conn.Write(message)
		return err
	}); err != nil {
		return fmt.Errorf("postgres: startup failed: %w", err)
	}
	return c.authenticate(ctx, cfg)
}

func (c *Conn) authenticate(ctx context.Context, cfg Config) error {
	return c.withContext(ctx, func() error {
		for {
			kind, payload, err := c.readMessage()
			if err != nil {
				return err
			}
			switch kind {
			case 'R':
				if len(payload) < 4 {
					return errors.New("postgres: malformed authentication message")
				}
				if err := c.handleAuthentication(payload, cfg); err != nil {
					return err
				}
			case 'E':
				return parseError(payload)
			case 'S':
				c.setParameter(payload)
			case 'Z':
				if len(payload) > 0 {
					c.txState = payload[0]
				}
				return nil
			default:
				// BackendKeyData, notices and negotiation messages are ignored.
			}
		}
	})
}

func (c *Conn) handleAuthentication(payload []byte, cfg Config) error {
	switch code := binary.BigEndian.Uint32(payload[:4]); code {
	case 0:
		return nil
	case 3:
		return c.send('p', append([]byte(cfg.Secret), 0))
	case 5:
		if len(payload) < 8 {
			return errors.New("postgres: malformed MD5 authentication message")
		}
		inner := md5.Sum([]byte(cfg.Secret + cfg.User))
		outer := md5.Sum(append([]byte(hex.EncodeToString(inner[:])), payload[4:8]...))
		return c.send('p', append([]byte("md5"+hex.EncodeToString(outer[:])), 0))
	case 10:
		mechanism, err := pickMechanism(payload[4:])
		if err != nil {
			return err
		}
		state, clientFirst, err := newSCRAM(mechanism)
		if err != nil {
			return err
		}
		c.scram = state
		body := append([]byte(mechanism), 0)
		body = binary.BigEndian.AppendUint32(body, uint32(len(clientFirst)))
		body = append(body, clientFirst...)
		return c.send('p', body)
	case 11:
		if c.scram == nil {
			return errors.New("postgres: unexpected SASL continuation")
		}
		clientFinal, err := c.scram.clientFinal(string(payload[4:]), cfg.Secret)
		if err != nil {
			return err
		}
		return c.send('p', []byte(clientFinal))
	case 12:
		if c.scram == nil {
			return errors.New("postgres: unexpected SASL final message")
		}
		return c.scram.verifyServerFinal(string(payload[4:]))
	default:
		return fmt.Errorf("postgres: unsupported authentication method %d", code)
	}
}

func pickMechanism(payload []byte) (string, error) {
	for len(payload) > 0 {
		name := readCString(payload)
		if name == "" {
			break
		}
		if name == "SCRAM-SHA-256" {
			return name, nil
		}
		payload = payload[len(name)+1:]
	}
	return "", errors.New("postgres: server offers no supported SASL mechanism")
}

func (c *Conn) setParameter(payload []byte) {
	name := readCString(payload)
	rest := payload[len(name)+1:]
	c.params[name] = readCString(rest)
}

func (c *Conn) send(kind byte, payload []byte) error {
	if c.conn == nil {
		return errors.New("postgres: connection is closed")
	}
	message := make([]byte, 0, len(payload)+5)
	message = append(message, kind)
	message = binary.BigEndian.AppendUint32(message, uint32(len(payload)+4))
	message = append(message, payload...)
	if _, err := c.conn.Write(message); err != nil {
		c.broken = true
		return fmt.Errorf("postgres: write failed: %w", err)
	}
	return nil
}

func (c *Conn) readMessage() (byte, []byte, error) {
	var header [5]byte
	if _, err := io.ReadFull(c.reader, header[:]); err != nil {
		c.broken = true
		return 0, nil, fmt.Errorf("postgres: read failed: %w", err)
	}
	length := binary.BigEndian.Uint32(header[1:5])
	if length < 4 {
		c.broken = true
		return 0, nil, errors.New("postgres: invalid message length")
	}
	payload := make([]byte, length-4)
	if _, err := io.ReadFull(c.reader, payload); err != nil {
		c.broken = true
		return 0, nil, fmt.Errorf("postgres: read failed: %w", err)
	}
	return header[0], payload, nil
}

func (c *Conn) withContext(ctx context.Context, run func() error) error {
	if c.conn == nil {
		return errors.New("postgres: connection is closed")
	}
	deadline := time.Time{}
	if value, ok := ctx.Deadline(); ok {
		deadline = value
	}
	if err := c.conn.SetDeadline(deadline); err != nil {
		return err
	}
	done := make(chan struct{})
	var interrupted chan bool
	if ctx.Done() != nil {
		interrupted = make(chan bool, 1)
		go func() {
			select {
			case <-ctx.Done():
				_ = c.conn.SetDeadline(time.Now())
				interrupted <- true
			case <-done:
				interrupted <- false
			}
		}()
	}
	err := run()
	close(done)
	if interrupted != nil && <-interrupted {
		c.broken = true
	}
	_ = c.conn.SetDeadline(time.Time{})
	return err
}

func parseRowDescription(payload []byte) ([]Column, error) {
	if len(payload) < 2 {
		return nil, errors.New("postgres: malformed row description")
	}
	count := int(binary.BigEndian.Uint16(payload[:2]))
	columns := make([]Column, 0, count)
	rest := payload[2:]
	for index := 0; index < count; index++ {
		name := readCString(rest)
		rest = rest[len(name)+1:]
		if len(rest) < 18 {
			return nil, errors.New("postgres: malformed row description")
		}
		columns = append(columns, Column{Name: name, TypeOID: binary.BigEndian.Uint32(rest[6:10])})
		rest = rest[18:]
	}
	return columns, nil
}

func parseDataRow(payload []byte) ([]*string, error) {
	if len(payload) < 2 {
		return nil, errors.New("postgres: malformed data row")
	}
	count := int(binary.BigEndian.Uint16(payload[:2]))
	row := make([]*string, 0, count)
	rest := payload[2:]
	for index := 0; index < count; index++ {
		if len(rest) < 4 {
			return nil, errors.New("postgres: malformed data row")
		}
		length := int32(binary.BigEndian.Uint32(rest[:4]))
		rest = rest[4:]
		if length < 0 {
			row = append(row, nil)
			continue
		}
		if len(rest) < int(length) {
			return nil, errors.New("postgres: malformed data row")
		}
		value := string(rest[:length])
		row = append(row, &value)
		rest = rest[length:]
	}
	return row, nil
}

func parseError(payload []byte) *Error {
	failure := &Error{}
	for len(payload) > 0 {
		code := payload[0]
		if code == 0 {
			break
		}
		payload = payload[1:]
		end := bytes.IndexByte(payload, 0)
		if end < 0 {
			break
		}
		value := string(payload[:end])
		payload = payload[end+1:]
		switch code {
		case 'S':
			failure.Severity = value
		case 'C':
			failure.Code = value
		case 'M':
			failure.Message = value
		case 'D':
			failure.Detail = value
		case 'H':
			failure.Hint = value
		}
	}
	return failure
}

func readCString(payload []byte) string {
	end := bytes.IndexByte(payload, 0)
	if end < 0 {
		return string(payload)
	}
	return string(payload[:end])
}
