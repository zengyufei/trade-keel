package main

import (
	"os"

	"github.com/zengyufei/trade-keel/services/kline/internal/cli"
)

func main() { os.Exit(cli.Execute(os.Args[1:], os.Stdout, os.Stderr)) }
