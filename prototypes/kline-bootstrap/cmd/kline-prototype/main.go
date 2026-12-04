// Command kline-prototype is a one-off M0 bootstrap prototype for the K-line
// data service. It validates a JSON configuration and, in run mode, waits for
// SIGINT/SIGTERM and exits gracefully. It does not listen on any port.
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
)

// version is injected with -X main.version=<sha8> at build time.
var version = "dev"

const usageText = "usage: kline-prototype {validate|run} --config <path>"

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, usageText)
		return 1
	}
	switch args[0] {
	case "validate":
		path, code := parseArgs("validate", args[1:])
		if code != 0 {
			return code
		}
		if _, err := configLoad(path); err != nil {
			return emitConfigError(err)
		}
		fmt.Printf("ok config=%s\n", path)
		return 0
	case "run":
		path, code := parseArgs("run", args[1:])
		if code != 0 {
			return code
		}
		cfg, err := configLoad(path)
		if err != nil {
			return emitConfigError(err)
		}
		fmt.Println("ready")
		waitForSignal(cfg.ShutdownTimeoutSeconds)
		return 0
	default:
		fmt.Fprintf(os.Stderr, "unknown subcommand %q\n%s\n", args[0], usageText)
		return 1
	}
}

func parseArgs(name string, args []string) (string, int) {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	configPath := fs.String("config", "", "path to the JSON configuration file")
	if err := fs.Parse(args); err != nil {
		return "", 1
	}
	if fs.NArg() > 0 {
		fmt.Fprintf(os.Stderr, "unexpected argument %q\n%s\n", fs.Arg(0), usageText)
		return "", 1
	}
	if *configPath == "" {
		fmt.Fprintf(os.Stderr, "--config is required\n%s\n", usageText)
		return "", 1
	}
	return *configPath, 0
}

func emitConfigError(err error) int {
	var ce *configError
	if errors.As(err, &ce) {
		fmt.Fprintln(os.Stderr, ce.Error())
		return 2
	}
	fmt.Fprintf(os.Stderr, "internal error: %v\n", err)
	return 1
}

func waitForSignal(timeoutSeconds int) {
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM)
	sig := <-ch
	fmt.Fprintf(os.Stderr, "shutdown: received %s, grace %ds, no listeners to drain\n", sig, timeoutSeconds)
}
