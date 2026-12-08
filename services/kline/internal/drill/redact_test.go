package drill

import (
	"strings"
	"testing"
)

func TestRedactorReplacesKnownSecretsAndCredentialShapes(t *testing.T) {
	redactor := NewRedactor("synthetic-secret-for-tests")
	cases := []struct {
		input string
		leak  string
	}{
		{"connection failed for user kline with synthetic-secret-for-tests", "synthetic-secret-for-tests"},
		{"PGPASSWORD=synthetic-secret-for-tests", "synthetic-secret-for-tests"},
		{"password=synthetic-secret-for-tests", "synthetic-secret-for-tests"},
		{"--host=10.1.2.3 --port=5432", "10.1.2.3"},
		{"postgres://kline:synthetic-secret-for-tests@db.internal:5432/tk_test_source", "db.internal"},
		{"the log was written to /Users/example/project/output", "/Users/example"},
	}
	for _, testCase := range cases {
		redacted := redactor.String(testCase.input)
		if strings.Contains(redacted, testCase.leak) {
			t.Fatalf("the redacted text still carries %q: %s", testCase.leak, redacted)
		}
	}
	if !strings.Contains(redactor.String("PGPASSWORD=synthetic-secret-for-tests"), PlaceholderSecret) {
		t.Fatal("a credential assignment was not replaced by the placeholder")
	}
}

func TestRedactorIgnoresShortValues(t *testing.T) {
	redactor := NewRedactor("", "ab")
	if got := redactor.String("the table ab holds rows"); got != "the table ab holds rows" {
		t.Fatalf("a short value was replaced: %s", got)
	}
}

func TestRedactorReplacesTheHomeDirectory(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	redactor := NewRedactor()
	redacted := redactor.String("artifact written to " + home + "/project/output")
	if strings.Contains(redacted, home) {
		t.Fatalf("the home directory survived redaction: %s", redacted)
	}
}
