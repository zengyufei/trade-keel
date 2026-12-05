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
  probe rest --proxy <url> --target <url> [--expect success|fail] [--timeout 5s] [--canary <s>]
  probe ws   --proxy <url> --target <ws-url> [--expect success|fail] [--timeout 5s] [--reconnect 2]`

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
	canary := fs.String("canary", "", "canary string that must never appear in output")
	reconnect := fs.Int("reconnect", 0, "WebSocket reconnect attempts after a drop")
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
	switch mode {
	case "rest":
		runErr = doREST(dialer, *target, *timeout, roots)
		attempts = 1
	case "ws":
		attempts, runErr = doWS(dialer, *target, *timeout, *reconnect, roots)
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
