package drill

import (
	"context"
	"fmt"
	"strconv"

	"github.com/zengyufei/trade-keel/services/kline/internal/migrate"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

const (
	// timestampFormat renders a timestamp as RFC3339 in UTC, the format the
	// K1 contract stores in open_time.
	timestampFormat = `YYYY-MM-DD"T"HH24:MI:SS"Z"`

	serverVersionQuery = "SELECT current_setting('server_version')"
	databaseSizeQuery  = "SELECT pg_database_size(current_database())::text"
	schemaPresentQuery = "SELECT to_regclass('candle') IS NOT NULL"
	publicTableQuery   = "SELECT count(*)::text FROM pg_tables WHERE schemaname = 'public'"
	migrationsQuery    = "SELECT version::text, name, checksum_up, checksum_down FROM schema_migration ORDER BY version"
	candleGroupsQuery  = "SELECT exchange, inst_id, bar, count(*)::text, to_char(min(open_time) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), to_char(max(open_time) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') FROM candle GROUP BY exchange, inst_id, bar ORDER BY exchange, inst_id, bar"
	taskStatesQuery    = "SELECT state, count(*)::text FROM collect_task GROUP BY state ORDER BY state"
	cursorsQuery       = "SELECT inst_id, bar, task_id::text, coalesce(to_char(last_confirmed_open_time AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"'), '<null>') FROM backfill_cursor ORDER BY inst_id, bar, task_id"
)

func tableDigestQuery(table string) string {
	return "SELECT count(*)::text, encode(sha256(convert_to(coalesce(string_agg(d, '' ORDER BY d COLLATE \"C\"), ''), 'UTF8')), 'hex') FROM (" +
		"SELECT encode(sha256(convert_to(row_to_json(record)::text, 'UTF8')), 'hex') AS d FROM public." + table + " record) rows"
}

// MigrationRow is the migration metadata shown in the reconciliation report.
type MigrationRow struct {
	Version      int    `json:"version"`
	Name         string `json:"name"`
	ChecksumUp   string `json:"checksum_up"`
	ChecksumDown string `json:"checksum_down"`
}

// CandleGroup is the candle row count and the sampled time range of one
// (exchange, inst_id, bar) group.
type CandleGroup struct {
	Exchange    string `json:"exchange"`
	InstID      string `json:"inst_id"`
	Bar         string `json:"bar"`
	Rows        int64  `json:"rows"`
	MinOpenTime string `json:"min_open_time"`
	MaxOpenTime string `json:"max_open_time"`
}

// StateCount is the row count of one collect_task state.
type StateCount struct {
	State string `json:"state"`
	Rows  int64  `json:"rows"`
}

// CursorRow is one backfill cursor position.
type CursorRow struct {
	InstID                string `json:"inst_id"`
	Bar                   string `json:"bar"`
	TaskID                int64  `json:"task_id"`
	LastConfirmedOpenTime string `json:"last_confirmed_open_time"`
}

// Snapshot is the reconciliation view of one database. It holds every item
// that docs/architecture/production-postgres-compose.md §7 asks a restore
// drill to compare.
type Snapshot struct {
	Database      string            `json:"database"`
	ServerVersion string            `json:"server_version"`
	DatabaseBytes int64             `json:"database_bytes"`
	Migrations    []MigrationRow    `json:"migrations"`
	CandleGroups  []CandleGroup     `json:"candle_groups"`
	CandleRows    int64             `json:"candle_rows"`
	TaskStates    []StateCount      `json:"task_states"`
	TaskRows      int64             `json:"task_rows"`
	Cursors       []CursorRow       `json:"cursors"`
	Digests       map[string]string `json:"digests"`
}

// Capture reads the reconciliation view of the connected database.
func Capture(ctx context.Context, conn *pgwire.Conn, database string) (Snapshot, error) {
	if err := migrate.Prepare(ctx, conn); err != nil {
		return Snapshot{}, err
	}
	if _, err := conn.Exec(ctx, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); err != nil {
		return Snapshot{}, err
	}
	defer conn.Exec(ctx, "ROLLBACK")
	present, err := queryScalar(ctx, conn, schemaPresentQuery)
	if err != nil {
		return Snapshot{}, fmt.Errorf("snapshot: %w", err)
	}
	if present != "t" {
		return Snapshot{}, fmt.Errorf("snapshot: the K1 schema is missing in %s; run `kline migrate up` first", database)
	}
	snapshot := Snapshot{Database: database, Digests: map[string]string{}}
	snapshot.ServerVersion, err = queryScalar(ctx, conn, serverVersionQuery)
	if err != nil {
		return Snapshot{}, fmt.Errorf("snapshot: %w", err)
	}
	size, err := queryScalar(ctx, conn, databaseSizeQuery)
	if err != nil {
		return Snapshot{}, fmt.Errorf("snapshot: %w", err)
	}
	snapshot.DatabaseBytes, err = strconv.ParseInt(size, 10, 64)
	if err != nil {
		return Snapshot{}, fmt.Errorf("snapshot: the database size %q is not a number", size)
	}
	snapshot.Migrations, err = captureMigrations(ctx, conn)
	if err != nil {
		return Snapshot{}, err
	}
	snapshot.CandleGroups, snapshot.CandleRows, err = captureCandleGroups(ctx, conn)
	if err != nil {
		return Snapshot{}, err
	}
	snapshot.TaskStates, snapshot.TaskRows, err = captureTaskStates(ctx, conn)
	if err != nil {
		return Snapshot{}, err
	}
	snapshot.Cursors, err = captureCursors(ctx, conn)
	if err != nil {
		return Snapshot{}, err
	}
	for _, name := range []string{"schema_migration", "candle", "collect_task", "backfill_cursor"} {
		result, err := conn.SimpleQuery(ctx, tableDigestQuery(name))
		if err != nil {
			return Snapshot{}, fmt.Errorf("snapshot: the %s digest failed: %w", name, err)
		}
		if len(result.Rows) != 1 {
			return Snapshot{}, fmt.Errorf("snapshot: the %s digest returned %d rows", name, len(result.Rows))
		}
		digest, _ := result.Value(0, 1)
		snapshot.Digests[name] = digest
	}
	return snapshot, nil
}

// captureMigrations reads the applied migration versions and their checksums.
func captureMigrations(ctx context.Context, conn *pgwire.Conn) ([]MigrationRow, error) {
	result, err := conn.SimpleQuery(ctx, migrationsQuery)
	if err != nil {
		return nil, fmt.Errorf("snapshot: the schema_migration read failed: %w", err)
	}
	rows := make([]MigrationRow, 0, len(result.Rows))
	for index := range result.Rows {
		versionText, _ := result.Value(index, 0)
		version, err := strconv.Atoi(versionText)
		if err != nil {
			return nil, fmt.Errorf("snapshot: the migration version %q is not a number", versionText)
		}
		name, _ := result.Value(index, 1)
		checksumUp, _ := result.Value(index, 2)
		checksumDown, _ := result.Value(index, 3)
		rows = append(rows, MigrationRow{
			Version:      version,
			Name:         name,
			ChecksumUp:   checksumUp,
			ChecksumDown: checksumDown,
		})
	}
	return rows, nil
}

// captureCandleGroups reads the candle row counts per group and the sampled
// time range of every group.
func captureCandleGroups(ctx context.Context, conn *pgwire.Conn) ([]CandleGroup, int64, error) {
	result, err := conn.SimpleQuery(ctx, candleGroupsQuery)
	if err != nil {
		return nil, 0, fmt.Errorf("snapshot: the candle group read failed: %w", err)
	}
	groups := make([]CandleGroup, 0, len(result.Rows))
	var total int64
	for index := range result.Rows {
		exchange, _ := result.Value(index, 0)
		instID, _ := result.Value(index, 1)
		bar, _ := result.Value(index, 2)
		rowsText, _ := result.Value(index, 3)
		rows, err := strconv.ParseInt(rowsText, 10, 64)
		if err != nil {
			return nil, 0, fmt.Errorf("snapshot: the candle row count %q is not a number", rowsText)
		}
		minOpenTime, _ := result.Value(index, 4)
		maxOpenTime, _ := result.Value(index, 5)
		groups = append(groups, CandleGroup{
			Exchange:    exchange,
			InstID:      instID,
			Bar:         bar,
			Rows:        rows,
			MinOpenTime: minOpenTime,
			MaxOpenTime: maxOpenTime,
		})
		total += rows
	}
	return groups, total, nil
}

// captureTaskStates reads the collect_task row count of every state.
func captureTaskStates(ctx context.Context, conn *pgwire.Conn) ([]StateCount, int64, error) {
	result, err := conn.SimpleQuery(ctx, taskStatesQuery)
	if err != nil {
		return nil, 0, fmt.Errorf("snapshot: the collect_task read failed: %w", err)
	}
	states := make([]StateCount, 0, len(result.Rows))
	var total int64
	for index := range result.Rows {
		state, _ := result.Value(index, 0)
		rowsText, _ := result.Value(index, 1)
		rows, err := strconv.ParseInt(rowsText, 10, 64)
		if err != nil {
			return nil, 0, fmt.Errorf("snapshot: the collect_task row count %q is not a number", rowsText)
		}
		states = append(states, StateCount{State: state, Rows: rows})
		total += rows
	}
	return states, total, nil
}

// captureCursors reads the backfill cursor positions.
func captureCursors(ctx context.Context, conn *pgwire.Conn) ([]CursorRow, error) {
	result, err := conn.SimpleQuery(ctx, cursorsQuery)
	if err != nil {
		return nil, fmt.Errorf("snapshot: the backfill_cursor read failed: %w", err)
	}
	rows := make([]CursorRow, 0, len(result.Rows))
	for index := range result.Rows {
		instID, _ := result.Value(index, 0)
		bar, _ := result.Value(index, 1)
		taskIDText, _ := result.Value(index, 2)
		taskID, err := strconv.ParseInt(taskIDText, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("snapshot: the backfill_cursor task id %q is not a number", taskIDText)
		}
		lastConfirmed, _ := result.Value(index, 3)
		rows = append(rows, CursorRow{
			InstID:                instID,
			Bar:                   bar,
			TaskID:                taskID,
			LastConfirmedOpenTime: lastConfirmed,
		})
	}
	return rows, nil
}

// PublicTableCount returns the number of tables in the public schema of the
// connected database. A restore target must be empty.
func PublicTableCount(ctx context.Context, conn *pgwire.Conn) (int64, error) {
	value, err := queryScalar(ctx, conn, publicTableQuery)
	if err != nil {
		return 0, fmt.Errorf("snapshot: %w", err)
	}
	count, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("snapshot: the table count %q is not a number", value)
	}
	return count, nil
}

// queryScalar runs a query that returns exactly one value.
func queryScalar(ctx context.Context, conn *pgwire.Conn, query string) (string, error) {
	result, err := conn.SimpleQuery(ctx, query)
	if err != nil {
		return "", err
	}
	if len(result.Rows) != 1 {
		return "", fmt.Errorf("the query returned %d rows", len(result.Rows))
	}
	value, _ := result.Value(0, 0)
	return value, nil
}
