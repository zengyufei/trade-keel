package cli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// serveConfig writes a configuration with a database section and returns its
// path.
func serveConfig(t *testing.T, withDatabase bool) string {
	t.Helper()
	content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},"shutdown_timeout_seconds":2`
	if withDatabase {
		content += `,"database":{"host":"127.0.0.1","port":5432,"dbname":"tk_test_serve","user":"kline","sslmode":"disable"}`
	}
	content += `}`
	path := filepath.Join(t.TempDir(), "serve.json")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestServeNeedsTheDatabaseSection(t *testing.T) {
	t.Setenv(databaseSecretEnv, "secret")
	t.Setenv(httpPortEnv, "0")
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"serve", "--config", serveConfig(t, false)}, &stdout, &stderr)
	if code != 2 {
		t.Fatalf("the exit code is %d, want 2", code)
	}
	if !strings.Contains(stderr.String(), "database") {
		t.Fatalf("the error does not name the field: %q", stderr.String())
	}
	if stdout.Len() != 0 {
		t.Fatalf("the command wrote %q", stdout.String())
	}
}

func TestServeNeedsTheDatabaseSecret(t *testing.T) {
	previous, present := os.LookupEnv(databaseSecretEnv)
	if err := os.Unsetenv(databaseSecretEnv); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if present {
			_ = os.Setenv(databaseSecretEnv, previous)
		}
	})
	t.Setenv(httpPortEnv, "0")
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"serve", "--config", serveConfig(t, true)}, &stdout, &stderr)
	if code != 1 {
		t.Fatalf("the exit code is %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), databaseSecretEnv) {
		t.Fatalf("the error does not name the environment variable: %q", stderr.String())
	}
}

func TestServeNeverPrintsTheDatabaseSecret(t *testing.T) {
	secret := "tk29-secret-value"
	t.Setenv(databaseSecretEnv, secret)
	t.Setenv(httpPortEnv, "0")
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"serve", "--config", serveConfig(t, true)}, &stdout, &stderr)
	if code == 0 {
		t.Fatal("the command started without a reachable database")
	}
	if strings.Contains(stdout.String()+stderr.String(), secret) {
		t.Fatalf("the output discloses the secret: %q", stdout.String()+stderr.String())
	}
}

func TestServeNeedsTheListenPortFromTheEnvironment(t *testing.T) {
	t.Setenv(databaseSecretEnv, "secret")
	t.Setenv(httpPortEnv, "")
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"serve", "--config", serveConfig(t, true)}, &stdout, &stderr)
	if code != 1 {
		t.Fatalf("the exit code is %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), httpPortEnv) {
		t.Fatalf("the error does not name the environment variable: %q", stderr.String())
	}
}

func TestServeRefusesAListenPortThatIsNotANumber(t *testing.T) {
	t.Setenv(databaseSecretEnv, "secret")
	t.Setenv(httpPortEnv, "eighty")
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"serve", "--config", serveConfig(t, true)}, &stdout, &stderr)
	if code != 1 {
		t.Fatalf("the exit code is %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), httpPortEnv) {
		t.Fatalf("the error does not name the environment variable: %q", stderr.String())
	}
}

func TestUsageMentionsTheServeCommand(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := Execute([]string{"serve"}, &stdout, &stderr)
	if code != 1 {
		t.Fatalf("the exit code is %d, want 1", code)
	}
	if !strings.Contains(stderr.String(), "serve") {
		t.Fatalf("the usage does not mention the command: %q", stderr.String())
	}
}
