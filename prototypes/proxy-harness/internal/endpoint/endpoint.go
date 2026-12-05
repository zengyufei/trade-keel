// Package endpoint implements the two controlled targets A and B. Each one
// serves REST and WebSocket over both HTTP and HTTPS and records every
// request together with the peer address, so the matrix can prove that no
// request arrived without going through the test proxy.
package endpoint

import (
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Request is one recorded hit on a controlled endpoint.
type Request struct {
	RunID  string `json:"run_id"`
	Scheme string `json:"scheme"`
	Path   string `json:"path"`
	Peer   string `json:"peer"`
	Kind   string `json:"kind"`
	At     string `json:"at"`
}

// Server is one endpoint (A or B) with its record book.
type Server struct {
	Name        string
	Addr        string
	RunID       string
	ProxySource string

	mu   sync.Mutex
	reqs []Request

	httpLn  net.Listener
	httpsLn net.Listener

	httpSrv  *http.Server
	httpsSrv *http.Server
}

// Start binds both listeners. Ports of 0 mean "let the kernel pick".
func (s *Server) Start(httpPort, httpsPort int, tlsCert, tlsKey string) error {
	var err error
	s.httpLn, err = net.Listen("tcp", net.JoinHostPort(s.Addr, itoa(httpPort)))
	if err != nil {
		return err
	}
	s.httpsLn, err = net.Listen("tcp", net.JoinHostPort(s.Addr, itoa(httpsPort)))
	if err != nil {
		return err
	}

	s.httpSrv = &http.Server{Handler: s.handler("http")}
	s.httpsSrv = &http.Server{Handler: s.handler("https")}
	go func() { _ = s.httpSrv.Serve(s.httpLn) }()
	go func() { _ = s.httpsSrv.ServeTLS(s.httpsLn, tlsCert, tlsKey) }()
	return nil
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [8]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}

// HTTPPort and HTTPSPort report the bound ports (useful when env passed 0).
func (s *Server) HTTPPort() int  { return s.httpLn.Addr().(*net.TCPAddr).Port }
func (s *Server) HTTPSPort() int { return s.httpsLn.Addr().(*net.TCPAddr).Port }

// Close stops both listeners.
func (s *Server) Close() {
	_ = s.httpSrv.Close()
	_ = s.httpsSrv.Close()
}

func (s *Server) record(scheme string, r *http.Request, kind string) {
	peer := r.RemoteAddr
	if host, _, err := net.SplitHostPort(peer); err == nil {
		peer = host
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reqs = append(s.reqs, Request{
		RunID:  s.RunID,
		Scheme: scheme,
		Path:   r.URL.Path,
		Peer:   peer,
		Kind:   kind,
		At:     time.Now().UTC().Format(time.RFC3339Nano),
	})
}

var upgrader = websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

func (s *Server) handler(scheme string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/_admin/requests", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		out := append([]Request(nil), s.reqs...)
		direct := 0
		for _, req := range out {
			if s.ProxySource != "" && req.Peer != s.ProxySource {
				direct++
			}
		}
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"endpoint": s.Name,
			"requests": out,
			"total":    len(out),
			"direct":   direct,
		})
	})
	mux.HandleFunc("/_admin/reset", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		s.reqs = nil
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if !strings.HasPrefix(path, "/"+s.RunID+"/") {
			http.Error(w, "missing run id prefix", http.StatusNotFound)
			return
		}
		if websocket.IsWebSocketUpgrade(r) {
			s.record(scheme, r, "ws")
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				mt, msg, err := conn.ReadMessage()
				if err != nil {
					return
				}
				if err := conn.WriteMessage(mt, append([]byte(s.Name+":"), msg...)); err != nil {
					return
				}
			}
		}
		s.record(scheme, r, "rest")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"endpoint": s.Name,
			"run_id":   s.RunID,
			"scheme":   scheme,
			"path":     path,
		})
	})
	return mux
}
