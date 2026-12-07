package config

import (
	"path/filepath"
	"testing"
)

func TestRealtimeSectionIsOptionalAndOffByDefault(t *testing.T) {
	cfg, err := LoadWithEnvironment(filepath.Join("..", "..", "testdata", "valid.json"), emptyEnvironment)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.RealtimeEnabled() {
		t.Fatal("a config without realtime must keep the REST polling mode")
	}
	if cfg.OKX != nil && cfg.OKX.Realtime != nil {
		t.Fatal("the absent realtime section must stay nil")
	}
}

func TestValidRealtimeConfigAndDefaults(t *testing.T) {
	cfg, err := LoadWithEnvironment(filepath.Join("..", "..", "testdata", "valid-realtime.json"), emptyEnvironment)
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.RealtimeEnabled() {
		t.Fatal("enabled realtime must turn the live feed on")
	}
	realtime := cfg.OKX.Realtime
	if realtime.HeartbeatSeconds != 5 {
		t.Fatalf("heartbeat=%d, want the 5s default", realtime.HeartbeatSeconds)
	}
	if realtime.ReconnectBaseMS != 1000 || realtime.ReconnectMaxMS != 30000 {
		t.Fatalf("backoff=%d/%d, want 1000/30000", realtime.ReconnectBaseMS, realtime.ReconnectMaxMS)
	}
	if realtime.FramesPerSecond != 5 {
		t.Fatalf("frames_per_second=%d, want 5", realtime.FramesPerSecond)
	}
}

func TestHeartbeatThirtySecondsIsAccepted(t *testing.T) {
	cfg, err := LoadWithEnvironment(filepath.Join("..", "..", "testdata", "valid-realtime-heartbeat-30.json"), emptyEnvironment)
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.RealtimeEnabled() {
		t.Fatal("the 30s heartbeat config must enable the live feed")
	}
	if got := cfg.OKX.Realtime.HeartbeatSeconds; got != 30 {
		t.Fatalf("heartbeat=%d, want the 30s maximum", got)
	}
}

func TestDisabledRealtimeSectionNeedsNoWebSocketURL(t *testing.T) {
	cfg, err := LoadWithEnvironment(filepath.Join("..", "..", "testdata", "valid-realtime-disabled.json"), emptyEnvironment)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.RealtimeEnabled() {
		t.Fatal("an explicit disabled section must keep the REST polling mode")
	}
	if cfg.OKX == nil || cfg.OKX.Realtime == nil {
		t.Fatal("the explicit disabled section must stay visible")
	}
	if cfg.OKX.Realtime.HeartbeatSeconds != 5 || cfg.OKX.Realtime.ReconnectBaseMS != 1000 {
		t.Fatalf("the disabled section must still receive the documented defaults: %+v", cfg.OKX.Realtime)
	}
}

func TestBadRealtimeConfigMatrix(t *testing.T) {
	cases := []struct{ name, field string }{
		{"realtime-ws-url-http.json", "okx.realtime.ws_url"},
		{"realtime-ws-url-remote-ws.json", "okx.realtime.ws_url"},
		{"realtime-ws-url-loopback-invalid-host.json", "okx.realtime.ws_url"},
		{"realtime-heartbeat-zero.json", "okx.realtime.heartbeat_seconds"},
		{"realtime-heartbeat-31.json", "okx.realtime.heartbeat_seconds"},
		{"realtime-backoff-zero.json", "okx.realtime.reconnect_backoff_ms"},
		{"realtime-max-backoff-less.json", "okx.realtime.reconnect_max_backoff_ms"},
		{"realtime-fps-eleven.json", "okx.realtime.frames_per_second"},
		{"realtime-unknown-key.json", "okx.realtime.password"},
		{"realtime-missing-ws-url.json", "okx.realtime.ws_url"},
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
		})
	}
}

func TestLoopbackWebSocketURLIsAllowedForTests(t *testing.T) {
	for _, value := range []string{"ws://127.0.0.1:1234", "ws://[::1]:1234"} {
		if !validWebSocketURL(value) {
			t.Fatalf("loopback test endpoint %q must be allowed", value)
		}
	}
}
