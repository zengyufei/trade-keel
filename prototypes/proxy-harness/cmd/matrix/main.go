// Command matrix runs the #10 proxy matrix one cell at a time. Every cell gets
// its own harness process, its own kernel-assigned ports and its own raw log
// directory, so a cell cannot inherit state from the previous one.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
)

const canary = "proxy_auth_canary"

type readyInfo struct {
	Ready     bool   `json:"ready"`
	RunID     string `json:"run_id"`
	CACert    string `json:"ca_cert"`
	Endpoints map[string]struct {
		Addr      string `json:"addr"`
		HTTPPort  int    `json:"http_port"`
		HTTPSPort int    `json:"https_port"`
	} `json:"endpoints"`
	Proxies map[string]int `json:"proxies"`
}

type cellResult struct {
	Name      string
	Link      string
	Scheme    string
	Proto     string
	Fault     string
	Status    string
	Detail    string
	Ports     string
	Direct    int
	ProxyLogs string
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

	success := []cellResult{}
	fail := []cellResult{}
	reconnect := []cellResult{}
	ports := []string{}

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

	for _, link := range links {
		for _, scheme := range schemes {
			for _, proto := range protos {
				name := fmt.Sprintf("success/%s/%s/%s", link.name, scheme, proto)
				if link.pending {
					success = append(success, cellResult{Name: name, Link: link.name, Scheme: scheme, Proto: proto, Status: "pending", Detail: "runner 接口占位，等 #8 合并后由 FrontendBot 接入"})
					continue
				}
				res, p := runCell(harness, probe, rawDir, name, link.endpoint, scheme, proto, "none", false, false)
				success = append(success, res)
				ports = append(ports, p...)
			}
		}
	}
	for _, link := range links {
		for _, scheme := range schemes {
			for _, fault := range faults {
				name := fmt.Sprintf("fail/%s/%s/%s", link.name, scheme, fault)
				if link.pending {
					fail = append(fail, cellResult{Name: name, Link: link.name, Scheme: scheme, Proto: "rest", Fault: fault, Status: "pending", Detail: "runner 接口占位，等 #8 合并后由 FrontendBot 接入"})
					continue
				}
				res, p := runCell(harness, probe, rawDir, name, link.endpoint, scheme, "rest", fault, fault == "auth", false)
				fail = append(fail, res)
				ports = append(ports, p...)
			}
		}
	}
	for _, link := range links {
		for _, scheme := range schemes {
			name := fmt.Sprintf("reconnect/%s/%s", link.name, scheme)
			if link.pending {
				reconnect = append(reconnect, cellResult{Name: name, Link: link.name, Scheme: scheme, Proto: "ws", Fault: "cut", Status: "pending", Detail: "runner 接口占位，等 #8 合并后由 FrontendBot 接入"})
				continue
			}
			res, p := runCell(harness, probe, rawDir, name, link.endpoint, scheme, "ws", "cut", false, true)
			reconnect = append(reconnect, res)
			ports = append(ports, p...)
		}
	}

	writeSuccess(filepath.Join(outDir, "success-matrix.txt"), success)
	writeFail(filepath.Join(outDir, "fail-matrix.txt"), fail)
	writeReconnect(filepath.Join(outDir, "reconnect.txt"), reconnect)
	writeNoDirect(filepath.Join(outDir, "no-direct.txt"), success, fail, reconnect)
	writePorts(filepath.Join(outDir, "ports.txt"), ports)

	if bad := countFailures(success) + countFailures(fail) + countFailures(reconnect); bad > 0 {
		fmt.Fprintf(os.Stderr, "matrix: %d unexpected cell results\n", bad)
		os.Exit(1)
	}
	fmt.Println("matrix: all implemented cells as expected; desktop cells pending")
}

func runCell(harness, probe, rawDir, name, endpoint, scheme, proto, fault string, wrongAuth, reconnect bool) (cellResult, []string) {
	slug := strings.NewReplacer("/", "_", " ", "_").Replace(name)
	dir := filepath.Join(rawDir, slug)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return cellResult{Name: name, Status: "error", Detail: err.Error()}, nil
	}
	env := append(os.Environ(),
		"RUN_ID="+slug,
		"CA_DIR="+filepath.Join(dir, "ca"),
		"LOG_DIR="+filepath.Join(dir, "logs"),
		"PROXY_AUTH_USER=proxy_user",
		"PROXY_AUTH_PASS="+canary,
		"PROXY_FAULT="+fault,
	)
	if wrongAuth {
		env = append(env, "PROXY_AUTH_PASS=wrong_"+canary)
	}
	cmd := exec.Command(harness)
	cmd.Env = env
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return cellResult{Name: name, Status: "error", Detail: err.Error()}, nil
	}
	stderr, _ := cmd.StderrPipe()
	if err := cmd.Start(); err != nil {
		return cellResult{Name: name, Status: "error", Detail: err.Error()}, nil
	}
	defer func() {
		_ = cmd.Process.Signal(os.Interrupt)
		_, _ = io.Copy(io.Discard, stderr)
		_ = cmd.Wait()
	}()

	sc := bufio.NewScanner(stdout)
	if !sc.Scan() {
		return cellResult{Name: name, Status: "error", Detail: "harness did not print readiness"}, nil
	}
	var info readyInfo
	if err := json.Unmarshal(sc.Bytes(), &info); err != nil || !info.Ready {
		return cellResult{Name: name, Status: "error", Detail: "bad readiness line: " + sc.Text()}, nil
	}
	ep := info.Endpoints[endpoint]
	schemePort := info.Proxies[scheme]

	target := targetURL(ep.Addr, ep.HTTPPort, ep.HTTPSPort, info.RunID, proto, scheme)
	proxyURL := fmt.Sprintf("%s://127.0.0.1:%d", scheme, schemePort)

	args := []string{proto, "--proxy", proxyURL, "--target", target, "--timeout", "5s", "--canary", canary}
	if proto == "ws" && reconnect {
		args = append(args, "--reconnect", "2")
	}
	pc := exec.Command(probe, args...)
	pc.Env = append(os.Environ(), "SSL_CERT_FILE="+info.CACert, "PROBE_CA_FILE="+info.CACert,
		"NODE_EXTRA_CA_CERTS="+info.CACert, "PROBE_PROXY_USER=proxy_user", "PROBE_PROXY_PASS="+canary)
	out, perr := pc.CombinedOutput()
	code := 0
	if perr != nil {
		if ee, ok := perr.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			code = -1
		}
	}
	_ = os.WriteFile(filepath.Join(dir, "probe.log"), out, 0o600)

	directA := directCount(info.Endpoints["A"].Addr, info.Endpoints["A"].HTTPPort)
	directB := directCount(info.Endpoints["B"].Addr, info.Endpoints["B"].HTTPPort)
	totalDirect := directA + directB

	logs := proxyLogSummary(filepath.Join(dir, "logs"))
	ports := fmt.Sprintf("%s proxy_%s=%d epA_http=%d epA_https=%d epB_http=%d epB_https=%d",
		slug, scheme, schemePort,
		info.Endpoints["A"].HTTPPort, info.Endpoints["A"].HTTPSPort,
		info.Endpoints["B"].HTTPPort, info.Endpoints["B"].HTTPSPort)

	res := cellResult{Name: name, Link: strings.Split(name, "/")[1], Scheme: scheme, Proto: proto, Fault: fault, Direct: totalDirect, ProxyLogs: logs, Ports: ports}
	line := strings.TrimSpace(string(out))
	switch {
	case reconnect:
		if code == 1 && strings.Contains(line, "reconnect-exhausted") && strings.Contains(line, "attempts=3") {
			res.Status = "pass"
		} else {
			res.Status = "FAIL"
		}
	case strings.HasPrefix(name, "fail/"):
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
	return res, []string{ports}
}

func targetURL(addr string, httpPort, httpsPort int, runID, proto, scheme string) string {
	// The endpoint scheme follows the proxy entry: https proxies still talk
	// plain HTTP to a loopback endpoint unless the cell is the TLS cell.
	useTLS := scheme == "https"
	port := httpPort
	urlScheme := "http"
	if useTLS {
		port = httpsPort
		urlScheme = "https"
	}
	if proto == "ws" {
		if useTLS {
			urlScheme = "wss"
		} else {
			urlScheme = "ws"
		}
		return fmt.Sprintf("%s://%s:%d/%s/ws", urlScheme, addr, port, runID)
	}
	return fmt.Sprintf("%s://%s:%d/%s/rest/ok", urlScheme, addr, port, runID)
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
	b.WriteString("# 成功矩阵：3 链路 × 3 代理入口 × REST/WS = 18 格\n")
	b.WriteString("# 桌面两链路在 #8 合并前为 pending，未填任何假数据\n\n")
	b.WriteString("cell\tstatus\tdetail\n")
	for _, r := range rows {
		fmt.Fprintf(&b, "%s\t%s\t%s\n", r.Name, r.Status, r.Detail)
	}
	_ = os.WriteFile(path, []byte(b.String()), 0o644)
}

func writeFail(path string, rows []cellResult) {
	var b strings.Builder
	b.WriteString("# 失败矩阵：3 链路 × 3 代理入口 × 3 故障档 = 27 格\n")
	b.WriteString("# 故障档：unreachable（立即 RST）、auth（拒绝错误凭证）、cut（转发若干字节后切断）\n\n")
	b.WriteString("cell\tstatus\tdetail\n")
	for _, r := range rows {
		fmt.Fprintf(&b, "%s\t%s\t%s\n", r.Name, r.Status, r.Detail)
	}
	_ = os.WriteFile(path, []byte(b.String()), 0o644)
}

func writeReconnect(path string, rows []cellResult) {
	var b strings.Builder
	b.WriteString("# 重连矩阵：3 链路 × 3 代理入口 = 9 格；每格 WebSocket 断线后重试 2 次（共 3 次尝试）\n\n")
	b.WriteString("cell\tstatus\tdetail\n")
	for _, r := range rows {
		fmt.Fprintf(&b, "%s\t%s\t%s\n", r.Name, r.Status, r.Detail)
	}
	_ = os.WriteFile(path, []byte(b.String()), 0o644)
}

func writeNoDirect(path string, groups ...[]cellResult) {
	var b strings.Builder
	b.WriteString("# 零直连判定：端点按对端地址记账，非代理源地址（127.0.0.3）的请求即直连\n")
	b.WriteString("# 期望：每格 direct=0，合计 0\n\n")
	b.WriteString("cell\tdirect\n")
	total := 0
	for _, rows := range groups {
		for _, r := range rows {
			if r.Status == "pending" {
				continue
			}
			fmt.Fprintf(&b, "%s\t%d\n", r.Name, r.Direct)
			if r.Direct > 0 {
				total += r.Direct
			}
		}
	}
	fmt.Fprintf(&b, "\ntotal_direct_requests=%d\n", total)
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
