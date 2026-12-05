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

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
)

func Execute(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: kline <validate|run|health> --config <path>")
		return 1
	}
	command := args[0]
	if command != "validate" && command != "run" && command != "health" {
		fmt.Fprintln(stderr, "usage: kline <validate|run|health> --config <path>")
		return 1
	}
	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	path := flags.String("config", "", "configuration file")
	if err := flags.Parse(args[1:]); err != nil || *path == "" || flags.NArg() != 0 {
		fmt.Fprintln(stderr, "usage: kline <validate|run|health> --config <path>")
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
		fmt.Fprintln(stdout, "postgres: unconfigured")
		fmt.Fprintln(stdout, "okx: unconfigured")
	case "run":
		fmt.Fprintln(stdout, "ready")
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		<-ctx.Done()
	}
	_ = cfg
	return 0
}
