package config

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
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
			_, err := LoadWithEnvironment(filepath.Join("..", "..", "testdata", "bad", tc.name), emptyEnvironment)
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

// TestBadConfigMatrixOKXAndProxy covers contract classes 15 to 22.
func TestBadConfigMatrixOKXAndProxy(t *testing.T) {
	cases := []struct{ name, field string }{
		// 15 okx present but missing a field
		{"okx-missing-field.json", "okx.rest_base_url"},
		// 16 rest_base_url not https or with a trailing slash
		{"okx-rest-base-url-http.json", "okx.rest_base_url"},
		{"okx-rest-base-url-trailing-slash.json", "okx.rest_base_url"},
		{"okx-rest-base-url-empty.json", "okx.rest_base_url"},
		// 17 timeout / rate out of range
		{"okx-timeout-zero.json", "okx.request_timeout_seconds"},
		{"okx-timeout-121.json", "okx.request_timeout_seconds"},
		{"okx-rps-zero.json", "okx.requests_per_second"},
		{"okx-rps-eleven.json", "okx.requests_per_second"},
		// 18 proxy.okx missing field or port out of range
		{"proxy-missing-type.json", "proxy.okx.type"},
		{"proxy-missing-host.json", "proxy.okx.host"},
		{"proxy-missing-port.json", "proxy.okx.port"},
		{"proxy-port-zero.json", "proxy.okx.port"},
		{"proxy-port-65536.json", "proxy.okx.port"},
		// 19 proxy.okx.type invalid enum
		{"proxy-type-invalid.json", "proxy.okx.type"},
		// 20 unknown key inside okx / proxy
		{"okx-unknown-key.json", "okx.timeout_seconds"},
		{"proxy-unknown-key.json", "proxy.okx.password"},
		// 21 inst_ids empty, outside the whitelist or duplicated
		{"okx-inst-ids-empty.json", "okx.inst_ids"},
		{"okx-inst-ids-unknown.json", "okx.inst_ids"},
		{"okx-inst-ids-duplicate.json", "okx.inst_ids"},
		// 22 bars empty, outside the enum or duplicated
		{"okx-bars-empty.json", "okx.bars"},
		{"okx-bars-unknown.json", "okx.bars"},
		{"okx-bars-duplicate.json", "okx.bars"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := LoadWithEnvironment(filepath.Join("..", "..", "testdata", "bad", tc.name), emptyEnvironment)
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
			if configErr.Reason == "" {
				t.Fatalf("empty reason: %+v", configErr)
			}
			if strings.Contains(err.Error(), "must-never-be-read") {
				t.Fatalf("configuration value disclosed: %v", err)
			}
		})
	}
}

func emptyEnvironment(string) (string, bool) { return "", false }

func environmentFrom(values map[string]string) func(string) (string, bool) {
	return func(name string) (string, bool) {
		value, ok := values[name]
		return value, ok
	}
}

func TestOKXSectionIsOptionalButComplete(t *testing.T) {
	cfg, err := LoadWithEnvironment(filepath.Join("..", "..", "testdata", "valid-okx.json"), emptyEnvironment)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.OKX == nil {
		t.Fatal("okx section was dropped")
	}
	want := OKX{
		RestBaseURL:           "https://www.okx.com",
		RequestTimeoutSeconds: 15,
		RequestsPerSecond:     5,
		InstIDs:               []string{"BTC-USDT", "ETH-USDT", "BTC-USDT-SWAP", "ETH-USDT-SWAP"},
		Bars:                  []string{"5m", "1h", "4h", "1d"},
	}
	if !reflect.DeepEqual(*cfg.OKX, want) {
		t.Fatalf("okx=%+v, want %+v", *cfg.OKX, want)
	}
	if cfg.Proxy != nil {
		t.Fatalf("proxy must stay absent, got %+v", cfg.Proxy)
	}
	base, err := Load(filepath.Join("..", "..", "testdata", "valid.json"))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if base.OKX != nil || base.Proxy != nil {
		t.Fatalf("okx/proxy must stay absent, got %+v %+v", base.OKX, base.Proxy)
	}
}

func TestProxySectionWithoutUsernameNeedsNoSecret(t *testing.T) {
	path := filepath.Join("..", "..", "testdata", "valid-okx-proxy.json")
	cfg, err := LoadWithEnvironment(path, emptyEnvironment)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.Proxy == nil || cfg.Proxy.OKX == nil {
		t.Fatal("proxy.okx was dropped")
	}
	want := ProxyLink{Type: "http", Host: "127.0.0.1", Port: 10808}
	if *cfg.Proxy.OKX != want {
		t.Fatalf("proxy.okx=%+v, want %+v", *cfg.Proxy.OKX, want)
	}
}

// TestProxySecretPairing covers the two environment rules of #124: a username
// requires the secret, and the secret without a username is a config error.
func TestProxySecretPairing(t *testing.T) {
	secret := "{{SECRET_ahq0kq2u}}"
	username := "tk-proxy-user"
	build := func(withUsername bool) string {
		link := `{"type":"http","host":"127.0.0.1","port":10808`
		if withUsername {
			link += `,"username":"` + username + `"`
		}
		link += `}`
		content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
			`"shutdown_timeout_seconds":2,"proxy":{"okx":` + link + `}}`
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}

	t.Run("username_without_secret", func(t *testing.T) {
		_, err := LoadWithEnvironment(build(true), emptyEnvironment)
		configErr, ok := err.(*Error)
		if !ok || configErr.Field != "proxy.okx.username" {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("username_with_empty_secret", func(t *testing.T) {
		_, err := LoadWithEnvironment(build(true), environmentFrom(map[string]string{ProxyPasswordEnv: ""}))
		configErr, ok := err.(*Error)
		if !ok || configErr.Field != "proxy.okx.username" {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("username_with_secret", func(t *testing.T) {
		cfg, err := LoadWithEnvironment(build(true), environmentFrom(map[string]string{ProxyPasswordEnv: secret}))
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if cfg.Proxy.OKX.Username != username {
			t.Fatalf("username=%q", cfg.Proxy.OKX.Username)
		}
		if strings.Contains(fmt.Sprintf("%+v", cfg), secret) {
			t.Fatal("the proxy secret must never reach the configuration value")
		}
	})
	t.Run("secret_without_username", func(t *testing.T) {
		_, err := LoadWithEnvironment(build(false), environmentFrom(map[string]string{ProxyPasswordEnv: secret}))
		configErr, ok := err.(*Error)
		if !ok || configErr.Field != "proxy.okx.username" {
			t.Fatalf("err=%v", err)
		}
		if strings.Contains(err.Error(), secret) {
			t.Fatalf("secret disclosed: %v", err)
		}
	})
	t.Run("empty_username_is_rejected", func(t *testing.T) {
		content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
			`"shutdown_timeout_seconds":2,"proxy":{"okx":{"type":"http","host":"127.0.0.1","port":10808,"username":""}}}`
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		_, err := LoadWithEnvironment(path, environmentFrom(map[string]string{ProxyPasswordEnv: secret}))
		configErr, ok := err.(*Error)
		if !ok || configErr.Field != "proxy.okx.username" {
			t.Fatalf("err=%v", err)
		}
	})
}

func TestProxyMustBeAnObject(t *testing.T) {
	for name, section := range map[string]string{"null": "null", "string": `"http://127.0.0.1:10808"`} {
		t.Run(name, func(t *testing.T) {
			content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
				`"shutdown_timeout_seconds":2,"proxy":` + section + `}`
			path := filepath.Join(t.TempDir(), "config.json")
			if err := os.WriteFile(path, []byte(content), 0600); err != nil {
				t.Fatal(err)
			}
			_, err := LoadWithEnvironment(path, emptyEnvironment)
			configErr, ok := err.(*Error)
			if !ok {
				t.Fatalf("expected config error, got %T (%v)", err, err)
			}
			if configErr.Field != "proxy" {
				t.Fatalf("field=%q, want proxy", configErr.Field)
			}
		})
	}
	t.Run("null_link", func(t *testing.T) {
		content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
			`"shutdown_timeout_seconds":2,"proxy":{"okx":null}}`
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		_, err := LoadWithEnvironment(path, emptyEnvironment)
		configErr, ok := err.(*Error)
		if !ok || configErr.Field != "proxy.okx" {
			t.Fatalf("err=%v", err)
		}
	})
	t.Run("empty_section", func(t *testing.T) {
		content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
			`"shutdown_timeout_seconds":2,"proxy":{}}`
		path := filepath.Join(t.TempDir(), "config.json")
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		_, err := LoadWithEnvironment(path, emptyEnvironment)
		configErr, ok := err.(*Error)
		if !ok || configErr.Field != "proxy.okx" {
			t.Fatalf("err=%v", err)
		}
	})
}

func TestOKXMustBeAnObject(t *testing.T) {
	content := `{"version":1,"service":{"name":"kline","environment":"dev"},"logging":{"level":"info","format":"text"},` +
		`"shutdown_timeout_seconds":2,"okx":null}`
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := LoadWithEnvironment(path, emptyEnvironment)
	configErr, ok := err.(*Error)
	if !ok || configErr.Field != "okx" {
		t.Fatalf("err=%v", err)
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
