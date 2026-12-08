package drill

import "testing"

// referenceSnapshots returns a source and a target that agree on every
// compared item.
func referenceSnapshots() (Snapshot, Snapshot) {
	source := Snapshot{
		Database:      "tk_test_source",
		ServerVersion: "18.7",
		Migrations: []MigrationRow{{
			Version:      1,
			Name:         "k1_schema_v1",
			ChecksumUp:   "up-checksum",
			ChecksumDown: "down-checksum",
		}},
		CandleGroups: []CandleGroup{{
			Exchange:    "okx",
			InstID:      "BTC-USDT",
			Bar:         "5m",
			Rows:        24,
			MinOpenTime: "2026-01-01T00:00:00Z",
			MaxOpenTime: "2026-01-01T01:55:00Z",
		}},
		CandleRows: 24,
		TaskStates: []StateCount{{State: "succeeded", Rows: 1}, {State: "running", Rows: 1}},
		TaskRows:   2,
		Cursors: []CursorRow{{
			InstID:                "BTC-USDT",
			Bar:                   "5m",
			TaskID:                1,
			LastConfirmedOpenTime: "2026-01-01T01:55:00Z",
		}},
		Digests: map[string]string{"candle": "digest-candle", "collect_task": "digest-task"},
	}
	target := source
	target.Database = "tk_test_restore_target"
	target.CandleGroups = []CandleGroup{source.CandleGroups[0]}
	target.TaskStates = []StateCount{source.TaskStates[0], source.TaskStates[1]}
	target.Cursors = []CursorRow{source.Cursors[0]}
	target.Migrations = []MigrationRow{source.Migrations[0]}
	target.Digests = map[string]string{"candle": "digest-candle", "collect_task": "digest-task"}
	return source, target
}

func TestCompareReportsConsistentSnapshots(t *testing.T) {
	source, target := referenceSnapshots()
	diff := Compare(source, target)
	if !diff.Consistent() {
		t.Fatalf("identical snapshots reported a difference: %s", diff.Summary())
	}
	if len(diff.Mismatches) != 0 {
		t.Fatalf("mismatches = %d, want 0", len(diff.Mismatches))
	}
}

func TestCompareDetectsMigrationChecksumDrift(t *testing.T) {
	source, target := referenceSnapshots()
	target.Migrations[0].ChecksumUp = "another-up-checksum"
	diff := Compare(source, target)
	if diff.Consistent() {
		t.Fatal("a checksum drift was not reported")
	}
	if len(diff.Mismatches) != 1 {
		t.Fatalf("mismatches = %d, want 1: %s", len(diff.Mismatches), diff.Summary())
	}
	if diff.Mismatches[0].Category != "schema_migration" || diff.Mismatches[0].Key != "version=1/checksum_up" {
		t.Fatalf("unexpected mismatch: %+v", diff.Mismatches[0])
	}
}

func TestCompareDetectsMissingAndExtraMigrations(t *testing.T) {
	source, target := referenceSnapshots()
	target.Migrations = nil
	diff := Compare(source, target)
	if diff.Consistent() || len(diff.Mismatches) != 1 {
		t.Fatalf("a missing migration version was not reported: %s", diff.Summary())
	}
	source, target = referenceSnapshots()
	source.Migrations = nil
	diff = Compare(source, target)
	if diff.Consistent() || len(diff.Mismatches) != 1 {
		t.Fatalf("an extra migration version was not reported: %s", diff.Summary())
	}
}

func TestCompareDetectsCandleCountAndRangeDifferences(t *testing.T) {
	source, target := referenceSnapshots()
	target.CandleGroups[0].Rows = 23
	target.CandleGroups[0].MaxOpenTime = "2026-01-01T01:50:00Z"
	diff := Compare(source, target)
	if diff.Consistent() {
		t.Fatal("a candle difference was not reported")
	}
	if len(diff.Mismatches) != 2 {
		t.Fatalf("mismatches = %d, want 2: %s", len(diff.Mismatches), diff.Summary())
	}
	categories := map[string]bool{}
	for _, mismatch := range diff.Mismatches {
		categories[mismatch.Category] = true
	}
	if !categories["candle_group"] || !categories["candle_range"] {
		t.Fatalf("unexpected categories: %+v", diff.Mismatches)
	}
}

func TestCompareDetectsTaskStateAndCursorDifferences(t *testing.T) {
	source, target := referenceSnapshots()
	target.TaskStates[0].Rows = 2
	target.Cursors[0].LastConfirmedOpenTime = "2026-01-01T01:50:00Z"
	diff := Compare(source, target)
	if diff.Consistent() {
		t.Fatal("a task state or cursor difference was not reported")
	}
	categories := map[string]bool{}
	for _, mismatch := range diff.Mismatches {
		categories[mismatch.Category] = true
	}
	if !categories["collect_task_state"] || !categories["backfill_cursor"] {
		t.Fatalf("unexpected categories: %+v", diff.Mismatches)
	}
}

func TestCompareDetectsDigestAndMissingRows(t *testing.T) {
	source, target := referenceSnapshots()
	target.Digests["candle"] = "another-digest"
	target.Cursors = nil
	diff := Compare(source, target)
	if diff.Consistent() {
		t.Fatal("a digest or missing cursor was not reported")
	}
	categories := map[string]bool{}
	for _, mismatch := range diff.Mismatches {
		categories[mismatch.Category] = true
	}
	if !categories["table_digest"] || !categories["backfill_cursor"] {
		t.Fatalf("unexpected categories: %+v", diff.Mismatches)
	}
}

func TestCompareDetectsExtraTargetGroup(t *testing.T) {
	source, target := referenceSnapshots()
	target.CandleGroups = append(target.CandleGroups, CandleGroup{
		Exchange: "okx", InstID: "ETH-USDT", Bar: "1h", Rows: 3,
		MinOpenTime: "2026-01-01T00:00:00Z", MaxOpenTime: "2026-01-01T02:00:00Z",
	})
	diff := Compare(source, target)
	if diff.Consistent() {
		t.Fatal("an extra candle group was not reported")
	}
}
