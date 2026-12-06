package migrate

import (
	"errors"
	"strings"
	"testing"
)

func TestDefaultMigrationsAreOrderedAndComplete(t *testing.T) {
	migrations := Default()
	if len(migrations) != 1 {
		t.Fatalf("expected exactly one embedded version, got %d", len(migrations))
	}
	first := migrations[0]
	if first.Version != 1 || first.Name != "k1_schema_v1" {
		t.Fatalf("unexpected version %d (%s)", first.Version, first.Name)
	}
	if got := Head(migrations); got != 1 {
		t.Fatalf("head=%d, want 1", got)
	}
	for _, table := range []string{"candle", "collect_task", "backfill_cursor"} {
		if !strings.Contains(first.Up, "CREATE TABLE "+table) {
			t.Fatalf("Up does not create %s", table)
		}
		if !strings.Contains(first.Down, "DROP TABLE IF EXISTS "+table) {
			t.Fatalf("Down does not drop %s", table)
		}
	}
	for _, line := range strings.Split(first.Up, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "close_time") {
			t.Fatalf("candle must not store a close_time column: %q", trimmed)
		}
	}
	if !strings.Contains(first.Up, "\n    close        text") && !strings.Contains(first.Up, "\n    close ") {
		t.Fatal("candle must still store the close price")
	}
	for _, line := range strings.Split(first.Down, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(strings.ToUpper(trimmed), "DROP") && strings.Contains(trimmed, "schema_migration") {
			t.Fatalf("Down must keep schema_migration: %q", trimmed)
		}
	}
	if strings.Join(first.DownObjects, ",") != "backfill_cursor,collect_task,candle" {
		t.Fatalf("unexpected down objects: %v", first.DownObjects)
	}
	if len(first.ChecksumUp()) != 64 || len(first.ChecksumDown()) != 64 {
		t.Fatal("checksums must be SHA-256 hex")
	}
	if first.ChecksumUp() == first.ChecksumDown() {
		t.Fatal("Up and Down checksums must differ")
	}
}

func TestChecksumIsSensitiveToContent(t *testing.T) {
	if Checksum("SELECT 1") != Checksum("SELECT 1") {
		t.Fatal("checksum must be stable")
	}
	if Checksum("SELECT 1") == Checksum("SELECT 1 ") {
		t.Fatal("checksum must change with content")
	}
}

func TestValidateRejectsBrokenSets(t *testing.T) {
	valid := Migration{Version: 1, Name: "a", Up: "u", Down: "d"}
	cases := map[string][]Migration{
		"duplicate":   {{Version: 1, Name: "a", Up: "u", Down: "d"}, {Version: 1, Name: "b", Up: "u", Down: "d"}},
		"unordered":   {{Version: 2, Name: "b", Up: "u", Down: "d"}, {Version: 1, Name: "a", Up: "u", Down: "d"}},
		"nonpositive": {{Version: 0, Name: "a", Up: "u", Down: "d"}},
		"incomplete":  {{Version: 1, Name: "a", Up: "", Down: "d"}},
	}
	for name, migrations := range cases {
		t.Run(name, func(t *testing.T) {
			if err := Validate(migrations); err == nil {
				t.Fatal("expected validation error")
			}
		})
	}
	if err := Validate([]Migration{valid}); err != nil {
		t.Fatalf("valid set rejected: %v", err)
	}
}

func TestValidateTargetAcceptsBaseAndKnownVersions(t *testing.T) {
	migrations := Default()
	for _, target := range []int{0, 1} {
		if err := ValidateTarget(migrations, target); err != nil {
			t.Fatalf("target %d rejected: %v", target, err)
		}
	}
	for _, target := range []int{-1, 2, 99} {
		err := ValidateTarget(migrations, target)
		var usageErr *UsageError
		if !errors.As(err, &usageErr) {
			t.Fatalf("target %d: expected usage error, got %T (%v)", target, err, err)
		}
	}
}

func TestVerifyDetectsChecksumDrift(t *testing.T) {
	migrations := Default()
	runner := New(nil, migrations, Options{})
	first := migrations[0]
	matching := []appliedVersion{{
		Version:      1,
		Name:         first.Name,
		ChecksumUp:   first.ChecksumUp(),
		ChecksumDown: first.ChecksumDown(),
	}}
	if err := runner.verify(matching); err != nil {
		t.Fatalf("matching checksums rejected: %v", err)
	}

	driftedUp := []appliedVersion{{Version: 1, Name: first.Name, ChecksumUp: "0000", ChecksumDown: first.ChecksumDown()}}
	var drift *DriftError
	if err := runner.verify(driftedUp); !errors.As(err, &drift) || drift.Field != "checksum_up" || drift.Embedded != first.ChecksumUp() {
		t.Fatalf("expected checksum_up drift, got %v", err)
	}

	driftedDown := []appliedVersion{{Version: 1, Name: first.Name, ChecksumUp: first.ChecksumUp(), ChecksumDown: "0000"}}
	if err := runner.verify(driftedDown); !errors.As(err, &drift) || drift.Field != "checksum_down" {
		t.Fatalf("expected checksum_down drift, got %v", err)
	}

	var unknown *UnknownVersionError
	if err := runner.verify([]appliedVersion{{Version: 7, Name: "future"}}); !errors.As(err, &unknown) || unknown.Version != 7 {
		t.Fatalf("expected unknown version error, got %v", err)
	}
}

func TestStatusLinesReportBaseAndHead(t *testing.T) {
	migrations := Default()
	base := statusLines(false, nil, migrations)
	want := []string{
		"schema_migration: absent",
		"current_version: 0",
		"applied: none",
		"pending: 1 (k1_schema_v1)",
	}
	if strings.Join(base, "\n") != strings.Join(want, "\n") {
		t.Fatalf("base report=%v", base)
	}
	first := migrations[0]
	head := statusLines(true, []appliedVersion{{Version: 1, Name: first.Name, ChecksumUp: first.ChecksumUp(), ChecksumDown: first.ChecksumDown()}}, migrations)
	wantHead := []string{
		"schema_migration: present",
		"current_version: 1",
		"applied: 1 (k1_schema_v1)",
		"pending: none",
	}
	if strings.Join(head, "\n") != strings.Join(wantHead, "\n") {
		t.Fatalf("head report=%v", head)
	}
}

func TestQuotingEscapesLiteralsAndIdentifiers(t *testing.T) {
	if got := quote("kline's"); got != "'kline''s'" {
		t.Fatalf("quote=%s", got)
	}
	if got := quoteIdentifier(`we"ird`); got != `"we""ird"` {
		t.Fatalf("quoteIdentifier=%s", got)
	}
}
