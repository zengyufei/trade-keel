// Command matrix runs the #10 proxy matrix one cell at a time. Every cell gets
// its own harness process, its own kernel-assigned ports and its own raw log
// directory, so a cell cannot inherit state from the previous one.
package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type readyInfo struct {
	Ready     bool   `json:"ready"`
	RunID     string `json:"run_id"`
	CACert    string `json:"ca_cert"`
	AdminPort int    `json:"admin_port"`
	Endpoints map[string]struct {
		Addr      string `json:"addr"`
		HTTPPort  int    `json:"http_port"`
		HTTPSPort int    `json:"https_port"`
	} `json:"endpoints"`
	Proxies map[string]int `json:"proxies"`
}

// cellSpec describes one matrix cell.
type cellSpec struct {
	Name       string
	Endpoint   string // A or B
	Scheme     string // proxy entry: http|https|socks5
	Proto      string // rest|ws
	Fault      string // none|unreachable|auth|cut|cut-after-connect
	WrongAuth  bool
	TargetTLS  bool // target speaks HTTPS/WSS regardless of the proxy scheme
	ForwardURI bool // REST via absolute-URI forward instead of CONNECT
	Refused    bool // close the proxy listener before probing
	Recover    bool // established -> cut -> recover
	Pending    bool
}

type cellResult struct {
	Name   string
	Scheme string
	Proto  string
	Fault  string
	Status string
	Class  string
	Detail string
	Direct int
	Logs   string
}

func main() {
	harness := os.Getenv("HARNESS_BIN")
	probe := os.Getenv("PROBE_BIN")
	outDir := os.Getenv("OUT_DIR")
	if harness == "" || probe == "" || outDir == "" {
		fmt.Fprintln(os.Stderr, "HARNESS_BIN, PROBE_BIN and OUT_DIR are required")
		os.Exit(2)
	}
	rawDir := filepath.Join(outDir, "raw")
	if err := os.MkdirAll(rawDir, 0o755); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	canary := newCanary()
	if err := os.WriteFile(filepath.Join(rawDir, ".canary"), []byte(canary), 0o600); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	links := []struct {
		name     string
		pending  bool
		endpoint string
	}{
		{"go-okx", false, "A"},
		{"desktop-okx", true, "A"},
		{"desktop-kline_service", true, "B"},
	}
	schemes := []string{"http", "https", "socks5"}
	protos := []string{"rest", "ws"}
	faults := []string{"unreachable", "auth", "cut"}

	success := []cellSpec{}
	fail := []cellSpec{}
	reconnect := []cellSpec{}

	for _, link := range links {
		for _, scheme := range schemes {
			for _, proto := range protos {
				success = append(success, cellSpec{
					Name:      fmt.Sprintf("success/%s/%s/%s", link.name, scheme, proto),
					Endpoint:  link.endpoint,
					Scheme:    scheme,
					Proto:     proto,
					Fault:     "none",
					TargetTLS: scheme == "https",
					Pending:   link.pending,
				})
			}
		}
	}
	// Target TLS is independent of the proxy scheme: the two most common real
	// combinations are an http proxy in front of an https target and a socks5
	// proxy in front of a wss target.
	for _, scheme := range []string{"http", "socks5"} {
		for _, proto := range protos {
			success = append(success, cellSpec{
				Name:      fmt.Sprintf("success/go-okx/%s/https-target/%s", scheme, proto),
				Endpoint:  "A",
				Scheme:    scheme,
				Proto:     proto,
				Fault:     "none",
				TargetTLS: true,
			})
		}
	}
	// One absolute-URI cell so the proxy's forward branch is exercised.
	success = append(success, cellSpec{
		Name:       "success/go-okx/http/forward-uri/rest",
		Endpoint:   "A",
		Scheme:     "http",
		Proto:      "rest",
		Fault:      "none",
		ForwardURI: true,
	})

	for _, link := range links {
		for _, scheme := range schemes {
			for _, fault := range faults {
				fail = append(fail, cellSpec{
					Name:      fmt.Sprintf("fail/%s/%s/%s", link.name, scheme, fault),
					Endpoint:  link.endpoint,
					Scheme:    scheme,
					Proto:     "rest",
					Fault:     fault,
					WrongAuth: fault == "auth",
					Pending:   link.pending,
				})
			}
		}
	}
	// "refused" is distinct from "unreachable": the listener is gone, so the
	// probe gets ECONNREFUSED instead of an accepted-then-reset connection.
	for _, scheme := range schemes {
		fail = append(fail, cellSpec{
			Name:     fmt.Sprintf("fail/go-okx/%s/refused", scheme),
			Endpoint: "A",
			Scheme:   scheme,
			Proto:    "rest",
			Fault:    "none",
			Refused:  true,
		})
	}

	for _, link := range links {
		for _, scheme := range schemes {
			reconnect = append(reconnect, cellSpec{
				Name:     fmt.Sprintf("reconnect/%s/%s", link.name, scheme),
				Endpoint: link.endpoint,
				Scheme:   scheme,
				Proto:    "ws",
				Fault:    "cut-after-connect",
				Recover:  true,
				Pending:  link.pending,
			})
		}
	}

	results := []cellResult{}
	ports := []string{}
	for _, spec := range append(append(append([]cellSpec{}, success...), fail...), reconnect...) {
		if spec.Pending {
			results = append(results, cellResult{Name: spec.Name, Scheme: spec.Scheme, Proto: spec.Proto, Fault: spec.Fault, Status: "pending", Detail: "runner 接口占位，等 #8 合并后由 FrontendBot 接入"})
			continue
		}
		res, p := runCell(harness, probe, rawDir, canary, spec)
		results = append(results, res)
		ports = append(ports, p...)
	}

	writeSuccess(filepath.Join(outDir, "success-matrix.txt"), filter(results, "success/"))
	writeFail(filepath.Join(outDir, "fail-matrix.txt"), filter(results, "fail/"))
	writeReconnect(filepath.Join(outDir, "reconnect.txt"), filter(results, "reconnect/"))
	writeNoDirect(filepath.Join(outDir, "no-direct.txt"), filter(results, ""))
	writePorts(filepath.Join(outDir, "ports.txt"), ports)

	if bad := countFailures(results); bad > 0 {
		fmt.Fprintf(os.Stderr, "matrix: %d unexpected cell results\n", bad)
		os.Exit(1)
	}
	fmt.Println("matrix: all implemented cells as expected; desktop cells pending")
}

func newCanary() string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return "canary_" + hex.EncodeToString(b)
}

func filter(rows []cellResult, prefix string) []cellResult {
	out := []cellResult{}
	for _, r := range rows {
		if prefix == "" || strings.HasPrefix(r.Name, prefix) {
			out = append(out, r)
		}
	}
	return out
}

func setEnv(env []string, key, val string) []string {
	prefix := key + "="
	out := make([]string, 0, len(env)+1)
	for _, e := range env {
		if !strings.HasPrefix(e, prefix) {
			out = append(out, e)
		}
	}
	return append(out, prefix+val)
}

func runCell(harness, probe, rawDir, canary string, spec cellSpec) (cellResult, []string) {
	slug := strings.NewReplacer("/", "_", " ", "_").Replace(spec.Name)
	dir := filepath.Join(rawDir, slug)
	// Each cell starts from an empty directory so logs and probe output are
	// evidence for this run only, never appended to an earlier one.
	if err := os.RemoveAll(dir); err != nil {
		return cellResult{Name: spec.Name, Status: "error", Detail: err.Error()}, nil
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return cellResult{Name: spec.Name, Status: "error", Detail: err.Error()}, nil
	}
	fault := spec.Fault
	if fault == "" {
		fault = "none"
	}
	env := os.Environ()
	env = setEnv(env, "RUN_ID", slug)
	env = setEnv(env, "CA_DIR", filepath.Join(dir, "ca"))
	env = setEnv(env, "LOG_DIR", filepath.Join(dir, "logs"))
	env = setEnv(env, "PROXY_AUTH_USER", "proxy_user")
	env = setEnv(env, "PROXY_AUTH_PASS", canary)
	env = setEnv(env, "PROXY_FAULT", fault)
	env = setEnv(env, "PROXY_CUT_DELAY_MS", "600")
	if spec.WrongAuth {
		env = setEnv(env, "PROXY_AUTH_PASS", "wrong_"+canary)
	}

	cmd := exec.Command(harness)
	cmd.Env = env
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return cellResult{Name: spec.Name, Status: "error", Detail: err.Error()}, nil
	}
	stderr, _ := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		return cellResult{Name: spec.Name, Status: "error", Detail: err.Error()}, nil
	}
	defer func() {
		_ = cmd.Process.Signal(os.Interrupt)
		_, _ = io.Copy(io.Discard, stderr)
		_ = cmd.Wait()
	}()

	sc := bufio.NewScanner(stdout)
	if !sc.Scan() {
		return cellResult{Name: spec.Name, Status: "error", Detail: "harness did not print readiness"}, nil
	}
	var info readyInfo
	if err := json.Unmarshal(sc.Bytes(), &info); err != nil || !info.Ready {
		return cellResult{Name: spec.Name, Status: "error", Detail: "bad readiness line: " + sc.Text()}, nil
	}
	ep := info.Endpoints[spec.Endpoint]
	schemePort := info.Proxies[spec.Scheme]
	target := targetURL(ep.Addr, ep.HTTPPort, ep.HTTPSPort, info.RunID, spec.Proto, spec.TargetTLS)
	proxyURL := fmt.Sprintf("%s://127.0.0.1:%d", spec.Scheme, schemePort)

	penv := os.Environ()
	penv = setEnv(penv, "SSL_CERT_FILE", info.CACert)
	penv = setEnv(penv, "PROBE_CA_FILE", info.CACert)
	penv = setEnv(penv, "NODE_EXTRA_CA_CERTS", info.CACert)
	penv = setEnv(penv, "PROBE_PROXY_USER", "proxy_user")
	penv = setEnv(penv, "PROBE_PROXY_PASS", canary)
	penv = setEnv(penv, "PROBE_CANARY", canary)

	args := []string{spec.Proto, "--proxy", proxyURL, "--target", target, "--timeout", "5s"}
	if spec.ForwardURI {
		args = append(args, "--forward-proxy")
	}
	if spec.Recover {
		args = append(args, "--recover", "8", "--recover-deadline", "20s")
	}

	var out []byte
	var code int
	switch {
	case spec.Refused:
		if _, err := adminCall(info.AdminPort, "/_admin/proxy/close?scheme="+spec.Scheme); err != nil {
			return cellResult{Name: spec.Name, Status: "error", Detail: "admin close: " + err.Error()}, nil
		}
		time.Sleep(150 * time.Millisecond)
		out, code = runProbe(probe, args, penv)
	case spec.Recover:
		var rerr error
		out, code, rerr = runRecoverCell(probe, args, penv, info.AdminPort, spec.Scheme)
		if rerr != nil {
			return cellResult{Name: spec.Name, Status: "FAIL", Detail: rerr.Error()}, nil
		}
	default:
		out, code = runProbe(probe, args, penv)
	}
	_ = os.WriteFile(filepath.Join(dir, "probe.log"), out, 0o600)

	directA := directCount(info.Endpoints["A"].Addr, info.Endpoints["A"].HTTPPort)
	directB := directCount(info.Endpoints["B"].Addr, info.Endpoints["B"].HTTPPort)
	totalDirect := directA + directB

	line := strings.TrimSpace(string(out))
	res := cellResult{
		Name:   spec.Name,
		Scheme: spec.Scheme,
		Proto:  spec.Proto,
		Fault:  fault,
		Direct: totalDirect,
		Logs:   proxyLogSummary(filepath.Join(dir, "logs")),
		Class:  field(line, "class"),
	}
	switch {
	case spec.Recover:
		if code == 0 && strings.Contains(line, "final=recovered") {
			res.Status = "pass"
		} else {
			res.Status = "FAIL"
		}
	case spec.Refused:
		if code == 1 && res.Class == "unreachable" {
			res.Status = "pass"
		} else {
			res.Status = "FAIL"
		}
	case strings.HasPrefix(spec.Name, "fail/"):
		if code == 1 {
			res.Status = "pass"
		} else {
			res.Status = "FAIL"
		}
	default:
		if code == 0 {
			res.Status = "pass"
		} else {
			res.Status = "FAIL"
		}
	}
	if totalDirect != 0 {
		res.Status = "FAIL"
	}
	res.Detail = line + fmt.Sprintf(" (exit=%d)", code)
	ports := fmt.Sprintf("%s proxy_%s=%d epA_http=%d epA_https=%d epB_http=%d epB_https=%d",
		slug, spec.Scheme, schemePort,
		info.Endpoints["A"].HTTPPort, info.Endpoints["A"].HTTPSPort,
		info.Endpoints["B"].HTTPPort, info.Endpoints["B"].HTTPSPort)
	return res, []string{ports}
}

func runProbe(probe string, args, env []string) ([]byte, int) {
	pc := exec.Command(probe, args...)
	pc.Env = env
	out, err := pc.CombinedOutput()
	return out, exitCode(err)
}

// runRecoverCell drives the P1-1 scenario: the probe establishes a WebSocket,
// the proxy cuts the live connection, the matrix turns injection off, and the
// same probe must reconnect through the same proxy entry.
func runRecoverCell(probe string, args, env []string, adminPort int, scheme string) ([]byte, int, error) {
	pc := exec.Command(probe, args...)
	pc.Env = env
	var buf bytes.Buffer
	pc.Stdout = &buf
	pc.Stderr = &buf
	if err := pc.Start(); err != nil {
		return nil, -1, err
	}
	done := make(chan error, 1)
	go func() { done <- pc.Wait() }()

	cut := false
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		body, err := adminCall(adminPort, "/_admin/stats")
		if err == nil {
			var st struct {
				Proxies map[string]struct {
					Cuts int64 `json:"cuts"`
				} `json:"proxies"`
			}
			if json.Unmarshal(body, &st) == nil && st.Proxies[scheme].Cuts >= 1 {
				cut = true
				break
			}
		}
		select {
		case err := <-done:
			return buf.Bytes(), exitCode(err), fmt.Errorf("probe exited before the cut was observed")
		case <-time.After(50 * time.Millisecond):
		}
	}
	if !cut {
		_ = pc.Process.Kill()
		<-done
		return buf.Bytes(), -1, fmt.Errorf("cut was not observed within 20s")
	}
	// Hold injection for a moment so at least one retry is rejected while the
	// fault is still active; only then stop injecting and let the same probe
	// recover. This makes attempts >= 2 in the evidence meaningful.
	time.Sleep(400 * time.Millisecond)
	if _, err := adminCall(adminPort, "/_admin/fault?scheme="+scheme+"&mode=none"); err != nil {
		_ = pc.Process.Kill()
		<-done
		return buf.Bytes(), -1, fmt.Errorf("admin fault reset: %w", err)
	}

	select {
	case err := <-done:
		return buf.Bytes(), exitCode(err), nil
	case <-time.After(45 * time.Second):
		_ = pc.Process.Kill()
		<-done
		return buf.Bytes(), -1, fmt.Errorf("probe did not finish within 45s after fault reset")
	}
}

func exitCode(err error) int {
	if err == nil {
		return 0
	}
	if ee, ok := err.(*exec.ExitError); ok {
		return ee.ExitCode()
	}
	return -1
}

func adminCall(port int, path string) ([]byte, error) {
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d%s", port, path))
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s returned %d", path, resp.StatusCode)
	}
	return io.ReadAll(resp.Body)
}

func targetURL(addr string, httpPort, httpsPort int, runID, proto string, targetTLS bool) string {
	port := httpPort
	scheme := "http"
	if targetTLS {
		port = httpsPort
		scheme = "https"
	}
	if proto == "ws" {
		if targetTLS {
			scheme = "wss"
		} else {
			scheme = "ws"
		}
		return fmt.Sprintf("%s://%s:%d/%s/ws", scheme, addr, port, runID)
	}
	return fmt.Sprintf("%s://%s:%d/%s/rest/ok", scheme, addr, port, runID)
}

func field(line, key string) string {
	prefix := key + "="
	for _, tok := range strings.Fields(line) {
		if strings.HasPrefix(tok, prefix) {
			return strings.TrimPrefix(tok, prefix)
		}
	}
	return ""
}

func directCount(addr string, port int) int {
	resp, err := http.Get(fmt.Sprintf("http://%s:%d/_admin/requests", addr, port))
	if err != nil {
		return -1
	}
	defer resp.Body.Close()
	var body struct {
		Direct int `json:"direct"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return -1
	}
	return body.Direct
}

func proxyLogSummary(dir string) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "logs=missing"
	}
	names := []string{}
	for _, e := range entries {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	return "logs=" + strings.Join(names, ",")
}

func writeSuccess(path string, rows []cellResult) {
	var b strings.Builder
	b.WriteString("# 成功矩阵：3 链路 × 3 代理入口 × REST/WS = 18 格，另加 4 格 TLS 解耦 + 1 格 absolute-URI\n")
	b.WriteString("# 桌面两链路在 #8 合并前为 pending，未填任何假数据\n")
	b.WriteString("# https-target 行表示代理入口与目标 TLS 相互独立（http 代理 + https 目标、socks5 代理 + wss 目标）\n")
	b.WriteString("# forward-uri 行走 absolute-URI 转发（GET http://host/path），不建 CONNECT 隧道\n\n")
	b.WriteString("cell\tstatus\tclass\tdirect\tdetail\n")
	for _, r := range rows {
		fmt.Fprintf(&b, "%s\t%s\t%s\t%d\t%s\n", r.Name, r.Status, r.Class, r.Direct, r.Detail)
	}
	_ = os.WriteFile(path, []byte(b.String()), 0o644)
}

func writeFail(path string, rows []cellResult) {
	var b strings.Builder
	b.WriteString("# 失败矩阵：3 链路 × 3 代理入口 × 3 故障档 = 27 格，另加 3 格 refused\n")
	b.WriteString("# unreachable = accept 后立即 RST；refused = 监听已关闭，探针拿到 connection refused（class=unreachable）\n")
	b.WriteString("# auth = 拒绝错误凭证；cut = 转发若干字节后切断\n\n")
	b.WriteString("cell\tstatus\tclass\tdirect\tdetail\n")
	for _, r := range rows {
		fmt.Fprintf(&b, "%s\t%s\t%s\t%d\t%s\n", r.Name, r.Status, r.Class, r.Direct, r.Detail)
	}
	_ = os.WriteFile(path, []byte(b.String()), 0o644)
}

func writeReconnect(path string, rows []cellResult) {
	var b strings.Builder
	b.WriteString("# 重连矩阵：3 链路 × 3 代理入口 = 9 格\n")
	b.WriteString("# 口径：WS 先建立并完成一次收发 → 代理切断已建立连接 → 同端口停止注入 → 探针重连成功\n")
	b.WriteString("# 每格记录 established_ms / cut_at_ms / recovery_ms / attempts / final=recovered\n")
	b.WriteString("# （旧 --reconnect 2 语义为总尝试 3 次，仅保留给手工单次探测，矩阵不再使用）\n\n")
	b.WriteString("cell\tstatus\tclass\tdirect\tdetail\n")
	for _, r := range rows {
		fmt.Fprintf(&b, "%s\t%s\t%s\t%d\t%s\n", r.Name, r.Status, r.Class, r.Direct, r.Detail)
	}
	_ = os.WriteFile(path, []byte(b.String()), 0o644)
}

func writeNoDirect(path string, rows []cellResult) {
	var b strings.Builder
	b.WriteString("# 零直连判定：端点按对端地址记账，非代理源地址（127.0.0.3）的请求即直连\n")
	b.WriteString("# 期望：每格 direct=0，合计 0；direct=-1 表示记账接口不可达，按失败计\n\n")
	b.WriteString("cell\tdirect\n")
	total := 0
	unavailable := 0
	for _, r := range rows {
		if r.Status == "pending" {
			continue
		}
		fmt.Fprintf(&b, "%s\t%d\n", r.Name, r.Direct)
		switch {
		case r.Direct > 0:
			total += r.Direct
		case r.Direct < 0:
			unavailable++
		}
	}
	fmt.Fprintf(&b, "\ntotal_direct_requests=%d\ndirect_unavailable_cells=%d\n", total, unavailable)
	_ = os.WriteFile(path, []byte(b.String()), 0o644)
}

func writePorts(path string, lines []string) {
	var b strings.Builder
	b.WriteString("# 每格实际端口（全部由内核分配，env 传 0）\n\n")
	for _, l := range lines {
		b.WriteString(l + "\n")
	}
	_ = os.WriteFile(path, []byte(b.String()), 0o644)
}

func countFailures(rows []cellResult) int {
	n := 0
	for _, r := range rows {
		if r.Status == "FAIL" || r.Status == "error" {
			n++
		}
	}
	return n
}
