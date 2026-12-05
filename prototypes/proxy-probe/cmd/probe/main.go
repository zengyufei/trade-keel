// Command probe performs one REST or WebSocket request through a proxy and
// reports the outcome in a single, credential-free line. It never falls back
// to a direct connection: if the proxy path fails, the probe fails.
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const usageText = `usage:
  probe rest --proxy <url> --target <url> [--expect success|fail] [--timeout 5s] [--forward-proxy] [--canary <s>]
  probe ws   --proxy <url> --target <ws-url> [--expect success|fail] [--timeout 5s] [--reconnect 2] [--recover 8]`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, usageText)
		os.Exit(2)
	}
	mode := os.Args[1]
	fs := flag.NewFlagSet(mode, flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	proxyURL := fs.String("proxy", "", "proxy URL (http://, https://, socks5://)")
	target := fs.String("target", "", "target URL")
	expect := fs.String("expect", "success", "expected outcome: success|fail")
	timeout := fs.Duration("timeout", 5*time.Second, "per-attempt timeout")
	canary := fs.String("canary", os.Getenv("PROBE_CANARY"), "canary string that must never appear in output (defaults to PROBE_CANARY)")
	reconnect := fs.Int("reconnect", 0, "WebSocket reconnect attempts after a drop")
	recover := fs.Int("recover", 0, "WebSocket mode: establish, wait for a cut, then retry until recovered")
	recoverDeadline := fs.Duration("recover-deadline", 30*time.Second, "how long --recover waits for the injected cut")
	recoverStability := fs.Duration("recover-stability", 1500*time.Millisecond, "how long a reconnect must stay up before it counts as recovered")
	forwardProxy := fs.Bool("forward-proxy", false, "REST: send an absolute-URI request instead of CONNECT")
	envFile := fs.String("env-file", "", "optional KEY=VALUE file with PROXY_USER/PROXY_PASS")
	caFile := fs.String("ca", os.Getenv("PROBE_CA_FILE"), "PEM CA file to trust (defaults to PROBE_CA_FILE, then SSL_CERT_FILE)")
	if err := fs.Parse(os.Args[2:]); err != nil {
		os.Exit(2)
	}
	if *proxyURL == "" || *target == "" {
		fmt.Fprintln(os.Stderr, usageText)
		os.Exit(2)
	}
	if *envFile != "" {
		if err := loadEnvFile(*envFile); err != nil {
			fmt.Fprintf(os.Stderr, "probe error: class=config detail=%s\n", sanitize(err.Error(), *canary))
			os.Exit(2)
		}
	}
	pu, err := url.Parse(*proxyURL)
	if err != nil {
		fmt.Fprintf(os.Stderr, "probe error: class=config detail=%s\n", sanitize(err.Error(), *canary))
		os.Exit(2)
	}
	user, pass := proxyCredentials(pu)
	roots, err := loadRoots(*caFile)
	if err != nil {
		fmt.Fprintf(os.Stderr, "probe error: class=config detail=%s\n", sanitize(err.Error(), *canary))
		os.Exit(2)
	}

	dialer := &proxyDialer{proxy: pu, user: user, pass: pass, timeout: *timeout, roots: roots}
	var runErr error
	var attempts int
	var extras string
	switch mode {
	case "rest":
		if *forwardProxy {
			runErr = doRESTForward(pu, user, pass, *target, *timeout, roots)
		} else {
			runErr = doREST(dialer, *target, *timeout, roots)
		}
		attempts = 1
	case "ws":
		if *recover > 0 {
			var st recoverStats
			st, runErr = doRecover(dialer, *target, *timeout, roots, *recover, *recoverDeadline, *recoverStability)
			attempts = st.Attempts
			mode = "recover"
			extras = fmt.Sprintf(" established_ms=%d cut_at_ms=%d recovery_ms=%d", st.EstablishedMS, st.CutAtMS, st.RecoveryMS)
			if runErr == nil {
				extras += " final=recovered"
			}
		} else {
			attempts, runErr = doWS(dialer, *target, *timeout, *reconnect, roots)
		}
	default:
		fmt.Fprintln(os.Stderr, usageText)
		os.Exit(2)
	}

	class := "none"
	if runErr != nil {
		class = classify(runErr)
	}
	result := "expected"
	if (runErr == nil) != (*expect == "success") {
		result = "unexpected"
	}
	line := fmt.Sprintf("probe result=%s mode=%s proxy=%s target=%s attempts=%d class=%s",
		result, mode, redactProxy(pu), redactTarget(*target), attempts, class)
	line += extras
	if runErr != nil {
		line += " detail=" + sanitize(runErr.Error(), *canary)
		fmt.Fprintln(os.Stderr, line)
		os.Exit(1)
	}
	fmt.Println(line)
	if *expect != "success" {
		os.Exit(1)
	}
}

func proxyCredentials(pu *url.URL) (string, string) {
	if pu.User != nil {
		user := pu.User.Username()
		pass, _ := pu.User.Password()
		return user, pass
	}
	return os.Getenv("PROBE_PROXY_USER"), os.Getenv("PROBE_PROXY_PASS")
}

func redactProxy(pu *url.URL) string {
	return pu.Scheme + "://" + pu.Host
}

func redactTarget(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return "<unparsed>"
	}
	return u.Scheme + "://" + u.Host + u.Path
}

func sanitize(s, canary string) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if canary != "" {
		s = strings.ReplaceAll(s, canary, "<canary>")
	}
	if i := strings.Index(s, "@"); i >= 0 {
		// Strip anything that looks like userinfo from URLs in error text.
		if j := strings.LastIndex(s[:i], "://"); j >= 0 {
			s = s[:j+3] + "<redacted>@" + s[i+1:]
		}
	}
	return s
}

func classify(err error) string {
	var ne net.Error
	msg := err.Error()
	switch {
	case errors.As(err, &ne) && ne.Timeout():
		return "timeout"
	case strings.Contains(msg, "407"), strings.Contains(msg, "authentication"), strings.Contains(msg, "auth"):
		return "auth"
	case strings.Contains(msg, "connection reset"), strings.Contains(msg, "EOF"),
		strings.Contains(msg, "closed"), strings.Contains(msg, "broken pipe"):
		return "disconnect"
	case strings.Contains(msg, "refused"), strings.Contains(msg, "unreachable"):
		return "unreachable"
	}
	return "error"
}

func doREST(d *proxyDialer, target string, timeout time.Duration, roots *x509.CertPool) error {
	tr := &http.Transport{
		DialContext:         d.DialContext,
		DisableKeepAlives:   true,
		ForceAttemptHTTP2:   false,
		TLSHandshakeTimeout: timeout,
		Proxy:               nil, // the dialer is the proxy; never direct
		TLSClientConfig:     &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
	}
	return getAndCheck(tr, target, timeout)
}

// doRESTForward sends an absolute-URI request (GET http://host/path HTTP/1.1)
// through an HTTP proxy instead of opening a CONNECT tunnel, exercising the
// proxy's forward branch.
func doRESTForward(pu *url.URL, user, pass, target string, timeout time.Duration, roots *x509.CertPool) error {
	proxyURL := *pu
	if user != "" || pass != "" {
		proxyURL.User = url.UserPassword(user, pass)
	}
	tr := &http.Transport{
		Proxy:               http.ProxyURL(&proxyURL),
		DisableKeepAlives:   true,
		ForceAttemptHTTP2:   false,
		TLSHandshakeTimeout: timeout,
		TLSClientConfig:     &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
	}
	return getAndCheck(tr, target, timeout)
}

func getAndCheck(tr *http.Transport, target string, timeout time.Duration) error {
	client := &http.Client{Transport: tr, Timeout: timeout}
	resp, err := client.Get(target)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	buf := make([]byte, 512)
	n, _ := resp.Body.Read(buf)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected status %d: %s", resp.StatusCode, strings.TrimSpace(string(buf[:n])))
	}
	return nil
}

type recoverStats struct {
	EstablishedMS int64
	CutAtMS       int64
	Attempts      int
	RecoveryMS    int64
}

// doRecover proves the "established, then interrupted, then recovered" path:
// it completes a WebSocket exchange, waits for the proxy to cut the live
// connection, then retries the same proxy endpoint until a new connection
// succeeds. A cut that never happens is a failure, not a pass.
func doRecover(d *proxyDialer, target string, timeout time.Duration, roots *x509.CertPool, maxAttempts int, cutDeadline, stability time.Duration) (recoverStats, error) {
	dialer := websocket.Dialer{
		NetDialContext:   d.DialContext,
		HandshakeTimeout: timeout,
		Proxy:            nil,
		TLSClientConfig:  &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
	}
	var st recoverStats
	start := time.Now()

	conn, _, err := dialer.Dial(target, nil)
	if err != nil {
		return st, fmt.Errorf("establish failed: %w", err)
	}
	st.EstablishedMS = time.Since(start).Milliseconds()
	_ = conn.SetReadDeadline(time.Now().Add(timeout))
	if err := conn.WriteMessage(websocket.TextMessage, []byte("ping")); err != nil {
		conn.Close()
		return st, fmt.Errorf("established but first write failed: %w", err)
	}
	if _, _, err := conn.ReadMessage(); err != nil {
		conn.Close()
		return st, fmt.Errorf("established but first exchange failed: %w", err)
	}

	_ = conn.SetReadDeadline(time.Now().Add(cutDeadline))
	_, _, readErr := conn.ReadMessage()
	conn.Close()
	st.CutAtMS = time.Since(start).Milliseconds()
	if readErr == nil {
		return st, fmt.Errorf("connection was never cut")
	}

	if maxAttempts <= 0 {
		maxAttempts = 5
	}
	var lastErr error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		st.Attempts++
		backoff := time.Duration(attempt) * 150 * time.Millisecond
		if backoff > time.Second {
			backoff = time.Second
		}
		time.Sleep(backoff)
		conn, _, err := dialer.Dial(target, nil)
		if err != nil {
			lastErr = err
			continue
		}
		_ = conn.SetReadDeadline(time.Now().Add(timeout))
		if err := conn.WriteMessage(websocket.TextMessage, []byte("ping")); err != nil {
			lastErr = err
			conn.Close()
			continue
		}
		if _, _, err := conn.ReadMessage(); err != nil {
			lastErr = err
			conn.Close()
			continue
		}
		// A connection that is cut right after the handshake is not a
		// recovery. Stay quiet for the stability window and accept only a read
		// timeout: any data or error means injection is still active.
		_ = conn.SetReadDeadline(time.Now().Add(stability))
		if _, _, err := conn.ReadMessage(); err != nil {
			var ne net.Error
			if !errors.As(err, &ne) || !ne.Timeout() {
				lastErr = err
				conn.Close()
				continue
			}
		} else {
			lastErr = fmt.Errorf("unexpected message during stability window")
			conn.Close()
			continue
		}
		st.RecoveryMS = time.Since(start).Milliseconds() - st.CutAtMS
		conn.Close()
		return st, nil
	}
	return st, fmt.Errorf("recovery-exhausted after %d attempts: %w", st.Attempts, lastErr)
}

func doWS(d *proxyDialer, target string, timeout time.Duration, reconnect int, roots *x509.CertPool) (int, error) {
	dialer := websocket.Dialer{
		NetDialContext:   d.DialContext,
		HandshakeTimeout: timeout,
		Proxy:            nil,
		TLSClientConfig:  &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
	}
	attempts := 0
	var lastErr error
	for attempt := 0; attempt <= reconnect; attempt++ {
		attempts++
		conn, _, err := dialer.Dial(target, nil)
		if err != nil {
			lastErr = err
			continue
		}
		_ = conn.SetReadDeadline(time.Now().Add(timeout))
		if err := conn.WriteMessage(websocket.TextMessage, []byte("ping")); err != nil {
			lastErr = err
			conn.Close()
			continue
		}
		_, _, err = conn.ReadMessage()
		conn.Close()
		if err != nil {
			lastErr = err
			continue
		}
		return attempts, nil
	}
	if reconnect > 0 && attempts > 1 {
		return attempts, fmt.Errorf("reconnect-exhausted after %d attempts: %w", attempts, lastErr)
	}
	return attempts, lastErr
}

type proxyDialer struct {
	proxy   *url.URL
	user    string
	pass    string
	timeout time.Duration
	roots   *x509.CertPool
}

func loadRoots(caFile string) (*x509.CertPool, error) {
	if caFile == "" {
		caFile = os.Getenv("SSL_CERT_FILE")
	}
	if caFile == "" {
		return nil, nil
	}
	pem, err := os.ReadFile(caFile)
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pem) {
		return nil, fmt.Errorf("no certificates in %s", caFile)
	}
	return pool, nil
}

func (d *proxyDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	switch d.proxy.Scheme {
	case "http", "https":
		return d.dialHTTPConnect(ctx, network, addr)
	case "socks5":
		return d.dialSOCKS5(ctx, network, addr)
	}
	return nil, fmt.Errorf("unsupported proxy scheme %q", d.proxy.Scheme)
}

func (d *proxyDialer) dialSOCKS5(ctx context.Context, network, addr string) (net.Conn, error) {
	base := &net.Dialer{Timeout: d.timeout}
	auth := &socksAuth{User: d.user, Password: d.pass}
	c, err := socks5Dial(ctx, d.proxy.Host, network, addr, auth, base)
	if err != nil {
		return nil, err
	}
	return c, nil
}

func loadEnvFile(path string) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		os.Setenv(strings.TrimSpace(k), strings.TrimSpace(v))
	}
	return nil
}
