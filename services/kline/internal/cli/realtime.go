package cli

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
	"github.com/zengyufei/trade-keel/services/kline/internal/realtime"
)

// executeRealtimeRun drives the live feed. It uses the same database,
// schema verification, graceful shutdown and exit codes as the REST run
// path, so enabling the feed changes only the source of the candles.
func executeRealtimeRun(cfg config.Config, rest *okx.Client, stdout, stderr io.Writer) int {
	secret, present := os.LookupEnv(databaseSecretEnv)
	if !present || secret == "" {
		fmt.Fprintf(stderr, "database secret environment variable %s is not set\n", databaseSecretEnv)
		return 1
	}
	dialCtx, cancelDial := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancelDial()
	conn, err := pgwire.Dial(dialCtx, pgwire.Config{
		Host:           cfg.Database.Host,
		Port:           cfg.Database.Port,
		User:           cfg.Database.User,
		Database:       cfg.Database.DBName,
		Secret:         secret,
		SSLMode:        cfg.Database.SSLMode,
		ConnectTimeout: 10 * time.Second,
	})
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	defer conn.Close()
	if err := prepareCollectionSchema(dialCtx, conn); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	websocket, err := buildWSClient(cfg)
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	live := realtime.New(realtime.Options{
		REST:       rest,
		WebSocket:  websocket,
		Conn:       conn,
		InstIDs:    cfg.OKX.InstIDs,
		Bars:       cfg.OKX.Bars,
		Warn:       stderr,
		Info:       stdout,
		Backoff:    time.Duration(cfg.OKX.Realtime.ReconnectBaseMS) * time.Millisecond,
		MaxBackoff: time.Duration(cfg.OKX.Realtime.ReconnectMaxMS) * time.Millisecond,
		Heartbeat:  time.Duration(cfg.OKX.Realtime.HeartbeatSeconds) * time.Second,
	})
	fmt.Fprintln(stdout, "ready")
	runCtx, stopRun := context.WithCancel(context.Background())
	defer stopRun()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	done := make(chan error, 1)
	go func() { done <- live.Run(runCtx) }()
	select {
	case err := <-done:
		if err != nil {
			fmt.Fprintln(stderr, err.Error())
			return 1
		}
		return 0
	case <-signals:
	}
	stopRun()
	timeout := time.Duration(cfg.ShutdownTimeoutSeconds) * time.Second
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-done:
		if err != nil {
			fmt.Fprintln(stderr, err.Error())
			return 1
		}
	case <-timer.C:
		fmt.Fprintf(stderr, "shutdown did not finish within %s\n", timeout)
		return 1
	}
	return 0
}

// buildWSClient builds the live feed client from configuration. The proxy
// secret is read from the environment and stays in memory only.
func buildWSClient(cfg config.Config) (*okx.WSClient, error) {
	if !cfg.RealtimeEnabled() {
		return nil, nil
	}
	settings := cfg.OKX.Realtime
	proxy, err := buildProxy(cfg)
	if err != nil {
		return nil, err
	}
	return okx.NewWSClient(okx.WSConfig{
		URL:               settings.WebSocketURL,
		RequestTimeout:    time.Duration(cfg.OKX.RequestTimeoutSeconds) * time.Second,
		HeartbeatInterval: time.Duration(settings.HeartbeatSeconds) * time.Second,
		RequestsPerSecond: settings.FramesPerSecond,
		Proxy:             proxy,
	})
}

// buildProxy returns the configured explicit proxy. Failure to read the
// secret is an error: the caller must never fall back to a direct path.
func buildProxy(cfg config.Config) (*okx.ProxyConfig, error) {
	if cfg.Proxy == nil || cfg.Proxy.OKX == nil {
		return nil, nil
	}
	link := cfg.Proxy.OKX
	proxy := &okx.ProxyConfig{Type: link.Type, Host: link.Host, Port: link.Port, Username: link.Username}
	if link.Username != "" {
		secret, present := os.LookupEnv(config.ProxyPasswordEnv)
		if !present || secret == "" {
			return nil, fmt.Errorf("proxy secret environment variable %s is not set", config.ProxyPasswordEnv)
		}
		proxy.Password = secret
	}
	return proxy, nil
}
