package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/collect"
	"github.com/zengyufei/trade-keel/services/kline/internal/config"
	"github.com/zengyufei/trade-keel/services/kline/internal/migrate"
	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

const (
	usage        = "usage: kline <validate|run|health|migrate> --config <path>"
	migrateUsage = "usage: kline migrate <up|down|status> --config <path> [--to <version>] [--force]"
	// databaseSecretEnv is the only source of the database secret.
	databaseSecretEnv = "TRADE_KEEL_DB_PASSWORD"
)

func Execute(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, usage)
		return 1
	}
	switch args[0] {
	case "validate", "run", "health":
		return executeRuntime(args[0], args[1:], stdout, stderr)
	case "migrate":
		return executeMigrate(args[1:], stdout, stderr)
	default:
		fmt.Fprintln(stderr, usage)
		return 1
	}
}

func executeRuntime(command string, args []string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	path := flags.String("config", "", "configuration file")
	if err := flags.Parse(args); err != nil || *path == "" || flags.NArg() != 0 {
		fmt.Fprintln(stderr, usage)
		return 1
	}
	cfg, err := config.Load(*path)
	if err != nil {
		var configErr *config.Error
		if errors.As(err, &configErr) {
			fmt.Fprintf(stderr, "config error: %s\n", configErr.Error())
			return 2
		}
		fmt.Fprintln(stderr, "internal error")
		return 1
	}
	switch command {
	case "validate":
		fmt.Fprintf(stdout, "ok config=%s\n", *path)
	case "health":
		fmt.Fprintln(stdout, "process_ready: ready")
		fmt.Fprintln(stdout, "config_valid: valid")
		// K1 never opens a PostgreSQL connection from run or health, so a
		// configured database is reported as not_connected, never ok.
		if cfg.Database != nil {
			fmt.Fprintln(stdout, "postgres: not_connected")
		} else {
			fmt.Fprintln(stdout, "postgres: unconfigured")
		}
		if cfg.OKX != nil {
			// health never starts a collection probe, so a configured OKX
			// section is reported as not_connected rather than ok.
			fmt.Fprintln(stdout, "okx: not_connected")
		} else {
			fmt.Fprintln(stdout, "okx: unconfigured")
		}
	case "run":
		if cfg.OKX != nil {
			return executeCollectRun(cfg, *path, stdout, stderr)
		}
		fmt.Fprintln(stdout, "ready")
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		<-ctx.Done()
	}
	return 0
}

func executeMigrate(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, migrateUsage)
		return 2
	}
	action := args[0]
	if action != "up" && action != "down" && action != "status" {
		fmt.Fprintln(stderr, migrateUsage)
		return 2
	}
	flags := flag.NewFlagSet("migrate "+action, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	path := flags.String("config", "", "configuration file")
	var (
		to    *int
		force *bool
	)
	if action == "down" {
		to = flags.Int("to", 0, "target version to roll back to")
		force = flags.Bool("force", false, "allow dropping non-empty objects")
	}
	if err := flags.Parse(args[1:]); err != nil || *path == "" || flags.NArg() != 0 {
		fmt.Fprintln(stderr, migrateUsage)
		return 2
	}
	cfg, err := config.Load(*path)
	if err != nil {
		var configErr *config.Error
		if errors.As(err, &configErr) {
			fmt.Fprintf(stderr, "config error: %s\n", configErr.Error())
			return 2
		}
		fmt.Fprintln(stderr, "internal error")
		return 1
	}
	if cfg.Database == nil {
		missing := &config.Error{Path: *path, Line: 1, Column: 1, Field: "database", Reason: "section is required for migrate"}
		fmt.Fprintf(stderr, "config error: %s\n", missing.Error())
		return 2
	}
	migrations := migrate.Default()
	if to != nil {
		if err := migrate.ValidateTarget(migrations, *to); err != nil {
			fmt.Fprintln(stderr, err.Error())
			return 2
		}
	}
	secret, present := os.LookupEnv(databaseSecretEnv)
	if !present || secret == "" {
		fmt.Fprintf(stderr, "database secret environment variable %s is not set\n", databaseSecretEnv)
		return 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	conn, err := pgwire.Dial(ctx, pgwire.Config{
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
	if err := migrate.Prepare(ctx, conn); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	options := migrate.Options{Out: stdout, Err: stderr}
	if force != nil {
		options.Force = *force
	}
	if to != nil {
		options.To = to
	}
	runner := migrate.New(conn, migrations, options)
	var runErr error
	switch action {
	case "up":
		runErr = runner.Up(ctx)
	case "down":
		runErr = runner.Down(ctx)
	case "status":
		runErr = runner.Status(ctx)
	}
	if runErr != nil {
		fmt.Fprintln(stderr, runErr.Error())
		var usageErr *migrate.UsageError
		if errors.As(runErr, &usageErr) {
			return 2
		}
		return 1
	}
	return 0
}

// executeCollectRun runs the single worker collection loop. The configuration
// must carry both the database and the okx section; the database is never
// migrated automatically.
func executeCollectRun(cfg config.Config, configPath string, stdout, stderr io.Writer) int {
	if cfg.Database == nil {
		missing := &config.Error{
			Path:   configPath,
			Line:   1,
			Column: 1,
			Field:  "database",
			Reason: "section is required when okx is configured",
		}
		fmt.Fprintf(stderr, "config error: %s\n", missing.Error())
		return 2
	}
	secret, present := os.LookupEnv(databaseSecretEnv)
	if !present || secret == "" {
		fmt.Fprintf(stderr, "database secret environment variable %s is not set\n", databaseSecretEnv)
		return 1
	}
	client, err := buildOKXClient(cfg)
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
	defer conn.Close()
	if err := migrate.Prepare(dialCtx, conn); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}
	if err := collect.VerifySchemaAtHead(dialCtx, conn); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return 1
	}

	collector := collect.New(collect.Options{
		Client:  client,
		Conn:    conn,
		InstIDs: cfg.OKX.InstIDs,
		Bars:    cfg.OKX.Bars,
		Warn:    stderr,
		Info:    stdout,
	})

	fmt.Fprintln(stdout, "ready")
	runCtx, stopRun := context.WithCancel(context.Background())
	defer stopRun()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	done := make(chan error, 1)
	go func() { done <- collector.Run(runCtx) }()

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

// buildOKXClient builds the OKX client from the configuration. The proxy secret
// is read from the environment and stays in memory only.
func buildOKXClient(cfg config.Config) (*okx.Client, error) {
	var proxy *okx.ProxyConfig
	if cfg.Proxy != nil && cfg.Proxy.OKX != nil {
		link := cfg.Proxy.OKX
		proxy = &okx.ProxyConfig{
			Type:     link.Type,
			Host:     link.Host,
			Port:     link.Port,
			Username: link.Username,
		}
		if link.Username != "" {
			secret, present := os.LookupEnv(config.ProxyPasswordEnv)
			if !present || secret == "" {
				return nil, fmt.Errorf("proxy secret environment variable %s is not set", config.ProxyPasswordEnv)
			}
			proxy.Password = secret
		}
	}
	return okx.NewClient(okx.ClientConfig{
		RestBaseURL:       cfg.OKX.RestBaseURL,
		RequestTimeout:    time.Duration(cfg.OKX.RequestTimeoutSeconds) * time.Second,
		RequestsPerSecond: cfg.OKX.RequestsPerSecond,
		Proxy:             proxy,
	})
}
