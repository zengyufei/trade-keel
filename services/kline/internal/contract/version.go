// Package contract carries the versioned market data contract of the K2
// Kline service. It owns the version literal, the compatibility rule, the
// response and error envelopes, and the stable error codes. The shapes here
// follow docs/architecture/market-data-contract-v0.1.md section 4 and the
// frozen K2 increment in section 9.1.
//
// The package depends on the standard library only: every consumer of the
// contract, the REST server and the minimal contract consumer, reads the
// same envelopes from here, so no layer can drift from the frozen schema.
package contract

import (
	"strconv"
	"strings"
)

const (
	// Name is the contract family name. A version string that carries
	// another family is never compatible with this one.
	Name = "kline.contract"
	// Major is the major version this binary implements. Only the major
	// version takes part in the compatibility decision.
	Major = 1
	// Version is the version literal of this contract. Every response body
	// and every compatible request header carries exactly this string.
	Version = "kline.contract/v1"
)

// The bar literals of the contract. The database and the wire format use
// the same lower case literals; the exchange adapter maps them to its own
// request parameters.
const (
	Bar5m = "5m"
	Bar1h = "1h"
	Bar4h = "4h"
	Bar1d = "1d"
)

// The candle states of the contract.
const (
	StateProvisional = "provisional"
	StateClosed      = "closed"
)

// The health values of the freshness section.
const (
	HealthHealthy     = "healthy"
	HealthDelayed     = "delayed"
	HealthStale       = "stale"
	HealthUnavailable = "unavailable"
)

// The backfill states of the backfill section.
const (
	BackfillIdle      = "idle"
	BackfillRunning   = "running"
	BackfillScheduled = "scheduled"
	BackfillFailed    = "failed"
)

// The product categories of the contract.
const (
	CategorySpot = "SPOT"
	CategorySwap = "SWAP"
)

// The exchange literals of the first version.
const ExchangeOkx = "okx"

// barDurationSeconds returns the duration of one bar literal in seconds.
// The durations are the frozen ones: close_time equals open_time plus the
// bar duration, so the value is a derived quantity and never a second time
// source. The mapping is a function and not a package level table, so the
// meaning of a bar cannot be edited at run time.
func barDurationSeconds(bar string) (int64, bool) {
	switch bar {
	case Bar5m:
		return 5 * 60, true
	case Bar1h:
		return 60 * 60, true
	case Bar4h:
		return 4 * 60 * 60, true
	case Bar1d:
		return 24 * 60 * 60, true
	default:
		return 0, false
	}
}

// Bars returns the contract bar literals in ascending duration order. The
// caller gets a copy: the frozen list of this package cannot be edited from
// the outside.
func Bars() []string {
	return []string{Bar5m, Bar1h, Bar4h, Bar1d}
}

// BarDurationSeconds returns the duration of one bar literal in seconds.
func BarDurationSeconds(bar string) (int64, bool) {
	return barDurationSeconds(bar)
}

// ValidBar reports whether the literal is one of the contract bar literals.
func ValidBar(bar string) bool {
	_, ok := barDurationSeconds(bar)
	return ok
}

// Parsed is a parsed contract version.
type Parsed struct {
	// Name is the contract family name.
	Name string
	// Major is the major version number.
	Major int
	// Minor is the remainder after the major version. It never takes part
	// in the compatibility decision.
	Minor string
}

// String renders the parsed version back into its wire form.
func (p Parsed) String() string {
	if p.Minor == "" {
		return p.Name + "/v" + strconv.Itoa(p.Major)
	}
	return p.Name + "/v" + strconv.Itoa(p.Major) + p.Minor
}

// Parse reads a contract version literal. The literal is "<name>/v<major>"
// with an optional ".<minor>" suffix. A literal of another family, another
// major version or a malformed shape is refused, because a version this
// service cannot read must never be interpreted as a version it can.
func Parse(value string) (Parsed, bool) {
	index := strings.LastIndex(value, "/")
	if index <= 0 || index == len(value)-1 {
		return Parsed{}, false
	}
	name := value[:index]
	number := value[index+1:]
	if !strings.HasPrefix(number, "v") {
		return Parsed{}, false
	}
	digits := number[1:]
	minor := ""
	if dot := strings.Index(digits, "."); dot >= 0 {
		minor = digits[dot:]
		digits = digits[:dot]
		for _, part := range strings.Split(minor[1:], ".") {
			if !decimalDigits(part) {
				return Parsed{}, false
			}
		}
	}
	if !decimalDigits(digits) || digits[0] == '0' {
		return Parsed{}, false
	}
	major, err := strconv.Atoi(digits)
	if err != nil || major < 1 {
		return Parsed{}, false
	}
	return Parsed{Name: name, Major: major, Minor: minor}, true
}

func decimalDigits(value string) bool {
	return value != "" && strings.IndexFunc(value, func(char rune) bool {
		return char < '0' || char > '9'
	}) < 0
}

// Compatible reports whether a requested version may be served by this
// binary. The rule is auditable and has three parts:
//
//   - an empty request states no version, so the service answers with its
//     own version and declares it in every response body;
//   - the family name must be the contract family of this service;
//   - the major version must be the major version of this service.
//
// The minor version never takes part in the decision and no field level
// guessing happens: an incompatible version is refused as a whole.
func Compatible(value string) bool {
	if value == "" {
		return true
	}
	parsed, ok := Parse(value)
	if !ok {
		return false
	}
	return parsed.Name == Name && parsed.Major == Major
}

// CompatibleVersion reports whether a version literal of a received payload
// may be used by a consumer that expects this contract. Unlike the request
// rule an empty literal is never compatible: a payload that states no
// version cannot be read as this contract.
func CompatibleVersion(value string) bool {
	if value == "" {
		return false
	}
	parsed, ok := Parse(value)
	if !ok {
		return false
	}
	return parsed.Name == Name && parsed.Major == Major
}
