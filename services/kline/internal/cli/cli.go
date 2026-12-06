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

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
	"github.com/zengyufei/trade-keel/services/kline/internal/migrate"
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
		fmt.Fprintln(stdout, "okx: unconfigured")
	case "run":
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
