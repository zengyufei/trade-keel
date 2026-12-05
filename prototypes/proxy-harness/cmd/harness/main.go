// Command harness starts the #10 proxy test surface: two controlled endpoints
// (A for the OKX link, B for the K-line service link) plus three proxy entries
// (HTTP, HTTPS, SOCKS5). All ports come from environment variables and may be
// 0 so the kernel assigns them. It prints one JSON readiness line on stdout
// and exits on SIGINT/SIGTERM.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/zengyufei/trade-keel/prototypes/proxy-harness/internal/certs"
	"github.com/zengyufei/trade-keel/prototypes/proxy-harness/internal/endpoint"
	"github.com/zengyufei/trade-keel/prototypes/proxy-harness/internal/testproxy"
)

func env(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func envInt(name string, def int) int {
	v := os.Getenv(name)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		fmt.Fprintf(os.Stderr, "invalid %s=%q\n", name, v)
		os.Exit(2)
	}
	return n
}

func main() {
	runID := os.Getenv("RUN_ID")
	if runID == "" {
		fmt.Fprintln(os.Stderr, "RUN_ID is required")
		os.Exit(2)
	}
	caDir := env("CA_DIR", filepath.Join(os.TempDir(), "proxy-harness-ca-"+runID))
	logDir := env("LOG_DIR", filepath.Join(os.TempDir(), "proxy-harness-log-"+runID))
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		fmt.Fprintln(os.Stderr, "log dir:", err)
		os.Exit(1)
	}

	bundle, err := certs.Generate(caDir)
	if err != nil {
		fmt.Fprintln(os.Stderr, "certs:", err)
		os.Exit(1)
	}

	sourceIP := env("PROXY_SOURCE_ADDR", "127.0.0.3")
	epA := &endpoint.Server{Name: "A", Addr: env("EP_A_ADDR", "127.0.0.1"), RunID: runID, ProxySource: sourceIP}
	if err := epA.Start(envInt("EP_A_HTTP_PORT", 0), envInt("EP_A_HTTPS_PORT", 0), bundle.LeafCert, bundle.LeafKey); err != nil {
		fmt.Fprintln(os.Stderr, "endpoint A:", err)
		os.Exit(1)
	}
	epB := &endpoint.Server{Name: "B", Addr: env("EP_B_ADDR", "127.0.0.2"), RunID: runID, ProxySource: sourceIP}
	if err := epB.Start(envInt("EP_B_HTTP_PORT", 0), envInt("EP_B_HTTPS_PORT", 0), bundle.LeafCert, bundle.LeafKey); err != nil {
		fmt.Fprintln(os.Stderr, "endpoint B:", err)
		os.Exit(1)
	}

	fault := testproxy.Fault(env("PROXY_FAULT", "none"))
	user := env("PROXY_AUTH_USER", "proxy")
	pass := env("PROXY_AUTH_PASS", "proxy")
	cutDelay := time.Duration(envInt("PROXY_CUT_DELAY_MS", 600)) * time.Millisecond

	proxies := map[string]*testproxy.Proxy{}
	for _, scheme := range []string{"http", "https", "socks5"} {
		cfg := testproxy.Config{
			Scheme:   scheme,
			Listen:   fmt.Sprintf("127.0.0.1:%d", envInt("PROXY_"+strings.ToUpper(scheme)+"_PORT", 0)),
			User:     user,
			Pass:     pass,
			SourceIP: sourceIP,
			Fault:    fault,
			CutBytes: envInt("PROXY_CUT_BYTES", 64),
			CutDelay: cutDelay,
			LogPath:  filepath.Join(logDir, "proxy-"+scheme+".jsonl"),
		}
		if scheme == "https" {
			cfg.TLSConfig = tlsServerConfig(bundle)
		}
		p, err := testproxy.Start(cfg)
		if err != nil {
			fmt.Fprintf(os.Stderr, "proxy %s: %v\n", scheme, err)
			os.Exit(1)
		}
		proxies[scheme] = p
	}

	admin, err := newAdmin(proxies)
	if err != nil {
		fmt.Fprintln(os.Stderr, "admin:", err)
		os.Exit(1)
	}

	ready := map[string]any{
		"ready":      true,
		"run_id":     runID,
		"ca_cert":    bundle.CACert,
		"admin_port": admin.Port(),
		"endpoints": map[string]any{
			"A": map[string]any{"addr": epA.Addr, "http_port": epA.HTTPPort(), "https_port": epA.HTTPSPort()},
			"B": map[string]any{"addr": epB.Addr, "http_port": epB.HTTPPort(), "https_port": epB.HTTPSPort()},
		},
		"proxies": map[string]any{
			"http":   proxies["http"].Port(),
			"https":  proxies["https"].Port(),
			"socks5": proxies["socks5"].Port(),
		},
	}
	enc := json.NewEncoder(os.Stdout)
	if err := enc.Encode(ready); err != nil {
		fmt.Fprintln(os.Stderr, "ready:", err)
		os.Exit(1)
	}

	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM)
	<-ch
	admin.Close()
	for _, p := range proxies {
		p.Close()
	}
	epA.Close()
	epB.Close()
}
