package main

import (
	"encoding/json"
	"net"
	"net/http"
	"sort"
	"sync"

	"github.com/zengyufei/trade-keel/prototypes/proxy-harness/internal/testproxy"
)

// adminServer exposes the fault switch and the per-proxy counters on a
// separate loopback listener so the matrix can drive fault transitions
// (cut an established connection, then stop injecting) and observe them.
type adminServer struct {
	srv     *http.Server
	ln      net.Listener
	proxies map[string]*testproxy.Proxy
	mu      sync.Mutex
}

func newAdmin(proxies map[string]*testproxy.Proxy) (*adminServer, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	a := &adminServer{ln: ln, proxies: proxies}
	mux := http.NewServeMux()
	mux.HandleFunc("/_admin/stats", a.handleStats)
	mux.HandleFunc("/_admin/fault", a.handleFault)
	mux.HandleFunc("/_admin/proxy/close", a.handleClose)
	a.srv = &http.Server{Handler: mux}
	go func() { _ = a.srv.Serve(ln) }()
	return a, nil
}

// Port reports the loopback port the admin listener got.
func (a *adminServer) Port() int { return a.ln.Addr().(*net.TCPAddr).Port }

func (a *adminServer) Close() { _ = a.srv.Close() }

func (a *adminServer) handleStats(w http.ResponseWriter, _ *http.Request) {
	a.mu.Lock()
	out := map[string]testproxy.Stats{}
	for name, p := range a.proxies {
		out[name] = p.Stats()
	}
	a.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"proxies": out})
}

func (a *adminServer) handleFault(w http.ResponseWriter, r *http.Request) {
	mode := testproxy.Fault(r.URL.Query().Get("mode"))
	switch mode {
	case testproxy.FaultNone, testproxy.FaultUnreachable, testproxy.FaultCut, testproxy.FaultCutAfter:
	default:
		http.Error(w, "mode must be none|unreachable|cut|cut-after-connect", http.StatusBadRequest)
		return
	}
	schemes := a.schemes(r.URL.Query().Get("scheme"))
	a.mu.Lock()
	for _, s := range schemes {
		a.proxies[s].SetFault(mode)
	}
	a.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"mode": mode, "schemes": schemes})
}

func (a *adminServer) handleClose(w http.ResponseWriter, r *http.Request) {
	schemes := a.schemes(r.URL.Query().Get("scheme"))
	if len(schemes) == 0 {
		http.Error(w, "scheme must be http|https|socks5", http.StatusBadRequest)
		return
	}
	a.mu.Lock()
	for _, s := range schemes {
		a.proxies[s].CloseListener()
	}
	stats := map[string]testproxy.Stats{}
	for name, p := range a.proxies {
		stats[name] = p.Stats()
	}
	a.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"closed": schemes, "proxies": stats})
}

// schemes returns the requested scheme, or every scheme when the query is
// empty. An unknown scheme yields an empty slice and the caller reports it.
func (a *adminServer) schemes(scheme string) []string {
	if scheme == "" {
		out := make([]string, 0, len(a.proxies))
		for name := range a.proxies {
			out = append(out, name)
		}
		sort.Strings(out)
		return out
	}
	if _, ok := a.proxies[scheme]; ok {
		return []string{scheme}
	}
	return nil
}
