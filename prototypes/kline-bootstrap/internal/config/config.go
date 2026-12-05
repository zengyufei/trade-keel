// Package config defines the bootstrap configuration contract for the K-line
// prototype. It uses only the standard library and rejects unknown keys.
package config

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"strconv"
)

// Config is the fully validated prototype configuration.
type Config struct {
	Version                int
	Service                Service
	Logging                Logging
	ShutdownTimeoutSeconds int
}

// Service holds service identity fields.
type Service struct {
	Name        string
	Environment string
}

// Logging holds log output fields.
type Logging struct {
	Level  string
	Format string
}

// Error is a single-line, position-aware configuration error.
//
// Its text format is:
//
//	config error: <file>:<line>:<col>: <field path>: <reason>
//
// When no field path applies (for example an unreadable file or a parse
// error), the field segment is omitted instead of leaving an empty " : ".
type Error struct {
	File   string
	Line   int
	Col    int
	Path   string
	Reason string
}

func (e *Error) Error() string {
	if e.Path == "" {
		return fmt.Sprintf("config error: %s:%d:%d: %s", e.File, e.Line, e.Col, e.Reason)
	}
	return fmt.Sprintf("config error: %s:%d:%d: %s: %s", e.File, e.Line, e.Col, e.Path, e.Reason)
}

// Load reads, parses and validates the configuration at path.
func Load(path string) (*Config, error) {
	info, err := os.Stat(path)
	if err != nil {
		reason := "cannot read config: file not found"
		if !errors.Is(err, fs.ErrNotExist) {
			reason = "cannot read config: " + describe(err)
		}
		return nil, &Error{File: path, Line: 1, Col: 1, Reason: reason}
	}
	if info.IsDir() {
		return nil, &Error{File: path, Line: 1, Col: 1, Reason: "cannot read config: path is a directory"}
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, &Error{File: path, Line: 1, Col: 1, Reason: "cannot read config: " + describe(err)}
	}
	root, perr := parse(path, data)
	if perr != nil {
		return nil, perr
	}
	cfg, cerr := validate(path, root)
	if cerr != nil {
		return nil, cerr
	}
	return cfg, nil
}

func describe(err error) string {
	var pe *fs.PathError
	if errors.As(err, &pe) {
		return pe.Err.Error()
	}
	return err.Error()
}

var (
	errMissing = errors.New("missing")
	errType    = errors.New("type")
)

func validate(file string, root *value) (*Config, *Error) {
	if root.kind != kindObject {
		return nil, &Error{File: file, Line: root.line, Col: root.col, Reason: "top-level value must be a JSON object"}
	}
	if e := unknownKeys(file, "", root, map[string]bool{
		"version": true, "service": true, "logging": true, "shutdown_timeout_seconds": true,
	}); e != nil {
		return nil, e
	}

	cfg := &Config{}

	verNode := root.fields["version"]
	if verNode == nil {
		return nil, missingField(file, root, "version")
	}
	version, e := integer(file, verNode, "version")
	if e != nil {
		return nil, e
	}
	if version != 1 {
		return nil, &Error{File: file, Line: verNode.line, Col: verNode.col, Path: "version", Reason: "must be 1"}
	}
	cfg.Version = int(version)

	svcNode := root.fields["service"]
	if svcNode == nil {
		return nil, missingField(file, root, "service")
	}
	if svcNode.kind != kindObject {
		return nil, &Error{File: file, Line: svcNode.line, Col: svcNode.col, Path: "service", Reason: "must be an object"}
	}
	if e := unknownKeys(file, "service.", svcNode, map[string]bool{"name": true, "environment": true}); e != nil {
		return nil, e
	}

	nameNode := svcNode.fields["name"]
	if nameNode == nil {
		return nil, missingField(file, svcNode, "service.name")
	}
	name, e := str(file, nameNode, "service.name")
	if e != nil {
		return nil, e
	}
	if name == "" {
		return nil, &Error{File: file, Line: nameNode.line, Col: nameNode.col, Path: "service.name", Reason: "must not be empty"}
	}
	if len(name) > 64 {
		return nil, &Error{File: file, Line: nameNode.line, Col: nameNode.col, Path: "service.name", Reason: "must be at most 64 bytes"}
	}
	cfg.Service.Name = name

	envNode := svcNode.fields["environment"]
	if envNode == nil {
		return nil, missingField(file, svcNode, "service.environment")
	}
	env, e := str(file, envNode, "service.environment")
	if e != nil {
		return nil, e
	}
	if !oneOf(env, "dev", "staging", "prod") {
		return nil, &Error{File: file, Line: envNode.line, Col: envNode.col, Path: "service.environment", Reason: "must be one of dev, staging, prod"}
	}
	cfg.Service.Environment = env

	logNode := root.fields["logging"]
	if logNode == nil {
		return nil, missingField(file, root, "logging")
	}
	if logNode.kind != kindObject {
		return nil, &Error{File: file, Line: logNode.line, Col: logNode.col, Path: "logging", Reason: "must be an object"}
	}
	if e := unknownKeys(file, "logging.", logNode, map[string]bool{"level": true, "format": true}); e != nil {
		return nil, e
	}

	levelNode := logNode.fields["level"]
	if levelNode == nil {
		return nil, missingField(file, logNode, "logging.level")
	}
	level, e := str(file, levelNode, "logging.level")
	if e != nil {
		return nil, e
	}
	if !oneOf(level, "debug", "info", "warn", "error") {
		return nil, &Error{File: file, Line: levelNode.line, Col: levelNode.col, Path: "logging.level", Reason: "must be one of debug, info, warn, error"}
	}
	cfg.Logging.Level = level

	formatNode := logNode.fields["format"]
	if formatNode == nil {
		return nil, missingField(file, logNode, "logging.format")
	}
	format, e := str(file, formatNode, "logging.format")
	if e != nil {
		return nil, e
	}
	if !oneOf(format, "text", "json") {
		return nil, &Error{File: file, Line: formatNode.line, Col: formatNode.col, Path: "logging.format", Reason: "must be one of text, json"}
	}
	cfg.Logging.Format = format

	timeoutNode := root.fields["shutdown_timeout_seconds"]
	if timeoutNode == nil {
		return nil, missingField(file, root, "shutdown_timeout_seconds")
	}
	timeout, e := integer(file, timeoutNode, "shutdown_timeout_seconds")
	if e != nil {
		return nil, e
	}
	if timeout < 1 || timeout > 300 {
		return nil, &Error{File: file, Line: timeoutNode.line, Col: timeoutNode.col, Path: "shutdown_timeout_seconds", Reason: "must be between 1 and 300"}
	}
	cfg.ShutdownTimeoutSeconds = int(timeout)

	return cfg, nil
}

func unknownKeys(file, prefix string, obj *value, allowed map[string]bool) *Error {
	for _, key := range obj.keys {
		if !allowed[key] {
			p := obj.keyPos[key]
			return &Error{File: file, Line: p.line, Col: p.col, Path: prefix + key, Reason: "unknown field"}
		}
	}
	return nil
}

// missingField points at the parent object's key so that a missing nested
// field still has a stable line/column in the document.
func missingField(file string, parent *value, path string) *Error {
	return &Error{File: file, Line: parent.line, Col: parent.col, Path: path, Reason: "is required"}
}

func str(file string, node *value, path string) (string, *Error) {
	if node.kind != kindString {
		return "", &Error{File: file, Line: node.line, Col: node.col, Path: path, Reason: "must be a string"}
	}
	return node.str, nil
}

func integer(file string, node *value, path string) (int64, *Error) {
	if node.kind != kindNumber {
		return 0, &Error{File: file, Line: node.line, Col: node.col, Path: path, Reason: "must be an integer"}
	}
	n, err := strconv.ParseInt(node.num.String(), 10, 64)
	if err != nil {
		return 0, &Error{File: file, Line: node.line, Col: node.col, Path: path, Reason: "must be an integer"}
	}
	return n, nil
}

func oneOf(s string, allowed ...string) bool {
	for _, a := range allowed {
		if s == a {
			return true
		}
	}
	return false
}

// ReadAll is exposed for tests that stream JSON through the parser.
func ReadAll(r io.Reader) ([]byte, error) { return io.ReadAll(r) }
