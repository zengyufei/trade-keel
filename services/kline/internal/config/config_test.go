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
		{"unknown-key.json", "credential"},
		{"invalid-enum.json", "service.environment"},
		{"timeout-zero.json", "shutdown_timeout_seconds"},
		{"timeout-301.json", "shutdown_timeout_seconds"},
		{"empty.json", "$"},
		{"syntax-error.json", "service"},
		{"top-level-array.json", "$"},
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
