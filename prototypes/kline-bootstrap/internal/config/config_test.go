package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func loadString(t *testing.T, body string) (*Config, *Error) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return loadPath(t, path)
}

func loadPath(t *testing.T, path string) (*Config, *Error) {
	t.Helper()
	cfg, err := Load(path)
	if err == nil {
		return cfg, nil
	}
	ce, ok := err.(*Error)
	if !ok {
		t.Fatalf("unexpected error type %T: %v", err, err)
	}
	return nil, ce
}

const validJSON = `{
  "version": 1,
  "service": {"name": "svc", "environment": "prod"},
  "logging": {"level": "warn", "format": "json"},
  "shutdown_timeout_seconds": 30
}`

func TestLoadValid(t *testing.T) {
	cfg, cerr := loadString(t, validJSON)
	if cerr != nil {
		t.Fatalf("unexpected error: %v", cerr)
	}
	if cfg.Version != 1 || cfg.Service.Name != "svc" || cfg.Service.Environment != "prod" {
		t.Fatalf("unexpected config: %+v", cfg)
	}
	if cfg.Logging.Level != "warn" || cfg.Logging.Format != "json" || cfg.ShutdownTimeoutSeconds != 30 {
		t.Fatalf("unexpected config: %+v", cfg)
	}
}

func TestErrorOmitsEmptyFieldPath(t *testing.T) {
	withPath := (&Error{File: "f.json", Line: 2, Col: 3, Path: "service.name", Reason: "is required"}).Error()
	if want := "config error: f.json:2:3: service.name: is required"; withPath != want {
		t.Fatalf("path error = %q, want %q", withPath, want)
	}
	noPath := (&Error{File: "f.json", Line: 1, Col: 1, Reason: "empty config file"}).Error()
	if want := "config error: f.json:1:1: empty config file"; noPath != want {
		t.Fatalf("empty-path error = %q, want %q", noPath, want)
	}
	if strings.Contains(noPath, ": : ") {
		t.Fatalf("empty-path error must not contain a blank field segment: %q", noPath)
	}
}

func TestExampleConfigLoads(t *testing.T) {
	cfg, err := Load(filepath.Join("..", "..", "config.example.json"))
	if err != nil {
		t.Fatalf("example config must validate: %v", err)
	}
	if cfg.Service.Name == "" {
		t.Fatal("example service name must not be empty")
	}
}

func TestBadConfigMatrix(t *testing.T) {
	cases := []struct {
		file   string
		path   string
		reason string
		line   int
	}{
		{"01-missing-environment.json", "service.environment", "is required", 3},
		{"02-wrong-types.json", "version", "must be an integer", 2},
		{"03-unknown-keys.json", "database", "unknown field", 13},
		{"04-invalid-enums.json", "service.environment", "must be one of", 5},
		{"05a-timeout-zero.json", "shutdown_timeout_seconds", "must be between 1 and 300", 11},
		{"05b-timeout-301.json", "shutdown_timeout_seconds", "must be between 1 and 300", 11},
		{"06-empty.json", "", "empty config file", 1},
		{"07-syntax-missing-comma.json", "", "invalid JSON", 3},
		{"08-top-level-array.json", "", "must be a JSON object", 1},
	}
	for _, tc := range cases {
		t.Run(tc.file, func(t *testing.T) {
			_, cerr := loadPath(t, filepath.Join("..", "..", "testdata", "bad", tc.file))
			if cerr == nil {
				t.Fatal("expected a configuration error")
			}
			if cerr.Path != tc.path {
				t.Fatalf("path = %q, want %q (%v)", cerr.Path, tc.path, cerr)
			}
			if !strings.Contains(cerr.Reason, tc.reason) {
				t.Fatalf("reason = %q, want to contain %q", cerr.Reason, tc.reason)
			}
			if cerr.Line != tc.line {
				t.Fatalf("line = %d, want %d (%v)", cerr.Line, tc.line, cerr)
			}
			if cerr.Col < 1 {
				t.Fatalf("column must be positive, got %d", cerr.Col)
			}
			want := ":"
			if !strings.Contains(cerr.Error(), want) || strings.Contains(cerr.Error(), "\n") {
				t.Fatalf("error must be a single line with a position: %q", cerr.Error())
			}
		})
	}
}

func TestNestedUnknownKeyOnly(t *testing.T) {
	body := `{
  "version": 1,
  "service": {"name": "svc", "environment": "dev"},
  "logging": {"level": "info", "format": "text", "colour": true},
  "shutdown_timeout_seconds": 10
}`
	_, cerr := loadString(t, body)
	if cerr == nil {
		t.Fatal("expected unknown nested key to be rejected")
	}
	if cerr.Path != "logging.colour" {
		t.Fatalf("path = %q, want logging.colour", cerr.Path)
	}
	if cerr.Line != 4 {
		t.Fatalf("line = %d, want 4", cerr.Line)
	}
}

func TestStringTimeoutRejected(t *testing.T) {
	body := `{
  "version": 1,
  "service": {"name": "svc", "environment": "dev"},
  "logging": {"level": "info", "format": "text"},
  "shutdown_timeout_seconds": "10"
}`
	_, cerr := loadString(t, body)
	if cerr == nil || cerr.Path != "shutdown_timeout_seconds" {
		t.Fatalf("expected shutdown_timeout_seconds type error, got %v", cerr)
	}
	if !strings.Contains(cerr.Reason, "integer") {
		t.Fatalf("reason = %q", cerr.Reason)
	}
}

func TestMissingFileAndDirectory(t *testing.T) {
	dir := t.TempDir()
	if _, err := Load(filepath.Join(dir, "nope.json")); err == nil ||
		!strings.Contains(err.Error(), "file not found") {
		t.Fatalf("missing file error = %v", err)
	}
	if _, err := Load(dir); err == nil || !strings.Contains(err.Error(), "is a directory") {
		t.Fatalf("directory error = %v", err)
	}
}

func TestTrailingDataRejected(t *testing.T) {
	_, cerr := loadString(t, validJSON+"\n{}\n")
	if cerr == nil || !strings.Contains(cerr.Reason, "unexpected data") {
		t.Fatalf("expected trailing data error, got %v", cerr)
	}
}

func TestNameBounds(t *testing.T) {
	long := strings.Repeat("a", 65)
	body := `{
  "version": 1,
  "service": {"name": "` + long + `", "environment": "dev"},
  "logging": {"level": "info", "format": "text"},
  "shutdown_timeout_seconds": 10
}`
	if _, cerr := loadString(t, body); cerr == nil || cerr.Path != "service.name" {
		t.Fatalf("expected service.name length error, got %v", cerr)
	}
	empty := `{
  "version": 1,
  "service": {"name": "", "environment": "dev"},
  "logging": {"level": "info", "format": "text"},
  "shutdown_timeout_seconds": 10
}`
	if _, cerr := loadString(t, empty); cerr == nil || cerr.Path != "service.name" {
		t.Fatalf("expected empty service.name error, got %v", cerr)
	}
}

func TestDuplicateKeyRejected(t *testing.T) {
	body := `{
  "version": 1,
  "version": 1,
  "service": {"name": "svc", "environment": "dev"},
  "logging": {"level": "info", "format": "text"},
  "shutdown_timeout_seconds": 10
}`
	if _, cerr := loadString(t, body); cerr == nil || !strings.Contains(cerr.Reason, "duplicate") {
		t.Fatalf("expected duplicate field error, got %v", cerr)
	}
}
