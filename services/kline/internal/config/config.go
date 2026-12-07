package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
)

// ProxyPasswordEnv is the only source of the OKX proxy secret. It is never
// part of the configuration and is never printed.
const ProxyPasswordEnv = "TRADE_KEEL_OKX_PROXY_PASSWORD"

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
	OKX                    *OKX      `json:"okx"`
	Proxy                  *Proxy    `json:"proxy"`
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

// OKX is the frozen #17 section. It carries no credential: the public history
// endpoint needs none, and the proxy secret lives in the environment.
type OKX struct {
	RestBaseURL           string   `json:"rest_base_url"`
	RequestTimeoutSeconds int      `json:"request_timeout_seconds"`
	RequestsPerSecond     int      `json:"requests_per_second"`
	InstIDs               []string `json:"inst_ids"`
	Bars                  []string `json:"bars"`
	// Realtime is optional. When it is absent the run command keeps the
	// K1 REST polling behaviour unchanged.
	Realtime *Realtime `json:"realtime"`
}

// Realtime is the optional K2 live feed. It is off unless it is present
// and enabled. The heartbeat interval is the expected frame interval; the
// contract marks its real value as pending calibration.
type Realtime struct {
	Enabled          bool   `json:"enabled"`
	WebSocketURL     string `json:"ws_url"`
	HeartbeatSeconds int    `json:"heartbeat_seconds"`
	ReconnectBaseMS  int    `json:"reconnect_backoff_ms"`
	ReconnectMaxMS   int    `json:"reconnect_max_backoff_ms"`
	FramesPerSecond  int    `json:"frames_per_second"`
}

// Proxy is the frozen #17 section. Only proxy.okx exists in K1.
type Proxy struct {
	OKX *ProxyLink `json:"okx"`
}

// ProxyLink is one explicit outbound proxy. When Username is set the secret
// must come from ProxyPasswordEnv; the secret is never stored here.
type ProxyLink struct {
	Type     string `json:"type"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username"`
}

// AllowedInstIDs and AllowedBars are the frozen #124 whitelists.
var (
	AllowedInstIDs = []string{"BTC-USDT", "ETH-USDT", "BTC-USDT-SWAP", "ETH-USDT-SWAP"}
	AllowedBars    = []string{"5m", "1h", "4h", "1d"}
)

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

// Load reads and validates a configuration using the process environment.
func Load(path string) (Config, error) {
	return LoadWithEnvironment(path, os.LookupEnv)
}

// LoadWithEnvironment is Load with an injectable environment lookup, so the
// proxy secret rules are testable without touching the process environment.
func LoadWithEnvironment(path string, lookup func(string) (string, bool)) (Config, error) {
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
	applyDefaults(&cfg, decodeObject(data))
	raw := decodeObject(data)
	for _, section := range []string{"database", "okx", "proxy"} {
		if value, ok := raw[section]; ok && bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
			line, column := keyPosition(data, section)
			return Config{}, configError(data, path, line, column, section, "must be an object")
		}
	}
	if value, ok := raw["proxy"]; ok {
		var proxy map[string]json.RawMessage
		_ = json.Unmarshal(value, &proxy)
		if inner, ok := proxy["okx"]; ok && bytes.Equal(bytes.TrimSpace(inner), []byte("null")) {
			line, column := keyPosition(data, "proxy.okx")
			return Config{}, configError(data, path, line, column, "proxy.okx", "must be an object")
		}
	}
	if field := missingField(raw); field != "" {
		line, column := keyPosition(data, field)
		return Config{}, configError(data, path, line, column, field, "required field is missing")
	}
	if field, reason := validate(cfg, raw, lookup); field != "" {
		line, column := keyPosition(data, field)
		return Config{}, configError(data, path, line, column, field, reason)
	}
	return cfg, nil
}

// applyDefaults fills the optional K2 fields before strict validation, so a
// missing optional field gets its documented default while an explicit bad
// value is still rejected.
func applyDefaults(cfg *Config, raw map[string]json.RawMessage) {
	value, ok := raw["okx"]
	if !ok {
		return
	}
	var section map[string]json.RawMessage
	_ = json.Unmarshal(value, &section)
	inner, ok := section["realtime"]
	if !ok {
		return
	}
	if bytes.Equal(bytes.TrimSpace(inner), []byte("null")) {
		return
	}
	if cfg.OKX == nil {
		return
	}
	if cfg.OKX.Realtime == nil {
		cfg.OKX.Realtime = &Realtime{}
	}
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(inner, &fields)
	realtime := cfg.OKX.Realtime
	if _, ok := fields["heartbeat_seconds"]; !ok {
		realtime.HeartbeatSeconds = 5
	}
	if _, ok := fields["reconnect_backoff_ms"]; !ok {
		realtime.ReconnectBaseMS = 1000
	}
	if _, ok := fields["reconnect_max_backoff_ms"]; !ok {
		realtime.ReconnectMaxMS = 30000
	}
	if _, ok := fields["frames_per_second"]; !ok {
		realtime.FramesPerSecond = 5
	}
}

// RealtimeEnabled reports whether the run command must use the live feed.
// The absent section keeps the K1 REST polling behaviour.
func (c Config) RealtimeEnabled() bool {
	return c.OKX != nil && c.OKX.Realtime != nil && c.OKX.Realtime.Enabled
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
	if value, ok := raw["okx"]; ok {
		var okx map[string]json.RawMessage
		_ = json.Unmarshal(value, &okx)
		for _, field := range []string{"rest_base_url", "request_timeout_seconds", "requests_per_second", "inst_ids", "bars"} {
			if _, ok := okx[field]; !ok {
				return "okx." + field
			}
		}
	}
	if value, ok := raw["proxy"]; ok {
		var proxy map[string]json.RawMessage
		_ = json.Unmarshal(value, &proxy)
		inner, ok := proxy["okx"]
		if !ok {
			return "proxy.okx"
		}
		var link map[string]json.RawMessage
		_ = json.Unmarshal(inner, &link)
		for _, field := range []string{"type", "host", "port"} {
			if _, ok := link[field]; !ok {
				return "proxy.okx." + field
			}
		}
	}
	if value, ok := raw["okx"]; ok {
		var section map[string]json.RawMessage
		_ = json.Unmarshal(value, &section)
		if inner, present := section["realtime"]; present {
			var realtime map[string]json.RawMessage
			if bytes.Equal(bytes.TrimSpace(inner), []byte("null")) || json.Unmarshal(inner, &realtime) != nil {
				return "okx.realtime"
			}
			value, ok := realtime["enabled"]
			if !ok {
				return "okx.realtime.enabled"
			}
			var enabled bool
			if err := json.Unmarshal(value, &enabled); err != nil {
				return "okx.realtime.enabled"
			}
			// The URL is only needed when the feed is on. An explicit
			// disabled section stays valid without one.
			if enabled {
				if _, ok := realtime["ws_url"]; !ok {
					return "okx.realtime.ws_url"
				}
			}
		}
	}
	return ""
}

func validate(cfg Config, raw map[string]json.RawMessage, lookup func(string) (string, bool)) (string, string) {
	switch {
	case cfg.Version != 1:
		return "version", "must be 1"
	case cfg.Service.Name == "" || len([]byte(cfg.Service.Name)) > 64:
		return "service.name", "must be non-empty and at most 64 bytes"
	case cfg.Service.Environment != "dev" && cfg.Service.Environment != "staging" && cfg.Service.Environment != "prod":
		return "service.environment", "must be dev, staging, or prod"
	case cfg.Logging.Level != "debug" && cfg.Logging.Level != "info" && cfg.Logging.Level != "warn" && cfg.Logging.Level != "error":
		return "logging.level", "must be debug, info, warn, or error"
	case cfg.Logging.Format != "text" && cfg.Logging.Format != "json":
		return "logging.format", "must be text or json"
	case cfg.ShutdownTimeoutSeconds < 1 || cfg.ShutdownTimeoutSeconds > 300:
		return "shutdown_timeout_seconds", "must be between 1 and 300"
	}
	if _, ok := raw["database"]; ok {
		database := cfg.Database
		if database == nil {
			return "database", "must be an object"
		}
		switch {
		case strings.TrimSpace(database.Host) == "":
			return "database.host", "must be non-empty"
		case database.Port < 1 || database.Port > 65535:
			return "database.port", "must be between 1 and 65535"
		case strings.TrimSpace(database.DBName) == "":
			return "database.dbname", "must be non-empty"
		case strings.TrimSpace(database.User) == "":
			return "database.user", "must be non-empty"
		case database.SSLMode != "disable" && database.SSLMode != "require" && database.SSLMode != "verify-ca" && database.SSLMode != "verify-full":
			return "database.sslmode", "must be disable, require, verify-ca, or verify-full"
		}
	}
	if _, ok := raw["okx"]; ok {
		okx := cfg.OKX
		if okx == nil {
			return "okx", "must be an object"
		}
		switch {
		case !validRestBaseURL(okx.RestBaseURL):
			return "okx.rest_base_url", "must be an https URL without a trailing slash"
		case okx.RequestTimeoutSeconds < 1 || okx.RequestTimeoutSeconds > 120:
			return "okx.request_timeout_seconds", "must be between 1 and 120"
		case okx.RequestsPerSecond < 1 || okx.RequestsPerSecond > 10:
			return "okx.requests_per_second", "must be between 1 and 10"
		case !validList(okx.InstIDs, AllowedInstIDs):
			return "okx.inst_ids", "must be a non-empty list of unique allowed instruments"
		case !validList(okx.Bars, AllowedBars):
			return "okx.bars", "must be a non-empty list of unique allowed bars"
		}
		if okx.Realtime != nil {
			realtime := okx.Realtime
			switch {
			case realtime.Enabled && !validWebSocketURL(realtime.WebSocketURL):
				return "okx.realtime.ws_url", "must be a wss URL, or a ws URL on a loopback test endpoint"
			case realtime.HeartbeatSeconds < 1 || realtime.HeartbeatSeconds > 120:
				return "okx.realtime.heartbeat_seconds", "must be between 1 and 120"
			case realtime.ReconnectBaseMS < 1 || realtime.ReconnectBaseMS > 60000:
				return "okx.realtime.reconnect_backoff_ms", "must be between 1 and 60000"
			case realtime.ReconnectMaxMS < realtime.ReconnectBaseMS || realtime.ReconnectMaxMS > 600000:
				return "okx.realtime.reconnect_max_backoff_ms", "must be at least reconnect_backoff_ms and at most 600000"
			case realtime.FramesPerSecond < 1 || realtime.FramesPerSecond > 10:
				return "okx.realtime.frames_per_second", "must be between 1 and 10"
			}
		}
	}
	if _, ok := raw["proxy"]; ok {
		proxy := cfg.Proxy
		if proxy == nil || proxy.OKX == nil {
			return "proxy.okx", "must be an object"
		}
		link := proxy.OKX
		switch {
		case link.Type != "http" && link.Type != "https" && link.Type != "socks5":
			return "proxy.okx.type", "must be http, https, or socks5"
		case strings.TrimSpace(link.Host) == "":
			return "proxy.okx.host", "must be non-empty"
		case link.Port < 1 || link.Port > 65535:
			return "proxy.okx.port", "must be between 1 and 65535"
		}
		if field, reason := validateProxySecret(raw, link, lookup); field != "" {
			return field, reason
		}
	}
	return "", ""
}

// validateProxySecret enforces the #124 pairing between proxy.okx.username and
// ProxyPasswordEnv. The reason never contains the secret or the username.
func validateProxySecret(raw map[string]json.RawMessage, link *ProxyLink, lookup func(string) (string, bool)) (string, string) {
	present := false
	if value, ok := raw["proxy"]; ok {
		var proxy map[string]json.RawMessage
		_ = json.Unmarshal(value, &proxy)
		if inner, ok := proxy["okx"]; ok {
			var fields map[string]json.RawMessage
			_ = json.Unmarshal(inner, &fields)
			_, present = fields["username"]
		}
	}
	secret, set := lookup(ProxyPasswordEnv)
	if !present {
		if set {
			return "proxy.okx.username", "must be present when " + ProxyPasswordEnv + " is set"
		}
		return "", ""
	}
	if strings.TrimSpace(link.Username) == "" {
		return "proxy.okx.username", "must be non-empty when present"
	}
	if !set || secret == "" {
		return "proxy.okx.username", "requires " + ProxyPasswordEnv + " to be set and non-empty"
	}
	return "", ""
}

// validRestBaseURL accepts only an https URL with a host and no trailing slash.
func validRestBaseURL(value string) bool {
	if value == "" || strings.TrimSpace(value) != value || strings.HasSuffix(value, "/") {
		return false
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.Opaque != "" {
		return false
	}
	return true
}

// validWebSocketURL accepts only wss, plus a plain ws URL on a loopback
// host for a local test endpoint. An invalid proxy is never answered by a
// direct connection, and a plaintext ws URL is never allowed to a remote
// endpoint.
func validWebSocketURL(value string) bool {
	if strings.TrimSpace(value) != value || value == "" {
		return false
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Opaque != "" || parsed.Host == "" || parsed.User != nil {
		return false
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	switch parsed.Scheme {
	case "wss":
		return true
	case "ws":
		host := parsed.Hostname()
		return host == "127.0.0.1" || host == "::1" || host == "[::1]"
	default:
		return false
	}
}

// validList rejects an empty list, a duplicate entry and an entry outside the
// whitelist.
func validList(values []string, allowed []string) bool {
	if len(values) == 0 {
		return false
	}
	seen := make(map[string]bool, len(values))
	for _, value := range values {
		if !contains(allowed, value) || seen[value] {
			return false
		}
		seen[value] = true
	}
	return true
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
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
	for _, key := range []string{"version", "service", "logging", "shutdown_timeout_seconds", "database", "okx", "proxy", "name", "environment", "level", "format", "host", "port", "dbname", "user", "sslmode", "rest_base_url", "request_timeout_seconds", "requests_per_second", "inst_ids", "bars", "realtime", "enabled", "ws_url", "heartbeat_seconds", "reconnect_backoff_ms", "reconnect_max_backoff_ms", "frames_per_second", "type", "username"} {
		if strings.Contains(text, `"`+key+`"`) {
			return key
		}
	}
	return "$"
}

var allowedKeyPaths = map[string]bool{
	"version":                               true,
	"service":                               true,
	"service.name":                          true,
	"service.environment":                   true,
	"logging":                               true,
	"logging.level":                         true,
	"logging.format":                        true,
	"shutdown_timeout_seconds":              true,
	"database":                              true,
	"database.host":                         true,
	"database.port":                         true,
	"database.dbname":                       true,
	"database.user":                         true,
	"database.sslmode":                      true,
	"okx":                                   true,
	"okx.rest_base_url":                     true,
	"okx.request_timeout_seconds":           true,
	"okx.requests_per_second":               true,
	"okx.inst_ids":                          true,
	"okx.bars":                              true,
	"okx.realtime":                          true,
	"okx.realtime.enabled":                  true,
	"okx.realtime.ws_url":                   true,
	"okx.realtime.heartbeat_seconds":        true,
	"okx.realtime.reconnect_backoff_ms":     true,
	"okx.realtime.reconnect_max_backoff_ms": true,
	"okx.realtime.frames_per_second":        true,
	"proxy":                                 true,
	"proxy.okx":                             true,
	"proxy.okx.type":                        true,
	"proxy.okx.host":                        true,
	"proxy.okx.port":                        true,
	"proxy.okx.username":                    true,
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
	// Walk the dotted path so a nested key is reported under its own section
	// instead of at the first same-named key anywhere in the document.
	var (
		searchFrom int64
		keyOffset  int64 = -1
	)
	for _, segment := range strings.Split(field, ".") {
		token := []byte(`"` + segment + `"`)
		index := bytes.Index(data[searchFrom:], token)
		if index < 0 {
			if keyOffset < 0 {
				return 1, 1
			}
			return position(data, keyOffset)
		}
		keyOffset = searchFrom + int64(index)
		searchFrom = keyOffset + int64(len(token))
	}
	if keyOffset < 0 {
		return 1, 1
	}
	return position(data, keyOffset)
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
