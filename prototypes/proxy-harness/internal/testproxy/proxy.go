// Package testproxy implements the three proxy entries used by the harness:
// plain HTTP (CONNECT + absolute-URI forwarding), HTTPS (TLS then CONNECT) and
// SOCKS5 with username/password authentication. Every outbound connection is
// bound to a dedicated loopback source address so the endpoints can tell
// proxied traffic from accidental direct traffic.
package testproxy

import (
	"bufio"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Fault is the injectable failure mode.
type Fault string

const (
	FaultNone        Fault = "none"
	FaultUnreachable Fault = "unreachable"
	FaultAuth        Fault = "auth"
	FaultCut         Fault = "cut"
	FaultCutAfter    Fault = "cut-after-connect"
)

// Config configures one proxy entry.
type Config struct {
	Scheme    string // http, https, socks5
	Listen    string // host:port, port may be 0
	User      string
	Pass      string
	SourceIP  string
	Fault     Fault
	CutBytes  int
	CutDelay  time.Duration
	LogPath   string
	TLSConfig *tls.Config
}

// Stats is a snapshot of one proxy entry's counters.
type Stats struct {
	Scheme       string `json:"scheme"`
	Accepted     int64  `json:"accepted"`
	Tunnels      int64  `json:"tunnels"`
	Cuts         int64  `json:"cuts"`
	AuthRejected int64  `json:"auth_rejected"`
	Closed       bool   `json:"closed"`
}

// Proxy is a running proxy entry.
type Proxy struct {
	Scheme string

	ln   net.Listener
	cfg  Config
	logf *os.File
	mu   sync.Mutex

	fault         atomic.Value // Fault
	accepted      atomic.Int64
	tunnels       atomic.Int64
	cuts          atomic.Int64
	authRejected  atomic.Int64
	listenerClose atomic.Bool
}

// Start binds the listener and serves connections in the background.
func Start(cfg Config) (*Proxy, error) {
	ln, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return nil, err
	}
	if cfg.Scheme == "https" {
		ln = tls.NewListener(ln, cfg.TLSConfig)
	}
	f, err := os.OpenFile(cfg.LogPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		ln.Close()
		return nil, err
	}
	p := &Proxy{Scheme: cfg.Scheme, ln: ln, cfg: cfg, logf: f}
	p.fault.Store(cfg.Fault)
	go p.serve()
	return p, nil
}

// Port reports the bound port.
func (p *Proxy) Port() int { return p.ln.Addr().(*net.TCPAddr).Port }

// SetFault switches the injection mode for connections accepted later.
func (p *Proxy) SetFault(f Fault) { p.fault.Store(f) }

// CurrentFault reports the active injection mode.
func (p *Proxy) CurrentFault() Fault {
	if v := p.fault.Load(); v != nil {
		return v.(Fault)
	}
	return FaultNone
}

// CloseListener stops accepting new connections; counters stay readable.
func (p *Proxy) CloseListener() {
	p.listenerClose.Store(true)
	_ = p.ln.Close()
}

// Stats reports counters for the matrix evidence.
func (p *Proxy) Stats() Stats {
	return Stats{
		Scheme:       p.Scheme,
		Accepted:     p.accepted.Load(),
		Tunnels:      p.tunnels.Load(),
		Cuts:         p.cuts.Load(),
		AuthRejected: p.authRejected.Load(),
		Closed:       p.listenerClose.Load(),
	}
}

// Close stops the listener.
func (p *Proxy) Close() {
	_ = p.ln.Close()
	_ = p.logf.Close()
}

func (p *Proxy) serve() {
	for {
		conn, err := p.ln.Accept()
		if err != nil {
			return
		}
		go p.handle(conn)
	}
}

type logLine struct {
	At      string `json:"at"`
	Scheme  string `json:"scheme"`
	Client  string `json:"client"`
	Target  string `json:"target"`
	Outcome string `json:"outcome"`
	Fault   string `json:"fault"`
}

func (p *Proxy) logfLine(l logLine) {
	l.At = time.Now().UTC().Format(time.RFC3339Nano)
	l.Scheme = p.Scheme
	l.Fault = string(p.CurrentFault())
	b, _ := json.Marshal(l)
	p.mu.Lock()
	_, _ = p.logf.Write(append(b, '\n'))
	p.mu.Unlock()
}

func (p *Proxy) handle(conn net.Conn) {
	defer conn.Close()
	p.accepted.Add(1)
	client := conn.RemoteAddr().String()
	if p.CurrentFault() == FaultUnreachable {
		p.logfLine(logLine{Client: client, Target: "-", Outcome: "reset"})
		if tcp, ok := conn.(*net.TCPConn); ok {
			_ = tcp.SetLinger(0)
		}
		return
	}
	switch p.Scheme {
	case "socks5":
		p.handleSOCKS(conn, client)
	default:
		p.handleHTTP(conn, client)
	}
}

func (p *Proxy) checkBasic(header string) bool {
	const prefix = "Basic "
	if !strings.HasPrefix(header, prefix) {
		return false
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(header, prefix))
	if err != nil {
		return false
	}
	user, pass, ok := strings.Cut(string(raw), ":")
	return ok && user == p.cfg.User && pass == p.cfg.Pass
}

func (p *Proxy) handleHTTP(conn net.Conn, client string) {
	br := bufio.NewReader(conn)
	for {
		req, err := http.ReadRequest(br)
		if err != nil {
			p.logfLine(logLine{Client: client, Target: "-", Outcome: "bad-request"})
			return
		}
		if !p.checkBasic(req.Header.Get("Proxy-Authorization")) {
			p.authRejected.Add(1)
			p.logfLine(logLine{Client: client, Target: req.Host, Outcome: "auth-rejected"})
			fmt.Fprint(conn, "HTTP/1.1 407 Proxy Authentication Required\r\n"+
				"Proxy-Authenticate: Basic realm=\"proxy-harness\"\r\nContent-Length: 0\r\n\r\n")
			return
		}
		if req.Method == http.MethodConnect {
			p.tunnel(conn, br, req.Host, client)
			return
		}
		p.forward(conn, br, req, client)
		return
	}
}

func (p *Proxy) dial(target, client string) (net.Conn, bool) {
	d := net.Dialer{Timeout: 3 * time.Second}
	if p.cfg.SourceIP != "" {
		d.LocalAddr = &net.TCPAddr{IP: net.ParseIP(p.cfg.SourceIP)}
	}
	up, err := d.Dial("tcp", target)
	if err != nil {
		p.logfLine(logLine{Client: client, Target: target, Outcome: "dial-failed"})
		return nil, false
	}
	return up, true
}

func (p *Proxy) tunnel(conn net.Conn, br *bufio.Reader, target, client string) {
	up, ok := p.dial(target, client)
	if !ok {
		fmt.Fprint(conn, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
		return
	}
	defer up.Close()
	fmt.Fprint(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
	p.tunnels.Add(1)
	p.logfLine(logLine{Client: client, Target: target, Outcome: "tunnel-open"})
	p.pipe(conn, br, up, target, client)
}

func (p *Proxy) forward(conn net.Conn, br *bufio.Reader, req *http.Request, client string) {
	target := req.Host
	if !strings.Contains(target, ":") {
		target += ":80"
	}
	up, ok := p.dial(target, client)
	if !ok {
		fmt.Fprint(conn, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
		return
	}
	defer up.Close()
	req.RequestURI = ""
	req.URL.Scheme = "http"
	req.URL.Host = req.Host
	req.Header.Del("Proxy-Authorization")
	if err := req.Write(up); err != nil {
		p.logfLine(logLine{Client: client, Target: target, Outcome: "write-failed"})
		return
	}
	p.logfLine(logLine{Client: client, Target: target, Outcome: "forward-open"})
	p.pipe(conn, br, up, target, client)
}

// pipe copies bytes both ways. FaultCut closes the connection after CutBytes
// have travelled from the client to the target.
func (p *Proxy) pipe(client net.Conn, clientR *bufio.Reader, up net.Conn, target, clientAddr string) {
	if p.CurrentFault() == FaultCut {
		// Forward a few bytes, then cut both directions so the client sees a
		// truncated response (REST) or an aborted WebSocket.
		go func() { _, _ = io.Copy(up, clientR) }()
		_, _ = io.CopyN(client, up, int64(p.cfg.CutBytes))
		_ = client.Close()
		_ = up.Close()
		p.cuts.Add(1)
		p.logfLine(logLine{Client: clientAddr, Target: target, Outcome: "cut"})
		return
	}
	if p.CurrentFault() == FaultCutAfter {
		// Let the handshake and at least one exchange complete, then cut the
		// established connection. Once the matrix sets the proxy back to
		// "none", later connections are unaffected and must succeed.
		delay := p.cfg.CutDelay
		if delay <= 0 {
			delay = 400 * time.Millisecond
		}
		go func(c, u net.Conn) {
			time.Sleep(delay)
			_ = c.Close()
			_ = u.Close()
			p.cuts.Add(1)
			p.logfLine(logLine{Client: clientAddr, Target: target, Outcome: "cut-established"})
		}(client, up)
	}
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(up, clientR)
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(client, up)
		done <- struct{}{}
	}()
	<-done
}

func (p *Proxy) handleSOCKS(conn net.Conn, client string) {
	br := bufio.NewReader(conn)
	head := make([]byte, 2)
	if _, err := io.ReadFull(br, head); err != nil || head[0] != 5 {
		p.logfLine(logLine{Client: client, Target: "-", Outcome: "bad-greeting"})
		return
	}
	methods := make([]byte, int(head[1]))
	if _, err := io.ReadFull(br, methods); err != nil {
		return
	}
	if !containsByte(methods, 2) {
		_, _ = conn.Write([]byte{5, 0xff})
		p.logfLine(logLine{Client: client, Target: "-", Outcome: "no-auth-method"})
		return
	}
	_, _ = conn.Write([]byte{5, 2})
	if err := p.socksAuth(conn, br); err != nil {
		p.authRejected.Add(1)
		p.logfLine(logLine{Client: client, Target: "-", Outcome: "auth-rejected"})
		return
	}
	target, err := socksRequest(conn, br)
	if err != nil {
		p.logfLine(logLine{Client: client, Target: "-", Outcome: "bad-request"})
		return
	}
	up, ok := p.dial(target, client)
	if !ok {
		_, _ = conn.Write([]byte{5, 4, 0, 1, 0, 0, 0, 0, 0, 0})
		return
	}
	defer up.Close()
	_, _ = conn.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0})
	p.tunnels.Add(1)
	p.logfLine(logLine{Client: client, Target: target, Outcome: "socks-open"})
	p.pipe(conn, br, up, target, client)
}

func (p *Proxy) socksAuth(conn net.Conn, br *bufio.Reader) error {
	ver := make([]byte, 2)
	if _, err := io.ReadFull(br, ver); err != nil || ver[0] != 1 {
		return fmt.Errorf("bad auth version")
	}
	user := make([]byte, int(ver[1]))
	if _, err := io.ReadFull(br, user); err != nil {
		return err
	}
	plen := make([]byte, 1)
	if _, err := io.ReadFull(br, plen); err != nil {
		return err
	}
	pass := make([]byte, int(plen[0]))
	if _, err := io.ReadFull(br, pass); err != nil {
		return err
	}
	ok := string(user) == p.cfg.User && string(pass) == p.cfg.Pass
	status := byte(1)
	if ok {
		status = 0
	}
	if _, err := conn.Write([]byte{1, status}); err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("bad credentials")
	}
	return nil
}

func socksRequest(conn net.Conn, br *bufio.Reader) (string, error) {
	hdr := make([]byte, 4)
	if _, err := io.ReadFull(br, hdr); err != nil {
		return "", err
	}
	if hdr[0] != 5 || hdr[1] != 1 {
		return "", fmt.Errorf("unsupported command")
	}
	var host string
	switch hdr[3] {
	case 1:
		b := make([]byte, 4)
		if _, err := io.ReadFull(br, b); err != nil {
			return "", err
		}
		host = net.IP(b).String()
	case 3:
		l := make([]byte, 1)
		if _, err := io.ReadFull(br, l); err != nil {
			return "", err
		}
		b := make([]byte, int(l[0]))
		if _, err := io.ReadFull(br, b); err != nil {
			return "", err
		}
		host = string(b)
	default:
		return "", fmt.Errorf("unsupported address type")
	}
	pb := make([]byte, 2)
	if _, err := io.ReadFull(br, pb); err != nil {
		return "", err
	}
	port := binary.BigEndian.Uint16(pb)
	return net.JoinHostPort(host, fmt.Sprint(port)), nil
}

func containsByte(b []byte, v byte) bool {
	for _, x := range b {
		if x == v {
			return true
		}
	}
	return false
}

// NewLogger returns a logger that never writes credentials.
func NewLogger(prefix string) *log.Logger {
	return log.New(os.Stderr, prefix+" ", log.LstdFlags)
}
