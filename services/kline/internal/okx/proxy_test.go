package okx

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// countingTarget is an https target that counts the connections it receives.
// A request that really went through the proxy must not add to it.
type countingTarget struct {
	server    *httptest.Server
	mu        sync.Mutex
	direct    int
	tlsConfig *tls.Config
}

func newCountingTarget(t *testing.T) *countingTarget {
	t.Helper()
	target := &countingTarget{}
	target.server = httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		target.mu.Lock()
		target.direct++
		target.mu.Unlock()
		writer.Header().Set("Content-Type", "application/json")
		_, _ = writer.Write([]byte(`{"code":"0","msg":"","data":[["1796581200000","100","110","90","105","12.5","12.5","1250.5","1"]]}`))
	}))
	t.Cleanup(target.server.Close)
	pool := x509.NewCertPool()
	pool.AddCert(target.server.Certificate())
	target.tlsConfig = &tls.Config{RootCAs: pool}
	return target
}

// connections returns the number of connections the target accepted.
func (t *countingTarget) connections() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.direct
}

// proxyServer is a minimal CONNECT proxy.
type proxyServer struct {
	listener    net.Listener
	mu          sync.Mutex
	connects    int
	requireAuth bool
	username    string
	secret      string
	refuse      bool
}

// startConnectProxy starts a minimal CONNECT proxy on the loopback interface.
func startConnectProxy(t *testing.T, requireAuth bool, username, secret string, refuse bool) *proxyServer {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	proxy := &proxyServer{
		listener:    listener,
		requireAuth: requireAuth,
		username:    username,
		secret:      secret,
		refuse:      refuse,
	}
	go proxy.serve()
	t.Cleanup(func() { _ = listener.Close() })
	return proxy
}

func (p *proxyServer) address() (string, int) {
	host, portText, _ := net.SplitHostPort(p.listener.Addr().String())
	port, _ := strconv.Atoi(portText)
	return host, port
}

func (p *proxyServer) count() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.connects
}

func (p *proxyServer) serve() {
	for {
		conn, err := p.listener.Accept()
		if err != nil {
			return
		}
		go p.handle(conn)
	}
}

// tlsProxyServer is a CONNECT proxy that speaks TLS to the client first.
type tlsProxyServer struct {
	*proxyServer
	pool        *x509.CertPool
	certificate *x509.Certificate
}

// startTLSConnectProxy starts an https proxy that terminates TLS and then
// tunnels with CONNECT.
func startTLSConnectProxy(t *testing.T, requireAuth bool, username, secret string, refuse bool) *tlsProxyServer {
	t.Helper()
	certificate, pool := testCertificate(t)
	leaf, _ := x509.ParseCertificate(certificate.Certificate[0])
	raw, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	listener := tls.NewListener(raw, &tls.Config{
		Certificates: []tls.Certificate{certificate},
		MinVersion:   tls.VersionTLS12,
	})
	proxy := &proxyServer{
		listener:    listener,
		requireAuth: requireAuth,
		username:    username,
		secret:      secret,
		refuse:      refuse,
	}
	go proxy.serve()
	t.Cleanup(func() { _ = listener.Close() })
	return &tlsProxyServer{proxyServer: proxy, pool: pool, certificate: leaf}
}

func (p *proxyServer) handle(conn net.Conn) {
	defer conn.Close()
	reader := bufio.NewReader(conn)
	line, err := reader.ReadString('\n')
	if err != nil {
		return
	}
	fields := strings.Fields(line)
	if len(fields) < 2 || fields[0] != "CONNECT" {
		_, _ = conn.Write([]byte("HTTP/1.1 405 Method Not Allowed\r\n\r\n"))
		return
	}
	authorization := ""
	for {
		header, err := reader.ReadString('\n')
		if err != nil {
			return
		}
		trimmed := strings.TrimRight(header, "\r\n")
		if trimmed == "" {
			break
		}
		if strings.HasPrefix(strings.ToLower(trimmed), "proxy-authorization:") {
			authorization = strings.TrimSpace(trimmed[len("proxy-authorization:"):])
		}
	}
	if p.requireAuth {
		expected := ProxyAuthorizationHeader(p.username, p.secret)
		if authorization != expected {
			_, _ = conn.Write([]byte("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"))
			return
		}
	}
	p.mu.Lock()
	p.connects++
	p.mu.Unlock()
	if p.refuse {
		return
	}
	target, err := net.Dial("tcp", fields[1])
	if err != nil {
		_, _ = conn.Write([]byte("HTTP/1.1 502 Bad Gateway\r\n\r\n"))
		return
	}
	defer target.Close()
	_, _ = conn.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
	go func() { _, _ = io.Copy(target, reader); _ = target.Close() }()
	_, _ = io.Copy(conn, target)
}

// socksProxy is a minimal RFC 1928 proxy with the RFC 1929 method.
type socksProxy struct {
	listener    net.Listener
	mu          sync.Mutex
	connects    int
	requireAuth bool
	username    string
	secret      string
}

func startSOCKSProxy(t *testing.T, requireAuth bool, username, secret string) *socksProxy {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	proxy := &socksProxy{listener: listener, requireAuth: requireAuth, username: username, secret: secret}
	go proxy.serve()
	t.Cleanup(func() { _ = listener.Close() })
	return proxy
}

func (p *socksProxy) address() (string, int) {
	host, portText, _ := net.SplitHostPort(p.listener.Addr().String())
	port, _ := strconv.Atoi(portText)
	return host, port
}

func (p *socksProxy) count() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.connects
}

func (p *socksProxy) serve() {
	for {
		conn, err := p.listener.Accept()
		if err != nil {
			return
		}
		go p.handle(conn)
	}
}

func (p *socksProxy) handle(conn net.Conn) {
	defer conn.Close()
	reader := bufio.NewReader(conn)
	greeting := make([]byte, 2)
	if _, err := io.ReadFull(reader, greeting); err != nil {
		return
	}
	methods := make([]byte, greeting[1])
	if _, err := io.ReadFull(reader, methods); err != nil {
		return
	}
	method := byte(0x00)
	if p.requireAuth {
		method = 0x02
	}
	if _, err := conn.Write([]byte{0x05, method}); err != nil {
		return
	}
	if method == 0x02 {
		version := make([]byte, 1)
		if _, err := io.ReadFull(reader, version); err != nil {
			return
		}
		userLength := make([]byte, 1)
		if _, err := io.ReadFull(reader, userLength); err != nil {
			return
		}
		user := make([]byte, userLength[0])
		if _, err := io.ReadFull(reader, user); err != nil {
			return
		}
		secretLength := make([]byte, 1)
		if _, err := io.ReadFull(reader, secretLength); err != nil {
			return
		}
		secret := make([]byte, secretLength[0])
		if _, err := io.ReadFull(reader, secret); err != nil {
			return
		}
		if string(user) != p.username || string(secret) != p.secret {
			_, _ = conn.Write([]byte{0x01, 0x01})
			return
		}
		if _, err := conn.Write([]byte{0x01, 0x00}); err != nil {
			return
		}
	}
	head := make([]byte, 4)
	if _, err := io.ReadFull(reader, head); err != nil {
		return
	}
	var host string
	switch head[3] {
	case 0x01:
		buffer := make([]byte, 4)
		if _, err := io.ReadFull(reader, buffer); err != nil {
			return
		}
		host = net.IP(buffer).String()
	case 0x03:
		length := make([]byte, 1)
		if _, err := io.ReadFull(reader, length); err != nil {
			return
		}
		buffer := make([]byte, length[0])
		if _, err := io.ReadFull(reader, buffer); err != nil {
			return
		}
		host = string(buffer)
	default:
		_, _ = conn.Write([]byte{0x05, 0x08, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00})
		return
	}
	portBuffer := make([]byte, 2)
	if _, err := io.ReadFull(reader, portBuffer); err != nil {
		return
	}
	port := int(portBuffer[0])<<8 | int(portBuffer[1])
	target, err := net.Dial("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		_, _ = conn.Write([]byte{0x05, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00})
		return
	}
	defer target.Close()
	p.mu.Lock()
	p.connects++
	p.mu.Unlock()
	_, _ = conn.Write([]byte{0x05, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00})
	go func() { _, _ = io.Copy(target, reader); _ = target.Close() }()
	_, _ = io.Copy(conn, target)
}

// proxiedClient builds a client that routes through the given proxy.
func proxiedClient(t *testing.T, target *countingTarget, proxy *ProxyConfig) *Client {
	t.Helper()
	client, err := NewClient(ClientConfig{
		RestBaseURL:       target.server.URL,
		RequestTimeout:    5 * time.Second,
		RequestsPerSecond: 10,
		Proxy:             proxy,
		TLSConfig:         target.tlsConfig,
		Clock:             newFakeClock(),
		MaxAttempts:       1,
	})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

// fetchThroughProxy runs one request and returns the error category.
func fetchThroughProxy(t *testing.T, client *Client) ([][]string, error) {
	t.Helper()
	query, err := NewQuery("BTC-USDT", "5m", 0, PageLimit)
	if err != nil {
		t.Fatal(err)
	}
	return client.HistoryCandles(context.Background(), query)
}

func TestHTTPProxyCarriesTheRequest(t *testing.T) {
	target := newCountingTarget(t)
	proxy := startConnectProxy(t, false, "", "", false)
	host, port := proxy.address()
	client := proxiedClient(t, target, &ProxyConfig{Type: "http", Host: host, Port: port})
	rows, err := fetchThroughProxy(t, client)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows=%v", rows)
	}
	if proxy.count() != 1 {
		t.Fatalf("proxy connections=%d", proxy.count())
	}
}

func TestHTTPProxyAuthenticates(t *testing.T) {
	target := newCountingTarget(t)
	username := "tk-proxy-user"
	secret := "tk-proxy-secret"
	proxy := startConnectProxy(t, true, username, secret, false)
	host, port := proxy.address()
	client := proxiedClient(t, target, &ProxyConfig{Type: "http", Host: host, Port: port, Username: username, Password: secret})
	if _, err := fetchThroughProxy(t, client); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if proxy.count() != 1 {
		t.Fatalf("proxy connections=%d", proxy.count())
	}
}

func TestHTTPSProxyCarriesTheRequest(t *testing.T) {
	target := newCountingTarget(t)
	proxy := startTLSConnectProxy(t, false, "", "", false)
	proxyHost, proxyPort := proxy.address()
	combined := x509.NewCertPool()
	combined.AddCert(target.server.Certificate())
	combined.AddCert(proxy.certificate)
	settings := &tls.Config{RootCAs: combined, MinVersion: tls.VersionTLS12}
	client, err := NewClient(ClientConfig{
		RestBaseURL:       target.server.URL,
		RequestTimeout:    5 * time.Second,
		RequestsPerSecond: 10,
		Proxy:             &ProxyConfig{Type: "https", Host: proxyHost, Port: proxyPort},
		TLSConfig:         settings,
		Clock:             newFakeClock(),
		MaxAttempts:       1,
	})
	if err != nil {
		t.Fatal(err)
	}
	rows, err := fetchThroughProxy(t, client)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows=%v", rows)
	}
	if proxy.count() != 1 {
		t.Fatalf("proxy connections=%d", proxy.count())
	}
	if target.connections() != 1 {
		t.Fatalf("target requests=%d", target.connections())
	}
}

func TestSOCKS5ProxyCarriesTheRequest(t *testing.T) {
	target := newCountingTarget(t)
	proxy := startSOCKSProxy(t, false, "", "")
	host, port := proxy.address()
	client := proxiedClient(t, target, &ProxyConfig{Type: "socks5", Host: host, Port: port})
	if _, err := fetchThroughProxy(t, client); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if proxy.count() != 1 {
		t.Fatalf("proxy connections=%d", proxy.count())
	}
}

func TestSOCKS5ProxyAuthenticates(t *testing.T) {
	target := newCountingTarget(t)
	username := "tk-proxy-user"
	secret := "tk-proxy-secret"
	proxy := startSOCKSProxy(t, true, username, secret)
	host, port := proxy.address()
	client := proxiedClient(t, target, &ProxyConfig{Type: "socks5", Host: host, Port: port, Username: username, Password: secret})
	if _, err := fetchThroughProxy(t, client); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if proxy.count() != 1 {
		t.Fatalf("proxy connections=%d", proxy.count())
	}
}

// TestUnreachableProxyFailsClosed proves that an unreachable proxy is a hard
// failure and that the request never falls back to a direct connection.
func TestUnreachableProxyFailsClosed(t *testing.T) {
	target := newCountingTarget(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().(*net.TCPAddr)
	_ = listener.Close()
	host, port := address.IP.String(), address.Port
	client := proxiedClient(t, target, &ProxyConfig{Type: "http", Host: host, Port: port})
	_, err = fetchThroughProxy(t, client)
	if err == nil {
		t.Fatal("an unreachable proxy must fail the request")
	}
	okxErr, ok := err.(*Error)
	if !ok {
		t.Fatalf("err=%v", err)
	}
	if okxErr.Category != CategoryProxyUnreachable {
		t.Fatalf("category=%q", okxErr.Category)
	}
	if target.connections() != 0 {
		t.Fatalf("the target was reached directly %d times", target.connections())
	}
	if strings.Contains(err.Error(), host) || strings.Contains(err.Error(), strconv.Itoa(port)) {
		t.Fatalf("the error must not carry the proxy address: %v", err)
	}
}

// TestProxyAuthenticationFailureFailsClosed proves that a refused credential
// is a hard failure and never a direct connection.
func TestProxyAuthenticationFailureFailsClosed(t *testing.T) {
	target := newCountingTarget(t)
	proxy := startConnectProxy(t, true, "tk-proxy-user", "the-right-secret", false)
	host, port := proxy.address()
	client := proxiedClient(t, target, &ProxyConfig{
		Type:     "http",
		Host:     host,
		Port:     port,
		Username: "tk-proxy-user",
		Password: "the-wrong-secret",
	})
	_, err := fetchThroughProxy(t, client)
	if err == nil {
		t.Fatal("a refused credential must fail the request")
	}
	okxErr, ok := err.(*Error)
	if !ok || okxErr.Category != CategoryProxyAuthFailed {
		t.Fatalf("err=%v", err)
	}
	if target.connections() != 0 {
		t.Fatalf("the target was reached directly %d times", target.connections())
	}
	if strings.Contains(err.Error(), "the-wrong-secret") || strings.Contains(err.Error(), "tk-proxy-user") {
		t.Fatalf("the error must not carry the credential: %v", err)
	}
}

// TestProxyInterruptionFailsClosed proves that a proxy that drops the
// connection is a hard failure and never a direct connection.
func TestProxyInterruptionFailsClosed(t *testing.T) {
	target := newCountingTarget(t)
	proxy := startConnectProxy(t, false, "", "", true)
	host, port := proxy.address()
	client := proxiedClient(t, target, &ProxyConfig{Type: "http", Host: host, Port: port})
	_, err := fetchThroughProxy(t, client)
	if err == nil {
		t.Fatal("an interrupted proxy must fail the request")
	}
	okxErr, ok := err.(*Error)
	if !ok {
		t.Fatalf("err=%v", err)
	}
	if okxErr.Category != CategoryProxyInterrupted && okxErr.Category != CategoryProxyUnreachable {
		t.Fatalf("category=%q", okxErr.Category)
	}
	if target.connections() != 0 {
		t.Fatalf("the target was reached directly %d times", target.connections())
	}
	if client.RequestCount() != 1 {
		t.Fatalf("a proxied failure must not be retried: %d requests", client.RequestCount())
	}
}

// TestSOCKS5AuthenticationFailureFailsClosed proves the same rule for the
// SOCKS5 credential method.
func TestSOCKS5AuthenticationFailureFailsClosed(t *testing.T) {
	target := newCountingTarget(t)
	proxy := startSOCKSProxy(t, true, "tk-proxy-user", "the-right-secret")
	host, port := proxy.address()
	client := proxiedClient(t, target, &ProxyConfig{
		Type:     "socks5",
		Host:     host,
		Port:     port,
		Username: "tk-proxy-user",
		Password: "the-wrong-secret",
	})
	_, err := fetchThroughProxy(t, client)
	if err == nil {
		t.Fatal("a refused credential must fail the request")
	}
	okxErr, ok := err.(*Error)
	if !ok || okxErr.Category != CategoryProxyAuthFailed {
		t.Fatalf("err=%v", err)
	}
	if target.connections() != 0 {
		t.Fatalf("the target was reached directly %d times", target.connections())
	}
}
