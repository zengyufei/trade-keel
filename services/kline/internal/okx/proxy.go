package okx

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// ProxyConfig describes one explicit outbound proxy. The password lives in
// memory only: it is read from the environment and never logged.
type ProxyConfig struct {
	Type     string
	Host     string
	Port     int
	Username string
	Password string
}

// Address is the proxy endpoint. It is only used to dial and is never printed.
func (p ProxyConfig) Address() string {
	return net.JoinHostPort(p.Host, strconv.Itoa(p.Port))
}

// hasAuth reports whether the proxy needs credentials.
func (p ProxyConfig) hasAuth() bool {
	return p.Username != ""
}

// proxyDialContext returns a dial function that always goes through the
// proxy. There is no second path to the target, so a proxy failure can never
// fall back to a direct connection.
func proxyDialContext(cfg ProxyConfig, timeout time.Duration, tlsConfig *tls.Config) func(context.Context, string, string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: timeout}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if network != "tcp" && network != "tcp4" && network != "tcp6" {
			return nil, &Error{Category: CategoryProxyProtocol, Detail: "only tcp is supported"}
		}
		switch cfg.Type {
		case "http", "https":
			return connectViaHTTPProxy(ctx, cfg, address, dialer, tlsConfig)
		case "socks5":
			return connectViaSOCKS5(ctx, cfg, address, dialer)
		default:
			return nil, &Error{Category: CategoryProxyProtocol, Detail: "unknown proxy type"}
		}
	}
}

// connectViaHTTPProxy opens a CONNECT tunnel through an http or https proxy.
func connectViaHTTPProxy(ctx context.Context, cfg ProxyConfig, target string, dialer *net.Dialer, tlsConfig *tls.Config) (net.Conn, error) {
	conn, err := dialer.DialContext(ctx, "tcp", cfg.Address())
	if err != nil {
		return nil, &Error{Category: CategoryProxyUnreachable}
	}
	if cfg.Type == "https" {
		settings := &tls.Config{MinVersion: tls.VersionTLS12}
		if tlsConfig != nil {
			settings = tlsConfig.Clone()
			settings.MinVersion = tls.VersionTLS12
		}
		// The proxy certificate is verified against its own name, so an
		// address based proxy needs the address as the server name.
		settings.ServerName = cfg.Host
		tlsConn := tls.Client(conn, settings)
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			_ = conn.Close()
			return nil, &Error{Category: CategoryProxyUnreachable}
		}
		conn = tlsConn
	}

	request := "CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n"
	if cfg.hasAuth() {
		credentials := base64.StdEncoding.EncodeToString([]byte(cfg.Username + ":" + cfg.Password))
		request += "Proxy-Authorization: Basic " + credentials + "\r\n"
	}
	request += "\r\n"
	if _, err := conn.Write([]byte(request)); err != nil {
		_ = conn.Close()
		return nil, &Error{Category: CategoryProxyInterrupted}
	}

	reader := bufio.NewReader(conn)
	connectRequest, err := http.NewRequest(http.MethodConnect, "http://"+target, nil)
	if err != nil {
		_ = conn.Close()
		return nil, &Error{Category: CategoryProxyProtocol}
	}
	response, err := http.ReadResponse(reader, connectRequest)
	if err != nil {
		_ = conn.Close()
		return nil, &Error{Category: CategoryProxyInterrupted}
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		_ = conn.Close()
		if response.StatusCode == http.StatusProxyAuthRequired || response.StatusCode == http.StatusForbidden {
			return nil, &Error{Category: CategoryProxyAuthFailed}
		}
		if response.StatusCode >= 500 {
			return nil, &Error{Category: CategoryProxyUnreachable}
		}
		return nil, &Error{Category: CategoryProxyProtocol}
	}
	if reader.Buffered() > 0 {
		// The proxy must not send payload bytes before the client speaks.
		_ = conn.Close()
		return nil, &Error{Category: CategoryProxyProtocol, Detail: "proxy sent data before the tunnel started"}
	}
	return conn, nil
}

// connectViaSOCKS5 opens a tunnel through a SOCKS5 proxy. It implements
// RFC 1928 and the RFC 1929 username/password method with the standard
// library only.
func connectViaSOCKS5(ctx context.Context, cfg ProxyConfig, target string, dialer *net.Dialer) (net.Conn, error) {
	conn, err := dialer.DialContext(ctx, "tcp", cfg.Address())
	if err != nil {
		return nil, &Error{Category: CategoryProxyUnreachable}
	}
	closeWith := func(err error) (net.Conn, error) {
		_ = conn.Close()
		return nil, err
	}

	methods := []byte{0x00}
	if cfg.hasAuth() {
		methods = []byte{0x00, 0x02}
	}
	greeting := append([]byte{0x05, byte(len(methods))}, methods...)
	if _, err := conn.Write(greeting); err != nil {
		return closeWith(&Error{Category: CategoryProxyInterrupted})
	}
	reply := make([]byte, 2)
	if _, err := io.ReadFull(conn, reply); err != nil {
		return closeWith(&Error{Category: CategoryProxyInterrupted})
	}
	if reply[0] != 0x05 {
		return closeWith(&Error{Category: CategoryProxyProtocol, Detail: "proxy did not answer with SOCKS5"})
	}
	switch reply[1] {
	case 0x00:
	case 0x02:
		if !cfg.hasAuth() {
			return closeWith(&Error{Category: CategoryProxyAuthFailed})
		}
		if err := socks5Authenticate(conn, cfg); err != nil {
			return closeWith(err)
		}
	default:
		return closeWith(&Error{Category: CategoryProxyProtocol, Detail: "proxy requested an unsupported authentication method"})
	}

	host, portText, err := net.SplitHostPort(target)
	if err != nil {
		return closeWith(&Error{Category: CategoryProxyProtocol})
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return closeWith(&Error{Category: CategoryProxyProtocol})
	}
	request := []byte{0x05, 0x01, 0x00}
	if address := net.ParseIP(host); address != nil && address.To4() != nil {
		request = append(request, 0x01)
		request = append(request, address.To4()...)
	} else {
		if len(host) > 255 {
			return closeWith(&Error{Category: CategoryProxyProtocol})
		}
		request = append(request, 0x03, byte(len(host)))
		request = append(request, host...)
	}
	request = binary.BigEndian.AppendUint16(request, uint16(port))
	if _, err := conn.Write(request); err != nil {
		return closeWith(&Error{Category: CategoryProxyInterrupted})
	}
	head := make([]byte, 4)
	if _, err := io.ReadFull(conn, head); err != nil {
		return closeWith(&Error{Category: CategoryProxyInterrupted})
	}
	if head[0] != 0x05 {
		return closeWith(&Error{Category: CategoryProxyProtocol})
	}
	if head[1] != 0x00 {
		if head[1] == 0x02 {
			return closeWith(&Error{Category: CategoryProxyAuthFailed})
		}
		return closeWith(&Error{Category: CategoryProxyUnreachable})
	}
	var skip int
	switch head[3] {
	case 0x01:
		skip = 4
	case 0x04:
		skip = 16
	case 0x03:
		length := make([]byte, 1)
		if _, err := io.ReadFull(conn, length); err != nil {
			return closeWith(&Error{Category: CategoryProxyInterrupted})
		}
		skip = int(length[0])
	default:
		return closeWith(&Error{Category: CategoryProxyProtocol})
	}
	if _, err := io.CopyN(io.Discard, conn, int64(skip+2)); err != nil {
		return closeWith(&Error{Category: CategoryProxyInterrupted})
	}
	return conn, nil
}

// socks5Authenticate performs the RFC 1929 username/password exchange.
func socks5Authenticate(conn net.Conn, cfg ProxyConfig) error {
	if len(cfg.Username) > 255 || len(cfg.Password) > 255 {
		return &Error{Category: CategoryProxyProtocol}
	}
	message := []byte{0x01, byte(len(cfg.Username))}
	message = append(message, cfg.Username...)
	message = append(message, byte(len(cfg.Password)))
	message = append(message, cfg.Password...)
	if _, err := conn.Write(message); err != nil {
		return &Error{Category: CategoryProxyInterrupted}
	}
	reply := make([]byte, 2)
	if _, err := io.ReadFull(conn, reply); err != nil {
		return &Error{Category: CategoryProxyInterrupted}
	}
	if reply[1] != 0x00 {
		return &Error{Category: CategoryProxyAuthFailed}
	}
	return nil
}

// ProxyAuthorizationHeader is exported for tests that need to build a
// matching proxy expectation without touching the product code paths.
func ProxyAuthorizationHeader(username, password string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+password))
}

// ProxySummary describes a proxy without revealing its address or secret.
func ProxySummary(cfg ProxyConfig) string {
	authenticated := "anonymous"
	if cfg.hasAuth() {
		authenticated = "authenticated"
	}
	return fmt.Sprintf("type=%s auth=%s", strings.ToLower(cfg.Type), authenticated)
}
