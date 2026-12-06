package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
)

type Config struct {
	Version int `json:"version"`
	Service struct {
		Name        string `json:"name"`
		Environment string `json:"environment"`
	} `json:"service"`
	Logging struct {
		Level  string `json:"level"`
		Format string `json:"format"`
	} `json:"logging"`
	ShutdownTimeoutSeconds int       `json:"shutdown_timeout_seconds"`
	Database               *Database `json:"database"`
}

// Database is the frozen #15 section. The connection secret is never part of the
// configuration; it is read from TRADE_KEEL_DB_PASSWORD only.
type Database struct {
	Host    string `json:"host"`
	Port    int    `json:"port"`
	DBName  string `json:"dbname"`
	User    string `json:"user"`
	SSLMode string `json:"sslmode"`
}

type Error struct {
	Path   string
	Line   int
	Column int
	Field  string
	Reason string
}

func (e *Error) Error() string {
	return fmt.Sprintf("%s:%d:%d: %s: %s", e.Path, e.Line, e.Column, e.Field, e.Reason)
}

func Load(path string) (Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Config{}, &Error{path, 1, 1, "$", "unable to read configuration"}
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return Config{}, configError(data, path, 1, 1, "$", "configuration is empty")
	}
	var cfg Config
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&cfg); err != nil {
		field, reason := decoderField(err)
		line, column := position(data, decoder.InputOffset())
		var syntax *json.SyntaxError
		if errors.As(err, &syntax) {
			line, column = position(data, syntax.Offset-1)
			field = fieldAt(data, syntax.Offset-1)
		} else if reason == "unknown field" {
			if path, offset, ok := unknownKeyPath(data, field); ok {
				field = path
				line, column = position(data, offset)
			}
		}
		return Config{}, configError(data, path, line, column, field, reason)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		line, column := position(data, decoder.InputOffset())
		return Config{}, configError(data, path, line, column, "$", "unexpected trailing JSON")
	}
	if !bytes.HasPrefix(bytes.TrimSpace(data), []byte("{")) {
		return Config{}, configError(data, path, 1, 1, "$", "top-level value must be an object")
	}
	raw := decodeObject(data)
	if value, ok := raw["database"]; ok && bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
		line, column := keyPosition(data, "database")
		return Config{}, configError(data, path, line, column, "database", "must be an object")
	}
	if field := missingField(raw); field != "" {
		line, column := keyPosition(data, field)
		return Config{}, configError(data, path, line, column, field, "required field is missing")
	}
	if field := validate(cfg, raw); field != "" {
		line, column := keyPosition(data, field)
		return Config{}, configError(data, path, line, column, field, validationReason(field))
	}
	return cfg, nil
}

func decodeObject(data []byte) map[string]json.RawMessage {
	var raw map[string]json.RawMessage
	_ = json.Unmarshal(data, &raw)
	return raw
}

func missingField(raw map[string]json.RawMessage) string {
	for _, field := range []string{"version", "service", "logging", "shutdown_timeout_seconds"} {
		if _, ok := raw[field]; !ok {
			return field
		}
	}
	var service, logging map[string]json.RawMessage
	_ = json.Unmarshal(raw["service"], &service)
	_ = json.Unmarshal(raw["logging"], &logging)
	for _, field := range []string{"name", "environment"} {
		if _, ok := service[field]; !ok {
			return "service." + field
		}
	}
	for _, field := range []string{"level", "format"} {
		if _, ok := logging[field]; !ok {
			return "logging." + field
		}
	}
	if value, ok := raw["database"]; ok {
		var database map[string]json.RawMessage
		_ = json.Unmarshal(value, &database)
		for _, field := range []string{"host", "port", "dbname", "user", "sslmode"} {
			if _, ok := database[field]; !ok {
				return "database." + field
			}
		}
	}
	return ""
}

func validate(cfg Config, raw map[string]json.RawMessage) string {
	switch {
	case cfg.Version != 1:
		return "version"
	case cfg.Service.Name == "" || len([]byte(cfg.Service.Name)) > 64:
		return "service.name"
	case cfg.Service.Environment != "dev" && cfg.Service.Environment != "staging" && cfg.Service.Environment != "prod":
		return "service.environment"
	case cfg.Logging.Level != "debug" && cfg.Logging.Level != "info" && cfg.Logging.Level != "warn" && cfg.Logging.Level != "error":
		return "logging.level"
	case cfg.Logging.Format != "text" && cfg.Logging.Format != "json":
		return "logging.format"
	case cfg.ShutdownTimeoutSeconds < 1 || cfg.ShutdownTimeoutSeconds > 300:
		return "shutdown_timeout_seconds"
	}
	if _, ok := raw["database"]; ok {
		database := cfg.Database
		if database == nil {
			return "database"
		}
		switch {
		case strings.TrimSpace(database.Host) == "":
			return "database.host"
		case database.Port < 1 || database.Port > 65535:
			return "database.port"
		case strings.TrimSpace(database.DBName) == "":
			return "database.dbname"
		case strings.TrimSpace(database.User) == "":
			return "database.user"
		case database.SSLMode != "disable" && database.SSLMode != "require" && database.SSLMode != "verify-ca" && database.SSLMode != "verify-full":
			return "database.sslmode"
		}
	}
	return ""
}

func validationReason(field string) string {
	switch field {
	case "version":
		return "must be 1"
	case "service.name":
		return "must be non-empty and at most 64 bytes"
	case "service.environment":
		return "must be dev, staging, or prod"
	case "logging.level":
		return "must be debug, info, warn, or error"
	case "logging.format":
		return "must be text or json"
	case "shutdown_timeout_seconds":
		return "must be between 1 and 300"
	case "database":
		return "must be an object"
	case "database.host", "database.dbname", "database.user":
		return "must be non-empty"
	case "database.port":
		return "must be between 1 and 65535"
	case "database.sslmode":
		return "must be disable, require, verify-ca, or verify-full"
	default:
		return "required field is missing"
	}
}

func decoderField(err error) (string, string) {
	var typeErr *json.UnmarshalTypeError
	if errors.As(err, &typeErr) {
		if typeErr.Field == "" {
			return "$", "invalid type"
		}
		return typeErr.Field, "invalid type"
	}
	text := err.Error()
	if start := strings.Index(text, `unknown field "`); start >= 0 {
		return strings.TrimSuffix(text[start+len(`unknown field "`):], `"`), "unknown field"
	}
	return "$", "invalid JSON"
}

func fieldAt(data []byte, offset int64) string {
	line, _ := position(data, offset)
	lines := bytes.Split(data, []byte("\n"))
	if line > len(lines) {
		return "$"
	}
	text := string(lines[line-1])
	for _, key := range []string{"version", "service", "logging", "shutdown_timeout_seconds", "database", "name", "environment", "level", "format", "host", "port", "dbname", "user", "sslmode"} {
		if strings.Contains(text, `"`+key+`"`) {
			return key
		}
	}
	return "$"
}

var allowedKeyPaths = map[string]bool{
	"version":                  true,
	"service":                  true,
	"service.name":             true,
	"service.environment":      true,
	"logging":                  true,
	"logging.level":            true,
	"logging.format":           true,
	"shutdown_timeout_seconds": true,
	"database":                 true,
	"database.host":            true,
	"database.port":            true,
	"database.dbname":          true,
	"database.user":            true,
	"database.sslmode":         true,
}

// unknownKeyPath resolves the decoder's bare unknown-field name to the full
// dotted key path and the offset of that key token, so nested unknown keys are
// reported with their owning section.
func unknownKeyPath(data []byte, key string) (string, int64, bool) {
	for _, ref := range indexKeys(data) {
		if !allowedKeyPaths[ref.path] && lastSegment(ref.path) == key {
			return ref.path, ref.offset, true
		}
	}
	return "", 0, false
}

func lastSegment(path string) string {
	if index := strings.LastIndex(path, "."); index >= 0 {
		return path[index+1:]
	}
	return path
}

type keyRef struct {
	path   string
	offset int64
}

// indexKeys walks the document with the standard library token stream and
// records every object key with its dotted path, in document order.
func indexKeys(data []byte) []keyRef {
	decoder := json.NewDecoder(bytes.NewReader(data))
	type frame struct {
		object   bool
		awaitKey bool
		pathLen  int
	}
	var (
		refs   []keyRef
		path   []string
		frames []frame
	)
	for {
		token, err := decoder.Token()
		if err != nil {
			return refs
		}
		top := len(frames) - 1
		switch value := token.(type) {
		case json.Delim:
			switch value {
			case '{', '[':
				frames = append(frames, frame{object: value == '{', awaitKey: value == '{', pathLen: len(path)})
			case '}', ']':
				if top < 0 {
					return refs
				}
				path = path[:frames[top].pathLen]
				frames = frames[:top]
				if top-1 >= 0 && frames[top-1].object && !frames[top-1].awaitKey {
					path = path[:len(path)-1]
					frames[top-1].awaitKey = true
				}
			}
		case string:
			if top >= 0 && frames[top].object && frames[top].awaitKey {
				path = append(path, value)
				refs = append(refs, keyRef{path: strings.Join(path, "."), offset: tokenStart(data, decoder.InputOffset())})
				frames[top].awaitKey = false
				continue
			}
			if top >= 0 && frames[top].object && !frames[top].awaitKey {
				path = path[:len(path)-1]
				frames[top].awaitKey = true
			}
		default:
			if top >= 0 && frames[top].object && !frames[top].awaitKey {
				path = path[:len(path)-1]
				frames[top].awaitKey = true
			}
		}
	}
}

// tokenStart returns the offset of the opening quote of the string token that
// ends at end.
func tokenStart(data []byte, end int64) int64 {
	index := int(end) - 1
	if index < 0 || index >= len(data) || data[index] != '"' {
		return end
	}
	for index--; index >= 0; index-- {
		if data[index] != '"' {
			continue
		}
		backslashes := 0
		for scan := index - 1; scan >= 0 && data[scan] == '\\'; scan-- {
			backslashes++
		}
		if backslashes%2 == 0 {
			return int64(index)
		}
	}
	return end
}

func keyPosition(data []byte, field string) (int, int) {
	key := field
	if index := strings.LastIndex(field, "."); index >= 0 {
		key = field[index+1:]
	}
	if offset := bytes.Index(data, []byte(`"`+key+`"`)); offset >= 0 {
		return position(data, int64(offset))
	}
	return 1, 1
}

func position(data []byte, offset int64) (int, int) {
	if offset < 0 {
		offset = 0
	}
	if offset > int64(len(data)) {
		offset = int64(len(data))
	}
	line, column := 1, 1
	for _, char := range data[:offset] {
		if char == '\n' {
			line, column = line+1, 1
		} else {
			column++
		}
	}
	return line, column
}

func configError(data []byte, path string, line, column int, field, reason string) *Error {
	return &Error{path, line, column, field, reason}
}
