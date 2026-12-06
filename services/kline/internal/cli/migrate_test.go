package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func TestHealthReportsNotConnectedWhenDatabaseConfigured(t *testing.T) {
	configPath := filepath.Join(repoRoot(t), "testdata", "valid-database.json")
	var stdout, stderr bytes.Buffer
	if code := Execute([]string{"health", "--config", configPath}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%q", code, stderr.String())
	}
	report := stdout.String()
	if !strings.Contains(report, "postgres: not_connected") {
		t.Fatalf("health must report postgres as not_connected: %q", report)
	}
	for _, forbidden := range []string{"healthy", "postgres: ok", "postgres: unreachable"} {
		if strings.Contains(report, forbidden) {
			t.Fatalf("health reported %q: %q", forbidden, report)
		}
	}
	if stderr.Len() != 0 {
		t.Fatalf("unexpected stderr: %q", stderr.String())
	}
}

func TestHealthDoesNotConnectToDatabase(t *testing.T) {
	// Port 1 on the loopback interface has no listener; health must still
	// exit 0 without attempting a connection.
	content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
		`"shutdown_timeout_seconds":2,"database":{"host":"127.0.0.1","port":1,"dbname":"tk_test_health","user":"kline","sslmode":"disable"}}`
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if code := Execute([]string{"health", "--config", path}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit=%d stderr=%q", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "postgres: not_connected") {
		t.Fatalf("unexpected report: %q", stdout.String())
	}
}

func TestMigrateUsageErrorsExitTwo(t *testing.T) {
	root := repoRoot(t)
	databaseConfig := filepath.Join(root, "testdata", "valid-database.json")
	plainConfig := filepath.Join(root, "testdata", "valid.json")
	cases := []struct {
		name string
		args []string
	}{
		{"no action", []string{"migrate"}},
		{"unknown action", []string{"migrate", "sideways", "--config", databaseConfig}},
		{"missing config", []string{"migrate", "up"}},
		{"unknown flag on up", []string{"migrate", "up", "--config", databaseConfig, "--force"}},
		{"non numeric target", []string{"migrate", "down", "--config", databaseConfig, "--to", "abc"}},
		{"unknown target version", []string{"migrate", "down", "--config", databaseConfig, "--to", "9"}},
		{"negative target", []string{"migrate", "down", "--config", databaseConfig, "--to", "-1"}},
		{"stray argument", []string{"migrate", "status", "--config", databaseConfig, "extra"}},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if code := Execute(testCase.args, &stdout, &stderr); code != 2 {
				t.Fatalf("exit=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
			}
			if stdout.Len() != 0 {
				t.Fatalf("usage errors must not write stdout: %q", stdout.String())
			}
			if strings.Contains(stderr.String(), "unable to connect") {
				t.Fatalf("usage errors must not dial: %q", stderr.String())
			}
		})
	}
	t.Run("config without database section", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		if code := Execute([]string{"migrate", "up", "--config", plainConfig}, &stdout, &stderr); code != 2 {
			t.Fatalf("exit=%d stderr=%q", code, stderr.String())
		}
		if strings.Count(stderr.String(), "\n") != 1 || !strings.Contains(stderr.String(), "database") {
			t.Fatalf("expected one config error line naming database: %q", stderr.String())
		}
	})
	t.Run("invalid config", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		bad := filepath.Join(root, "testdata", "bad", "database-port-zero.json")
		if code := Execute([]string{"migrate", "status", "--config", bad}, &stdout, &stderr); code != 2 {
			t.Fatalf("exit=%d stderr=%q", code, stderr.String())
		}
		if !strings.HasPrefix(stderr.String(), "config error: ") || strings.Count(stderr.String(), "\n") != 1 {
			t.Fatalf("expected a single config error line: %q", stderr.String())
		}
	})
}

func TestMigrateRequiresSecretEnvironmentVariable(t *testing.T) {
	t.Setenv(databaseSecretEnv, "")
	var stdout, stderr bytes.Buffer
	configPath := filepath.Join(repoRoot(t), "testdata", "valid-database.json")
	if code := Execute([]string{"migrate", "status", "--config", configPath}, &stdout, &stderr); code != 1 {
		t.Fatalf("exit=%d stderr=%q", code, stderr.String())
	}
	if !strings.Contains(stderr.String(), databaseSecretEnv) {
		t.Fatalf("stderr must name the environment variable: %q", stderr.String())
	}
	if strings.Contains(stderr.String(), "unable to connect") {
		t.Fatalf("must not dial without a secret: %q", stderr.String())
	}
}

func TestMigrateConnectionFailureExitsOne(t *testing.T) {
	t.Setenv(databaseSecretEnv, "unit-test-secret-value")
	content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
		`"shutdown_timeout_seconds":2,"database":{"host":"127.0.0.1","port":1,"dbname":"tk_test_unreachable","user":"kline","sslmode":"disable"}}`
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if code := Execute([]string{"migrate", "up", "--config", path}, &stdout, &stderr); code != 1 {
		t.Fatalf("exit=%d stderr=%q", code, stderr.String())
	}
	if !strings.Contains(stderr.String(), "unable to connect") {
		t.Fatalf("expected a connection error: %q", stderr.String())
	}
	if strings.Contains(stderr.String(), "unit-test-secret-value") {
		t.Fatalf("secret disclosed: %q", stderr.String())
	}
}
