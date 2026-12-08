package drill

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// Mismatch is one reconciliation difference between two snapshots.
type Mismatch struct {
	Category string `json:"category"`
	Key      string `json:"key"`
	Source   string `json:"source"`
	Target   string `json:"target"`
	Detail   string `json:"detail"`
}

// Diff is the reconciliation result of two snapshots.
type Diff struct {
	Source     string     `json:"source"`
	Target     string     `json:"target"`
	Mismatches []Mismatch `json:"mismatches"`
}

// Consistent reports whether the two snapshots agree on every compared item.
func (d Diff) Consistent() bool { return len(d.Mismatches) == 0 }

// Summary renders the diff as one line per difference.
func (d Diff) Summary() string {
	if d.Consistent() {
		return "consistent: no difference between " + d.Source + " and " + d.Target
	}
	lines := make([]string, 0, len(d.Mismatches))
	for _, mismatch := range d.Mismatches {
		line := fmt.Sprintf("%s %s: %s (source=%s target=%s)", mismatch.Category, mismatch.Key, mismatch.Detail, mismatch.Source, mismatch.Target)
		lines = append(lines, line)
	}
	return strings.Join(lines, "; ")
}

// Compare reconciles two snapshots. It covers every item of
// docs/architecture/production-postgres-compose.md §7: the schema_migration
// versions with their Up and Down checksums, the candle row counts per
// (exchange, inst_id, bar) group with the sampled time range, the
// collect_task row count per state, and the backfill_cursor positions.
func Compare(source, target Snapshot) Diff {
	diff := Diff{Source: source.Database, Target: target.Database, Mismatches: []Mismatch{}}
	compareMigrations(&diff, source, target)
	compareCandleGroups(&diff, source, target)
	compareTaskStates(&diff, source, target)
	compareCursors(&diff, source, target)
	compareDigests(&diff, source, target)
	return diff
}

// compareMigrations checks the applied versions and their checksums.
func compareMigrations(diff *Diff, source, target Snapshot) {
	sourceRows := map[int]MigrationRow{}
	for _, row := range source.Migrations {
		sourceRows[row.Version] = row
	}
	targetRows := map[int]MigrationRow{}
	for _, row := range target.Migrations {
		targetRows[row.Version] = row
	}
	versions := make([]int, 0, len(sourceRows))
	for version := range sourceRows {
		versions = append(versions, version)
	}
	sort.Ints(versions)
	for _, version := range versions {
		sourceRow := sourceRows[version]
		targetRow, present := targetRows[version]
		if !present {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "schema_migration",
				Key:      "version=" + strconv.Itoa(version),
				Source:   sourceRow.Name,
				Target:   "<missing>",
				Detail:   "the migration version is missing in the target",
			})
			continue
		}
		if sourceRow.Name != targetRow.Name {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "schema_migration",
				Key:      "version=" + strconv.Itoa(version) + "/name",
				Source:   sourceRow.Name,
				Target:   targetRow.Name,
				Detail:   "the migration name differs",
			})
		}
		if sourceRow.ChecksumUp != targetRow.ChecksumUp {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "schema_migration",
				Key:      "version=" + strconv.Itoa(version) + "/checksum_up",
				Source:   sourceRow.ChecksumUp,
				Target:   targetRow.ChecksumUp,
				Detail:   "the recorded Up checksum differs",
			})
		}
		if sourceRow.ChecksumDown != targetRow.ChecksumDown {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "schema_migration",
				Key:      "version=" + strconv.Itoa(version) + "/checksum_down",
				Source:   sourceRow.ChecksumDown,
				Target:   targetRow.ChecksumDown,
				Detail:   "the recorded Down checksum differs",
			})
		}
	}
	extra := make([]int, 0)
	for version := range targetRows {
		if _, present := sourceRows[version]; !present {
			extra = append(extra, version)
		}
	}
	sort.Ints(extra)
	for _, version := range extra {
		diff.Mismatches = append(diff.Mismatches, Mismatch{
			Category: "schema_migration",
			Key:      "version=" + strconv.Itoa(version),
			Source:   "<missing>",
			Target:   targetRows[version].Name,
			Detail:   "the target carries a migration version the source does not",
		})
	}
}

// compareCandleGroups checks the candle row counts per group and the
// sampled time range of every group.
func compareCandleGroups(diff *Diff, source, target Snapshot) {
	sourceGroups := map[string]CandleGroup{}
	for _, group := range source.CandleGroups {
		sourceGroups[candleGroupKey(group)] = group
	}
	targetGroups := map[string]CandleGroup{}
	for _, group := range target.CandleGroups {
		targetGroups[candleGroupKey(group)] = group
	}
	keys := make([]string, 0, len(sourceGroups))
	for key := range sourceGroups {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		sourceGroup := sourceGroups[key]
		targetGroup, present := targetGroups[key]
		if !present {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "candle_group",
				Key:      key,
				Source:   strconv.FormatInt(sourceGroup.Rows, 10),
				Target:   "<missing>",
				Detail:   "the candle group is missing in the target",
			})
			continue
		}
		if sourceGroup.Rows != targetGroup.Rows {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "candle_group",
				Key:      key + "/rows",
				Source:   strconv.FormatInt(sourceGroup.Rows, 10),
				Target:   strconv.FormatInt(targetGroup.Rows, 10),
				Detail:   "the candle row count differs",
			})
		}
		if sourceGroup.MinOpenTime != targetGroup.MinOpenTime {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "candle_range",
				Key:      key + "/min_open_time",
				Source:   sourceGroup.MinOpenTime,
				Target:   targetGroup.MinOpenTime,
				Detail:   "the earliest sampled open_time differs",
			})
		}
		if sourceGroup.MaxOpenTime != targetGroup.MaxOpenTime {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "candle_range",
				Key:      key + "/max_open_time",
				Source:   sourceGroup.MaxOpenTime,
				Target:   targetGroup.MaxOpenTime,
				Detail:   "the latest sampled open_time differs",
			})
		}
	}
	extra := make([]string, 0)
	for key := range targetGroups {
		if _, present := sourceGroups[key]; !present {
			extra = append(extra, key)
		}
	}
	sort.Strings(extra)
	for _, key := range extra {
		diff.Mismatches = append(diff.Mismatches, Mismatch{
			Category: "candle_group",
			Key:      key,
			Source:   "<missing>",
			Target:   strconv.FormatInt(targetGroups[key].Rows, 10),
			Detail:   "the target carries a candle group the source does not",
		})
	}
}

// compareTaskStates checks the collect_task row count of every state.
func compareTaskStates(diff *Diff, source, target Snapshot) {
	sourceStates := map[string]int64{}
	for _, state := range source.TaskStates {
		sourceStates[state.State] = state.Rows
	}
	targetStates := map[string]int64{}
	for _, state := range target.TaskStates {
		targetStates[state.State] = state.Rows
	}
	states := make([]string, 0, len(sourceStates))
	for state := range sourceStates {
		states = append(states, state)
	}
	sort.Strings(states)
	for _, state := range states {
		targetRows, present := targetStates[state]
		if !present {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "collect_task_state",
				Key:      state,
				Source:   strconv.FormatInt(sourceStates[state], 10),
				Target:   "<missing>",
				Detail:   "the collect_task state is missing in the target",
			})
			continue
		}
		if sourceStates[state] != targetRows {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "collect_task_state",
				Key:      state,
				Source:   strconv.FormatInt(sourceStates[state], 10),
				Target:   strconv.FormatInt(targetRows, 10),
				Detail:   "the collect_task row count differs",
			})
		}
	}
	extra := make([]string, 0)
	for state := range targetStates {
		if _, present := sourceStates[state]; !present {
			extra = append(extra, state)
		}
	}
	sort.Strings(extra)
	for _, state := range extra {
		diff.Mismatches = append(diff.Mismatches, Mismatch{
			Category: "collect_task_state",
			Key:      state,
			Source:   "<missing>",
			Target:   strconv.FormatInt(targetStates[state], 10),
			Detail:   "the target carries a collect_task state the source does not",
		})
	}
}

// compareCursors checks the backfill cursor positions.
func compareCursors(diff *Diff, source, target Snapshot) {
	sourceCursors := map[string]CursorRow{}
	for _, cursor := range source.Cursors {
		sourceCursors[cursorKey(cursor)] = cursor
	}
	targetCursors := map[string]CursorRow{}
	for _, cursor := range target.Cursors {
		targetCursors[cursorKey(cursor)] = cursor
	}
	keys := make([]string, 0, len(sourceCursors))
	for key := range sourceCursors {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		sourceCursor := sourceCursors[key]
		targetCursor, present := targetCursors[key]
		if !present {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "backfill_cursor",
				Key:      key,
				Source:   sourceCursor.LastConfirmedOpenTime,
				Target:   "<missing>",
				Detail:   "the backfill cursor is missing in the target",
			})
			continue
		}
		if sourceCursor.LastConfirmedOpenTime != targetCursor.LastConfirmedOpenTime {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "backfill_cursor",
				Key:      key,
				Source:   sourceCursor.LastConfirmedOpenTime,
				Target:   targetCursor.LastConfirmedOpenTime,
				Detail:   "the backfill cursor position differs",
			})
		}
	}
	extra := make([]string, 0)
	for key := range targetCursors {
		if _, present := sourceCursors[key]; !present {
			extra = append(extra, key)
		}
	}
	sort.Strings(extra)
	for _, key := range extra {
		diff.Mismatches = append(diff.Mismatches, Mismatch{
			Category: "backfill_cursor",
			Key:      key,
			Source:   "<missing>",
			Target:   targetCursors[key].LastConfirmedOpenTime,
			Detail:   "the target carries a backfill cursor the source does not",
		})
	}
}

// compareDigests checks the content digest of every compared table.
func compareDigests(diff *Diff, source, target Snapshot) {
	tables := make([]string, 0, len(source.Digests))
	for table := range source.Digests {
		tables = append(tables, table)
	}
	sort.Strings(tables)
	for _, table := range tables {
		sourceDigest := source.Digests[table]
		targetDigest, present := target.Digests[table]
		if !present {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "table_digest",
				Key:      table,
				Source:   sourceDigest,
				Target:   "<missing>",
				Detail:   "the target does not report a content digest",
			})
			continue
		}
		if sourceDigest != targetDigest {
			diff.Mismatches = append(diff.Mismatches, Mismatch{
				Category: "table_digest",
				Key:      table,
				Source:   sourceDigest,
				Target:   targetDigest,
				Detail:   "the table content digest differs",
			})
		}
	}
}

// candleGroupKey is the identity of one candle group.
func candleGroupKey(group CandleGroup) string {
	return group.Exchange + "/" + group.InstID + "/" + group.Bar
}

// cursorKey is the identity of one backfill cursor.
func cursorKey(cursor CursorRow) string {
	return cursor.InstID + "/" + cursor.Bar + "/" + strconv.FormatInt(cursor.TaskID, 10)
}
