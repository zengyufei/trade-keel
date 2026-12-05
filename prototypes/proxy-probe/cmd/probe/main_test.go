package main

import (
	"net/url"
	"strings"
	"testing"
)

func TestRedactProxyDropsUserinfo(t *testing.T) {
	u, err := url.Parse("http://user:secret@127.0.0.1:8080")
	if err != nil {
		t.Fatal(err)
	}
	got := redactProxy(u)
	if got != "http://127.0.0.1:8080" {
		t.Fatalf("redactProxy = %q", got)
	}
	if strings.Contains(got, "secret") || strings.Contains(got, "user") {
		t.Fatalf("credentials leaked: %q", got)
	}
}

func TestSanitizeReplacesCanaryAndUserinfo(t *testing.T) {
	msg := `Get "http://user:canary-pass@127.0.0.1:1/x": dial failed canary-pass`
	got := sanitize(msg, "canary-pass")
	if strings.Contains(got, "canary-pass") {
		t.Fatalf("canary leaked: %q", got)
	}
	if strings.Contains(got, "\n") {
		t.Fatalf("sanitize must keep output on one line: %q", got)
	}
}

func TestClassify(t *testing.T) {
	cases := map[string]string{
		"proxy CONNECT failed with status 407":  "auth",
		"read: connection reset by peer":        "disconnect",
		"dial tcp: connect: connection refused": "unreachable",
	}
	for msg, want := range cases {
		if got := classify(errString(msg)); got != want {
			t.Fatalf("classify(%q) = %q, want %q", msg, got, want)
		}
	}
}

type errString string

func (e errString) Error() string { return string(e) }
