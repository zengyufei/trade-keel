package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBadConfigMatrix(t *testing.T) {
	cases := []struct{ name, field string }{
		{"missing-field.json", "service.environment"},
		{"type-error.json", "version"},
		{"unknown-key.json", "service.credential"},
		{"invalid-enum.json", "service.environment"},
		{"timeout-zero.json", "shutdown_timeout_seconds"},
		{"timeout-301.json", "shutdown_timeout_seconds"},
		{"empty.json", "$"},
		{"syntax-error.json", "service"},
		{"top-level-array.json", "$"},
		{"database-missing-field.json", "database.host"},
		{"database-port-zero.json", "database.port"},
		{"database-port-65536.json", "database.port"},
		{"database-sslmode-invalid.json", "database.sslmode"},
		{"database-unknown-key.json", "database.timeout_seconds"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Load(filepath.Join("..", "..", "testdata", "bad", tc.name))
			if err == nil {
				t.Fatal("expected configuration error")
			}
			configErr, ok := err.(*Error)
			if !ok {
				t.Fatalf("expected config error, got %T", err)
			}
			if configErr.Field != tc.field {
				t.Fatalf("field=%q, want %q", configErr.Field, tc.field)
			}
			if configErr.Line < 1 || configErr.Column < 1 {
				t.Fatalf("invalid position: %+v", configErr)
			}
		})
	}
}

func TestUnreadableConfigurationsAreConfigErrors(t *testing.T) {
	dir := t.TempDir()
	for name, path := range map[string]string{"missing": filepath.Join(dir, "missing.json"), "directory": dir} {
		t.Run(name, func(t *testing.T) {
			if _, err := Load(path); err == nil {
				t.Fatal("expected error")
			} else if _, ok := err.(*Error); !ok {
				t.Fatalf("unexpected error type: %T", err)
			}
		})
	}
}

func TestValidConfigAndNoSecretDisclosure(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "testdata", "valid.json"))
	if err != nil {
		t.Fatal(err)
	}
	secret := "AKIA_FAKE_1234567890"
	data = []byte(strings.Replace(string(data), `"info"`, `"`+secret+`"`, 1))
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	_, err = Load(path)
	if err == nil {
		t.Fatal("expected configuration error")
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("secret disclosed: %v", err)
	}
}

func TestDatabaseSectionIsOptionalButComplete(t *testing.T) {
	cfg, err := Load(filepath.Join("..", "..", "testdata", "valid-database.json"))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Database == nil {
		t.Fatal("database section was dropped")
	}
	want := Database{Host: "127.0.0.1", Port: 5432, DBName: "tk_test_example", User: "kline", SSLMode: "disable"}
	if *cfg.Database != want {
		t.Fatalf("database=%+v, want %+v", *cfg.Database, want)
	}
	base, err := Load(filepath.Join("..", "..", "testdata", "valid.json"))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if base.Database != nil {
		t.Fatalf("database must stay absent, got %+v", *base.Database)
	}
}

func TestDatabaseSecretFieldIsRejectedAndNotDisclosed(t *testing.T) {
	secret := "synthetic-credential-value"
	content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
		`"shutdown_timeout_seconds":2,"database":{"host":"127.0.0.1","port":5432,"dbname":"tk_test_example",` +
		`"user":"kline","sslmode":"disable","secret":"` + secret + `"}}`
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := Load(path)
	if err == nil {
		t.Fatal("expected configuration error for a database secret field")
	}
	configErr, ok := err.(*Error)
	if !ok {
		t.Fatalf("expected config error, got %T", err)
	}
	if configErr.Field != "database.secret" {
		t.Fatalf("field=%q", configErr.Field)
	}
	if strings.Contains(err.Error(), secret) {
		t.Fatalf("secret disclosed: %v", err)
	}
}

func TestDatabaseMustBeAnObject(t *testing.T) {
	for name, section := range map[string]string{"null": "null", "string": `"postgres://kline"`} {
		t.Run(name, func(t *testing.T) {
			content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
				`"shutdown_timeout_seconds":2,"database":` + section + `}`
			path := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(path, []byte(content), 0600); err != nil {
				t.Fatal(err)
			}
			_, err := Load(path)
			configErr, ok := err.(*Error)
			if !ok {
				t.Fatalf("expected config error, got %T (%v)", err, err)
			}
			if configErr.Field != "database" {
				t.Fatalf("field=%q, want database", configErr.Field)
			}
		})
	}
}
