package cli

import (
	"testing"

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
)

func realtimeConfig(heartbeatSeconds int) config.Config {
	cfg := config.Config{}
	cfg.OKX = &config.OKX{
		RestBaseURL:           "https://www.okx.com",
		RequestTimeoutSeconds: 5,
		InstIDs:               []string{"BTC-USDT"},
		Bars:                  []string{"5m"},
		Realtime: &config.Realtime{
			Enabled:          true,
			WebSocketURL:     "wss://ws.okx.com:8443/ws/v5/public",
			HeartbeatSeconds: heartbeatSeconds,
			ReconnectBaseMS:  1000,
			ReconnectMaxMS:   30000,
			FramesPerSecond:  10,
		},
	}
	return cfg
}

func TestBuildWSClientIgnoresHeartbeatCadence(t *testing.T) {
	for _, heartbeatSeconds := range []int{1, 30} {
		client, err := buildWSClient(realtimeConfig(heartbeatSeconds))
		if err != nil {
			t.Fatalf("heartbeat=%d err=%v", heartbeatSeconds, err)
		}
		if client == nil {
			t.Fatalf("heartbeat=%d client is nil", heartbeatSeconds)
		}
		if client.ProxyConfigured() {
			t.Fatalf("heartbeat=%d proxy must stay unconfigured", heartbeatSeconds)
		}
	}
}

func TestBuildWSClientStaysNilWithoutRealtime(t *testing.T) {
	cfg := realtimeConfig(5)
	cfg.OKX.Realtime.Enabled = false
	client, err := buildWSClient(cfg)
	if err != nil || client != nil {
		t.Fatalf("client=%v err=%v, want nil and no error", client, err)
	}
}

func TestBuildWSClientFailsClosedOnMissingProxySecret(t *testing.T) {
	t.Setenv(config.ProxyPasswordEnv, "")
	cfg := realtimeConfig(5)
	cfg.Proxy = &config.Proxy{OKX: &config.ProxyLink{Type: "http", Host: "127.0.0.1", Port: 8080, Username: "bot"}}
	client, err := buildWSClient(cfg)
	if err == nil || client != nil {
		t.Fatalf("client=%v err=%v, want an error and no client", client, err)
	}
}
