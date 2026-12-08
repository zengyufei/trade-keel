package drill

import (
	"os"
	"regexp"
	"strings"
)

const (
	// PlaceholderSecret replaces any secret value that reaches a log, an
	// error or the acceptance pack.
	PlaceholderSecret = "<PASSWORD_*>"
	// PlaceholderRedacted replaces a host, an address or a path that reaches
	// a log, an error or the acceptance pack.
	PlaceholderRedacted = "<redacted>"
	// PlaceholderHome replaces the home directory in a path.
	PlaceholderHome = "<home>"
)

var (
	// secretAssignment matches "password=secret" in any casing, including
	// the PGPASSWORD environment variable form.
	secretAssignment = regexp.MustCompile(`(?i)(pgpassword|password|passwd|secret|token|api[_-]?key)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;)]+)`)
	// connectionURI matches a PostgreSQL URI with its authority.
	connectionURI = regexp.MustCompile(`(?i)\b(postgres(?:ql)?://)[^/\s@]*@[^/\s]*`)
	// hostAssignment matches "host=address" and "--host=address".
	hostAssignment = regexp.MustCompile(`(?i)(--?host|--?hostname|--?addr(?:ess)?)(\s*=\s*)("[^"]*"|'[^']*'|[^\s,;)]+)`)
	// ipv4Address matches a dotted IPv4 address.
	ipv4Address = regexp.MustCompile(`\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b`)
	// userHomePath matches a home directory that belongs to another user.
	userHomePath = regexp.MustCompile(`/(?:Users|home)/[^/\s]+`)
)

// Redactor removes secrets and identifying details from any text that leaves
// the process: log lines, error output and the acceptance pack. The secrets
// it knows are replaced verbatim, and the common credential shapes are
// replaced even when the value is unknown to the redactor.
type Redactor struct {
	secrets []string
	home    string
}

// NewRedactor builds a redactor for the given secret values. Empty values are
// ignored so a missing secret never turns into a wildcard replacement.
func NewRedactor(secrets ...string) *Redactor {
	redactor := &Redactor{}
	for _, secret := range secrets {
		if len(strings.TrimSpace(secret)) < 4 {
			continue
		}
		redactor.secrets = append(redactor.secrets, secret)
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		redactor.home = home
	}
	return redactor
}

// String returns the redacted form of the text.
func (r *Redactor) String(text string) string {
	if r == nil {
		return text
	}
	redacted := text
	for _, secret := range r.secrets {
		redacted = strings.ReplaceAll(redacted, secret, PlaceholderSecret)
	}
	redacted = secretAssignment.ReplaceAllString(redacted, "${1}${2}"+PlaceholderSecret)
	redacted = connectionURI.ReplaceAllString(redacted, "${1}"+PlaceholderRedacted+"@"+PlaceholderRedacted)
	redacted = hostAssignment.ReplaceAllString(redacted, "${1}${2}"+PlaceholderRedacted)
	redacted = ipv4Address.ReplaceAllString(redacted, PlaceholderRedacted)
	if r.home != "" {
		redacted = strings.ReplaceAll(redacted, r.home, PlaceholderHome)
	}
	redacted = userHomePath.ReplaceAllString(redacted, "/Users/"+PlaceholderRedacted)
	return redacted
}

// Error returns the redacted form of an error message, or an empty string
// when the error is nil.
func (r *Redactor) Error(err error) string {
	if err == nil {
		return ""
	}
	return r.String(err.Error())
}
