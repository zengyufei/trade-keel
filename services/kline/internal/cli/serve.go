package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/collect"
	"github.com/zengyufei/trade-keel/services/kline/internal/config"
	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/history"
	"github.com/zengyufei/trade-keel/services/kline/internal/httpapi"
	"github.com/zengyufei/trade-keel/services/kline/internal/instrument"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
	"github.com/zengyufei/trade-keel/services/kline/internal/stream"
)

const (
	// httpPortEnv is the only source of the listen port of the REST
	// query server. There is no default port: every deployment states
	// its own, so a test run never competes with a running service.
	httpPortEnv = "TRADE_KEEL_HTTP_PORT"
	// httpHostEnv overrides the listen host. The default is the loopback
	// address, so the query server is never exposed by accident.
	httpHostEnv = "TRADE_KEEL_HTTP_HOST"
	// defaultHTTPHost is the listen host used when the environment states
	// none.
	defaultHTTPHost = "127.0.0.1"
	// readHeaderTimeout bounds the time a client may take to send the
	// request head.
	readHeaderTimeout = 10 * time.Second
)

// executeServe runs the REST history query server. The server reads the
// stored normalized candles and answers the versioned query of the market
// data contract. It opens no outbound connection to the exchange, so it
// holds no exchange credential and depends on no strategy or account
// service.
func executeServe(cfg config.Config, configPath string, stdout, stderr io.Writer) int {
	if cfg.Database == nil {
		missing := &config.Error{
			Path:   configPath,
			Line:   1,
			Column: 1,
			Field:  "database",
			Reason: "section is required for serve",
		}
		fmt.Fprintf(stderr, "config error: %s\n", missing.Error())
		return 2
	}
	secret, present := os.LookupEnv(databaseSecretEnv)
	if !present || secret == "" {
		fmt.Fprintf(stderr, "database secret environment variable %s is not set\n", databaseSecretEnv)
		return 1
	}
	host := defaultHTTPHost
	if value, ok := os.LookupEnv(httpHostEnv); ok && value != "" {
		host = value
	}
	port, err := listenPort()
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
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
	read := history.NewPostgresStore(conn)
	defer read.Close()
	// The query server is read only: it verifies that the schema is at
	// head and never migrates. An operator runs `kline migrate up` first.
	if err := collect.VerifySchemaAtHead(dialCtx, conn); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	defer listener.Close()

	streamOptions, err := stream.OptionsFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	streamOptions.Logger = log.New(stderr, "stream ", log.LstdFlags)
	now := func() time.Time { return time.Now() }
	service := history.NewService(read, now)
	server := httpapi.NewServer(service, now, log.New(stderr, "http ", log.LstdFlags))
	subscription := stream.NewServer(streamOptions)
	mux := http.NewServeMux()
	mux.Handle(httpapi.KlinesPath, server.KlinesHandler())
	mux.Handle(stream.Path, subscription)
	mux.Handle("/", server.UnknownPathHandler())
	httpServer := &http.Server{Handler: mux, ReadHeaderTimeout: readHeaderTimeout}

	// The poller turns the stored candles into the events of the
	// subscription surface. It reads the same rows as the REST query, so
	// the two surfaces can never disagree about a candle.
	poller := stream.NewPoller(stream.PollerOptions{
		Store:    read,
		Broker:   subscription.Broker(),
		Channels: streamChannels(cfg),
		Now:      now,
		Logger:   log.New(stderr, "stream-poller ", log.LstdFlags),
	})
	pollCtx, stopPoller := context.WithCancel(context.Background())
	defer stopPoller()
	pollerDone := make(chan error, 1)
	go func() { pollerDone <- poller.Run(pollCtx) }()

	fmt.Fprintf(stdout, "listening addr=%s\n", listener.Addr().String())
	done := make(chan error, 1)
	go func() { done <- httpServer.Serve(listener) }()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	select {
	case err := <-done:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			fmt.Fprintln(stderr, err.Error())
			return 1
		}
		return 0
	case err := <-pollerDone:
		stopPoller()
		if err != nil {
			fmt.Fprintln(stderr, err.Error())
			return 1
		}
		return 0
	case <-signals:
	}
	stopPoller()
	timeout := time.Duration(cfg.ShutdownTimeoutSeconds) * time.Second
	shutdownCtx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if err := httpServer.Shutdown(shutdownCtx); err != nil {
		fmt.Fprintf(stderr, "shutdown did not finish within %s\n", timeout)
		return 1
	}
	return 0
}

// streamChannels returns the channels the subscription surface publishes.
// The channels are the instruments and the bars of the configuration that
// the instrument catalog knows, so the poller never publishes a channel
// the contract does not serve.
func streamChannels(cfg config.Config) []stream.Key {
	if cfg.OKX == nil {
		return nil
	}
	channels := make([]stream.Key, 0, len(cfg.OKX.InstIDs)*len(cfg.OKX.Bars))
	for _, instID := range cfg.OKX.InstIDs {
		if _, known := instrument.Lookup(instID); !known {
			continue
		}
		for _, bar := range cfg.OKX.Bars {
			if !contract.ValidBar(bar) {
				continue
			}
			channels = append(channels, stream.Key{InstID: instID, Bar: bar})
		}
	}
	return channels
}

// listenPort reads the listen port from the environment. The port must be
// stated: there is no default port, so a deployment and a test run never
// compete for the same one. The port zero asks the operating system for an
// unused one, which the test run uses.
func listenPort() (int, error) {
	raw, present := os.LookupEnv(httpPortEnv)
	if !present || raw == "" {
		return 0, fmt.Errorf("listen port environment variable %s is not set", httpPortEnv)
	}
	port, err := strconv.Atoi(raw)
	if err != nil || port < 0 || port > 65535 {
		return 0, fmt.Errorf("listen port environment variable %s must be a port number", httpPortEnv)
	}
	return port, nil
}
