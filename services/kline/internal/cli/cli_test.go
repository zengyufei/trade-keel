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
