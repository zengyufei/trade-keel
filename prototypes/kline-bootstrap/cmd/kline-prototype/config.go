package main

import "github.com/zengyufei/trade-keel/prototypes/kline-bootstrap/internal/config"

// configError is the error type returned by the config loader. It is aliased
// so main can classify errors without importing internal details everywhere.
type configError = config.Error

func configLoad(path string) (*config.Config, error) {
	cfg, err := config.Load(path)
	if err != nil {
		return nil, err
	}
	return cfg, nil
}
