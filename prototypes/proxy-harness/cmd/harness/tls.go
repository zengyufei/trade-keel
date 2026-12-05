package main

import (
	"crypto/tls"

	"github.com/zengyufei/trade-keel/prototypes/proxy-harness/internal/certs"
)

func tlsServerConfig(b *certs.Bundle) *tls.Config {
	cert, err := tls.LoadX509KeyPair(b.LeafCert, b.LeafKey)
	if err != nil {
		panic(err)
	}
	return &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
}
