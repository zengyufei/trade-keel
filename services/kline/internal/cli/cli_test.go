package cli

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestValidateWorksFromAnyWorkingDirectory(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(root, "testdata", "valid.json")
	for _, cwd := range []string{root, t.TempDir()} {
		var stdout, stderr bytes.Buffer
		if code := Execute([]string{"validate", "--config", configPath}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "ok config=") || stderr.Len() != 0 {
			t.Fatalf("cwd=%s code=%d stdout=%q stderr=%q", cwd, code, stdout.String(), stderr.String())
		}
	}
}

func TestBadConfigExitCodeAndSecretRedaction(t *testing.T) {
	secret := "sk-test-fake-credential"
	configPath := filepath.Join(t.TempDir(), "bad.json")
	content := `{"version":1,"service":{"name":"` + secret + `","environment":"dev"},"logging":{"level":"info","format":"invalid"},"shutdown_timeout_seconds":2}`
	if err := os.WriteFile(configPath, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	for _, command := range []string{"validate", "run", "health"} {
		var stdout, stderr bytes.Buffer
		code := Execute([]string{command, "--config", configPath}, &stdout, &stderr)
		if code != 2 {
			t.Fatalf("%s exit=%d, want 2", command, code)
		}
		if strings.Contains(stdout.String()+stderr.String(), secret) {
			t.Fatalf("%s disclosed secret", command)
		}
		if strings.Count(stderr.String(), "\n") != 1 {
			t.Fatalf("error is not one line: %q", stderr.String())
		}
	}
}

func TestHealthReportsUnconfiguredWithoutHealthy(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := Execute([]string{"health", "--config", filepath.Join("..", "..", "testdata", "valid.json")}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%q", code, stderr.String())
	}
	if strings.Contains(stdout.String(), "healthy") || !strings.Contains(stdout.String(), "process_ready") || !strings.Contains(stdout.String(), "config_valid") || !strings.Contains(stdout.String(), "postgres: unconfigured") || !strings.Contains(stdout.String(), "okx: unconfigured") {
		t.Fatalf("unexpected health report: %q", stdout.String())
	}
}

// TestHealthReportsOkxAsNotConnected keeps the #17 health semantics: a
// configured okx section is reported as not_connected because health never
// starts a collection probe.
func TestHealthReportsOkxAsNotConnected(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"health", "--config", filepath.Join("..", "..", "testdata", "valid-okx.json")}, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("exit=%d stderr=%q", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "okx: not_connected") {
		t.Fatalf("unexpected health report: %q", stdout.String())
	}
	if strings.Contains(stdout.String(), "healthy") || strings.Contains(stdout.String(), "okx: ok") {
		t.Fatalf("unexpected health report: %q", stdout.String())
	}
}

// TestHealthWithRealtimeConfigKeepsK1Semantics proves that the optional K2
// realtime section does not change the health report or its exit code.
func TestHealthWithRealtimeConfigKeepsK1Semantics(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"health", "--config", filepath.Join("..", "..", "testdata", "valid-realtime.json")}, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("exit=%d; stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	report := stdout.String()
	if !strings.Contains(report, "okx: not_connected") {
		t.Fatalf("realtime config must keep okx not_connected: %q", report)
	}
	if strings.Contains(report, "okx: ok") || strings.Contains(report, "healthy") {
		t.Fatalf("health must not report the live feed as connected: %q", report)
	}
}

// TestRunWithOkxNeedsADatabase covers the configuration rule of #17: with the
// okx section present the database section is required.
func TestRunWithOkxNeedsADatabase(t *testing.T) {
	content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
		`"shutdown_timeout_seconds":2,"okx":{"rest_base_url":"https://www.okx.com","request_timeout_seconds":15,` +
		`"requests_per_second":5,"inst_ids":["BTC-USDT"],"bars":["5m"]}}`
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"run", "--config", path}, &stdout, &stderr)
	if code != 2 {
		t.Fatalf("exit=%d, want 2", code)
	}
	if !strings.HasPrefix(stderr.String(), "config error: ") {
		t.Fatalf("stderr=%q", stderr.String())
	}
	if strings.Count(stderr.String(), "\n") != 1 {
		t.Fatalf("the error is not one line: %q", stderr.String())
	}
	if !strings.Contains(stderr.String(), "database") {
		t.Fatalf("the error must name the field: %q", stderr.String())
	}
}

// TestRunWithOkxFailsWithoutAReachableDatabase covers the fatal error path: a
// single line on stderr and no ready line.
func TestRunWithOkxFailsWithoutAReachableDatabase(t *testing.T) {
	content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
		`"shutdown_timeout_seconds":2,"database":{"host":"127.0.0.1","port":1,"dbname":"tk_test_missing","user":"kline","sslmode":"disable"},` +
		`"okx":{"rest_base_url":"https://www.okx.com","request_timeout_seconds":15,` +
		`"requests_per_second":5,"inst_ids":["BTC-USDT"],"bars":["5m"]}}`
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(databaseSecretEnv, "not-a-real-secret")
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"run", "--config", path}, &stdout, &stderr)
	if code != 1 {
		t.Fatalf("exit=%d, want 1; stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	if strings.Contains(stdout.String(), "ready") {
		t.Fatalf("the process must not report ready: %q", stdout.String())
	}
	if strings.Count(stderr.String(), "\n") != 1 {
		t.Fatalf("the error is not one line: %q", stderr.String())
	}
	if strings.Contains(stderr.String(), "not-a-real-secret") {
		t.Fatalf("the database secret was disclosed: %q", stderr.String())
	}
}

func TestRunExitsOnSIGTERM(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(t.TempDir(), "kline")
	build := exec.Command("go", "build", "-o", binary, "./cmd/kline")
	build.Dir = root
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v: %s", err, output)
	}
	cmd := exec.Command(binary, "run", "--config", filepath.Join(root, "testdata", "valid.json"))
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(stdout.String(), "ready") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !strings.Contains(stdout.String(), "ready") {
		_ = cmd.Process.Kill()
		t.Fatalf("run not ready: %q %q", stdout.String(), stderr.String())
	}
	if err := cmd.Process.Signal(os.Interrupt); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("run exit: %v; stderr=%s", err, stderr.String())
		}
	case <-time.After(3 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatal("run did not exit after signal")
	}
}
