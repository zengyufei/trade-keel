// Package itest drives the K1 migrate CLI and store semantics against a real
// PostgreSQL server. It is skipped unless TRADE_KEEL_IT_PG_HOST is set, so the
// default `go test ./...` stays hermetic.
package itest

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/migrate"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

type environment struct {
	host     string
	port     int
	user     string
	adminDB  string
	secret   string
	runID    string
	repoRoot string
}

func loadEnvironment(t *testing.T) environment {
	t.Helper()
	host := os.Getenv("TRADE_KEEL_IT_PG_HOST")
	if host == "" {
		t.Skip("set TRADE_KEEL_IT_PG_HOST to run the PostgreSQL integration scenarios")
	}
	port, err := strconv.Atoi(os.Getenv("TRADE_KEEL_IT_PG_PORT"))
	if err != nil || port < 1 {
		t.Fatalf("TRADE_KEEL_IT_PG_PORT must be a port number, got %q", os.Getenv("TRADE_KEEL_IT_PG_PORT"))
	}
	secret := os.Getenv("TRADE_KEEL_DB_PASSWORD")
	if secret == "" {
		t.Fatal("TRADE_KEEL_DB_PASSWORD must be set for the integration run")
	}
	user := os.Getenv("TRADE_KEEL_IT_PG_USER")
	if user == "" {
		user = "kline"
	}
	adminDB := os.Getenv("TRADE_KEEL_IT_PG_ADMIN_DB")
	if adminDB == "" {
		adminDB = "postgres"
	}
	runID := os.Getenv("TRADE_KEEL_IT_RUN_ID")
	if runID == "" {
		runID = strconv.FormatInt(time.Now().UnixNano()%1_000_000_000, 10)
	}
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	return environment{host: host, port: port, user: user, adminDB: adminDB, secret: secret, runID: runID, repoRoot: root}
}

func (e environment) connection(database string) pgwire.Config {
	return pgwire.Config{
		Host:           e.host,
		Port:           e.port,
		User:           e.user,
		Database:       database,
		Secret:         e.secret,
		SSLMode:        "disable",
		ConnectTimeout: 10 * time.Second,
	}
}

func connect(t *testing.T, cfg pgwire.Config) *pgwire.Conn {
	t.Helper()
	var (
		conn *pgwire.Conn
		err  error
	)
	// The container entrypoint restarts the server once during init, so a
	// connection can briefly race that restart.
	for attempt := 0; attempt < 5; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		conn, err = pgwire.Dial(ctx, cfg)
		cancel()
		if err == nil {
			break
		}
		time.Sleep(time.Second)
	}
	if err != nil {
		t.Fatalf("connect to %s:%d/%s: %v", cfg.Host, cfg.Port, cfg.Database, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := migrate.Prepare(ctx, conn); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func query(t *testing.T, conn *pgwire.Conn, sql string) *pgwire.Result {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	result, err := conn.SimpleQuery(ctx, sql)
	if err != nil {
		t.Fatalf("query %q: %v", sql, err)
	}
	return result
}

func execSQL(t *testing.T, conn *pgwire.Conn, sql string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	tag, err := conn.Exec(ctx, sql)
	if err != nil {
		t.Fatalf("exec %q: %v", sql, err)
	}
	return tag
}

func scalar(t *testing.T, conn *pgwire.Conn, sql string) string {
	t.Helper()
	result := query(t, conn, sql)
	if len(result.Rows) == 0 {
		t.Fatalf("query %q returned no rows", sql)
	}
	value, _ := result.Value(0, 0)
	return value
}

func tableExists(t *testing.T, conn *pgwire.Conn, name string) bool {
	t.Helper()
	return scalar(t, conn, "SELECT to_regclass('"+name+"') IS NOT NULL") == "t"
}

func columns(t *testing.T, conn *pgwire.Conn, table string) []string {
	t.Helper()
	result := query(t, conn, "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '"+table+"' ORDER BY ordinal_position")
	names := make([]string, 0, len(result.Rows))
	for index := range result.Rows {
		value, _ := result.Value(index, 0)
		names = append(names, value)
	}
	return names
}

func constraints(t *testing.T, conn *pgwire.Conn, table string) map[string]string {
	t.Helper()
	result := query(t, conn, "SELECT constraint_name, constraint_type FROM information_schema.table_constraints WHERE table_schema = 'public' AND table_name = '"+table+"'")
	found := map[string]string{}
	for index := range result.Rows {
		name, _ := result.Value(index, 0)
		kind, _ := result.Value(index, 1)
		found[name] = kind
	}
	return found
}

func constraintColumns(t *testing.T, conn *pgwire.Conn, table, constraint string) []string {
	t.Helper()
	result := query(t, conn, "SELECT a.attname FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid "+
		"JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey) "+
		"WHERE r.relname = '"+table+"' AND c.conname = '"+constraint+"' ORDER BY array_position(c.conkey, a.attnum)")
	names := make([]string, 0, len(result.Rows))
	for index := range result.Rows {
		value, _ := result.Value(index, 0)
		names = append(names, value)
	}
	return names
}

type cliResult struct {
	code   int
	stdout string
	stderr string
}

func (r cliResult) summary() string {
	return fmt.Sprintf("exit=%d stdout=%q stderr=%q", r.code, strings.TrimSpace(r.stdout), strings.TrimSpace(r.stderr))
}

func buildBinary(t *testing.T, root string) string {
	t.Helper()
	binary := filepath.Join(t.TempDir(), "kline")
	build := exec.Command("go", "build", "-o", binary, "./cmd/kline")
	build.Dir = root
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build kline: %v: %s", err, output)
	}
	return binary
}

func writeConfig(t *testing.T, env environment, database string) string {
	t.Helper()
	return writeConfigWithSSLMode(t, env, database, "disable")
}

func writeConfigWithSSLMode(t *testing.T, env environment, database, sslmode string) string {
	t.Helper()
	content := fmt.Sprintf(`{
  "version": 1,
  "service": {"name": "kline", "environment": "dev"},
  "logging": {"level": "info", "format": "text"},
  "shutdown_timeout_seconds": 2,
  "database": {"host": %q, "port": %d, "dbname": %q, "user": %q, "sslmode": %q}
}
`, env.host, env.port, database, env.user, sslmode)
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func runCLI(t *testing.T, binary, configPath string, args ...string) cliResult {
	t.Helper()
	command := exec.Command(binary, append(args, "--config", configPath)...)
	command.Env = append(os.Environ(), "TRADE_KEEL_DB_PASSWORD="+os.Getenv("TRADE_KEEL_DB_PASSWORD"))
	var stdout, stderr strings.Builder
	command.Stdout = &stdout
	command.Stderr = &stderr
	err := command.Run()
	code := 0
	if err != nil {
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) {
			t.Fatalf("run %v: %v", args, err)
		}
		code = exitErr.ExitCode()
	}
	result := cliResult{code: code, stdout: stdout.String(), stderr: stderr.String()}
	t.Logf("$ kline %s --config <test config>\n%s", strings.Join(args, " "), result.summary())
	return result
}

func requireCode(t *testing.T, result cliResult, want int, context string) {
	t.Helper()
	if result.code != want {
		t.Fatalf("%s: expected exit %d, got %s", context, want, result.summary())
	}
}

func requireContains(t *testing.T, text, needle, context string) {
	t.Helper()
	if !strings.Contains(text, needle) {
		t.Fatalf("%s: expected %q in %q", context, needle, text)
	}
}

func TestIntegration(t *testing.T) {
	env := loadEnvironment(t)
	admin := connect(t, env.connection(env.adminDB))
	database := "tk_test_" + env.runID
	execSQL(t, admin, "DROP DATABASE IF EXISTS "+database)
	execSQL(t, admin, "CREATE DATABASE "+database)
	t.Cleanup(func() { _, _ = admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+database+" WITH (FORCE)") })
	t.Logf("server=%s", scalar(t, admin, "SHOW server_version"))
	t.Logf("database=%s", database)

	binary := buildBinary(t, env.repoRoot)
	configPath := writeConfig(t, env, database)
	conn := connect(t, env.connection(database))
	migrations := migrate.Default()
	first := migrations[0]

	t.Run("empty_database_up", func(t *testing.T) {
		status := runCLI(t, binary, configPath, "migrate", "status")
		requireCode(t, status, 0, "status on empty database")
		requireContains(t, status.stdout, "schema_migration: absent", "status on empty database")
		requireContains(t, status.stdout, "current_version: 0", "status on empty database")
		requireContains(t, status.stdout, "pending: 1 (k1_schema_v1)", "status on empty database")

		up := runCLI(t, binary, configPath, "migrate", "up")
		requireCode(t, up, 0, "up on empty database")
		requireContains(t, up.stdout, "applied version 1 (k1_schema_v1)", "up on empty database")
		for _, table := range []string{"candle", "collect_task", "backfill_cursor", "schema_migration"} {
			if !tableExists(t, conn, table) {
				t.Fatalf("table %s missing after up", table)
			}
		}
		if got := scalar(t, conn, "SELECT count(*) FROM schema_migration"); got != "1" {
			t.Fatalf("schema_migration rows=%s, want 1", got)
		}
		recorded := query(t, conn, "SELECT version, name, checksum_up, checksum_down, applied_at IS NOT NULL FROM schema_migration")
		version, _ := recorded.Value(0, 0)
		name, _ := recorded.Value(0, 1)
		checksumUp, _ := recorded.Value(0, 2)
		checksumDown, _ := recorded.Value(0, 3)
		appliedAt, _ := recorded.Value(0, 4)
		if version != "1" || name != first.Name || checksumUp != first.ChecksumUp() || checksumDown != first.ChecksumDown() || appliedAt != "t" {
			t.Fatalf("schema_migration row=%v", recorded.Rows)
		}
	})

	t.Run("existing_database_up_is_noop", func(t *testing.T) {
		before := scalar(t, conn, "SELECT applied_at FROM schema_migration WHERE version = 1")
		up := runCLI(t, binary, configPath, "migrate", "up")
		requireCode(t, up, 0, "up on migrated database")
		requireContains(t, up.stdout, "already up to date", "up on migrated database")
		after := scalar(t, conn, "SELECT applied_at FROM schema_migration WHERE version = 1")
		if before != after {
			t.Fatalf("applied_at changed on a no-op up: %s -> %s", before, after)
		}
		if got := scalar(t, conn, "SELECT count(*) FROM schema_migration"); got != "1" {
			t.Fatalf("schema_migration rows=%s, want 1", got)
		}
	})

	t.Run("schema_shape", func(t *testing.T) {
		candleColumns := columns(t, conn, "candle")
		for _, want := range []string{"exchange", "inst_id", "bar", "open_time", "state", "revision", "open", "high", "low", "close", "volume", "quote_volume", "trade_count", "updated_at"} {
			if !contains(candleColumns, want) {
				t.Fatalf("candle is missing column %s: %v", want, candleColumns)
			}
		}
		if contains(candleColumns, "close_time") {
			t.Fatalf("candle must not store close_time: %v", candleColumns)
		}
		candleConstraints := constraints(t, conn, "candle")
		if candleConstraints["candle_key"] != "PRIMARY KEY" {
			t.Fatalf("candle_key constraint=%q", candleConstraints["candle_key"])
		}
		if got := strings.Join(constraintColumns(t, conn, "candle", "candle_key"), ","); got != "exchange,inst_id,bar,open_time" {
			t.Fatalf("candle_key columns=%s", got)
		}
		taskConstraints := constraints(t, conn, "collect_task")
		if taskConstraints["task_key"] != "UNIQUE" {
			t.Fatalf("task_key constraint=%q", taskConstraints["task_key"])
		}
		if got := strings.Join(constraintColumns(t, conn, "collect_task", "task_key"), ","); got != "exchange,category,inst_id,bar,range_start,range_end,task_type" {
			t.Fatalf("task_key columns=%s", got)
		}
		cursorConstraints := constraints(t, conn, "backfill_cursor")
		if cursorConstraints["backfill_cursor_key"] != "UNIQUE" {
			t.Fatalf("backfill_cursor_key constraint=%q", cursorConstraints["backfill_cursor_key"])
		}
		if got := strings.Join(constraintColumns(t, conn, "backfill_cursor", "backfill_cursor_key"), ","); got != "inst_id,bar,task_id" {
			t.Fatalf("backfill_cursor_key columns=%s", got)
		}
		migrationColumns := columns(t, conn, "schema_migration")
		if got := strings.Join(migrationColumns, ","); got != "version,name,checksum_up,checksum_down,applied_at" {
			t.Fatalf("schema_migration columns=%s", got)
		}
		for index, state := range []string{"provisional", "closed"} {
			openTime := fmt.Sprintf("2030-01-0%dT00:00:00Z", index+1)
			execSQL(t, conn, "INSERT INTO candle (exchange, inst_id, bar, open_time, state, revision, open, high, low, close, volume) VALUES "+
				"('okx','BTC-USDT-SWAP','1m','"+openTime+"','"+state+"',1,'1','1','1','1','1')")
		}
		_, err := conn.Exec(context.Background(), "INSERT INTO candle (exchange, inst_id, bar, open_time, state, revision, open, high, low, close, volume) VALUES "+
			"('okx','BTC-USDT-SWAP','1m','2030-01-03T00:00:00Z','settled',1,'1','1','1','1','1')")
		var pgErr *pgwire.Error
		if !errors.As(err, &pgErr) || pgErr.Code != "23514" {
			t.Fatalf("an unknown candle state must raise 23514, got %v", err)
		}
		_, err = conn.Exec(context.Background(), "INSERT INTO candle (exchange, inst_id, bar, open_time, state, revision, open, high, low, close, volume) VALUES "+
			"('okx','BTC-USDT-SWAP','1m','2030-01-04T00:00:00Z','closed',1,'1.5e3','1','1','1','1')")
		if !errors.As(err, &pgErr) || pgErr.Code != "23514" {
			t.Fatalf("a non-decimal OHLCV string must raise 23514, got %v", err)
		}
		execSQL(t, conn, "DELETE FROM candle")
	})

	t.Run("candle_noop_keeps_updated_at", func(t *testing.T) {
		candle := store.Candle{
			Exchange: "okx", InstID: "BTC-USDT-SWAP", Bar: "1m", OpenTime: "2026-01-01T00:00:00Z",
			State: "provisional", Revision: 1,
			Open: "100.5", High: "101.25", Low: "99.75", Close: "100.125", Volume: "12.34567891",
		}
		ctx := context.Background()
		applied, err := store.UpsertCandle(ctx, conn, candle)
		if err != nil || !applied {
			t.Fatalf("first upsert applied=%v err=%v", applied, err)
		}
		row, present, err := store.ReadCandle(ctx, conn, candle.Exchange, candle.InstID, candle.Bar, candle.OpenTime)
		if err != nil || !present {
			t.Fatalf("read candle present=%v err=%v", present, err)
		}
		if row.TradeCount != nil {
			t.Fatalf("trade_count must read back as NULL, got %v", *row.TradeCount)
		}
		if row.QuoteVolume != nil {
			t.Fatalf("missing quote_volume must stay NULL, got %v", *row.QuoteVolume)
		}
		if row.Open != "100.5" || row.High != "101.25" || row.Low != "99.75" || row.Close != "100.125" || row.Volume != "12.34567891" {
			t.Fatalf("decimal strings did not round-trip: %+v", row.Candle)
		}
		firstUpdatedAt := row.UpdatedAt

		time.Sleep(30 * time.Millisecond)
		if applied, err = store.UpsertCandle(ctx, conn, candle); err != nil || applied {
			t.Fatalf("equal revision must be a no-op: applied=%v err=%v", applied, err)
		}
		row, _, err = store.ReadCandle(ctx, conn, candle.Exchange, candle.InstID, candle.Bar, candle.OpenTime)
		if err != nil {
			t.Fatal(err)
		}
		if row.UpdatedAt != firstUpdatedAt {
			t.Fatalf("no-op write changed updated_at: %s -> %s", firstUpdatedAt, row.UpdatedAt)
		}

		time.Sleep(30 * time.Millisecond)
		higher := candle
		higher.Revision = 2
		higher.State = "closed"
		quote := "1234.5"
		higher.QuoteVolume = &quote
		if applied, err = store.UpsertCandle(ctx, conn, higher); err != nil || !applied {
			t.Fatalf("higher revision must apply: applied=%v err=%v", applied, err)
		}
		row, _, err = store.ReadCandle(ctx, conn, candle.Exchange, candle.InstID, candle.Bar, candle.OpenTime)
		if err != nil {
			t.Fatal(err)
		}
		if row.Revision != 2 || row.State != "closed" || row.QuoteVolume == nil || *row.QuoteVolume != "1234.5" {
			t.Fatalf("higher revision not stored: %+v", row)
		}
		if row.UpdatedAt == firstUpdatedAt {
			t.Fatalf("applied write must refresh updated_at, still %s", row.UpdatedAt)
		}
		if row.TradeCount != nil {
			t.Fatalf("trade_count must stay NULL, got %v", *row.TradeCount)
		}
		secondUpdatedAt := row.UpdatedAt

		time.Sleep(30 * time.Millisecond)
		lower := candle
		lower.Revision = 1
		lower.State = "closed"
		if applied, err = store.UpsertCandle(ctx, conn, lower); err != nil || applied {
			t.Fatalf("lower revision must be a no-op: applied=%v err=%v", applied, err)
		}
		row, _, err = store.ReadCandle(ctx, conn, candle.Exchange, candle.InstID, candle.Bar, candle.OpenTime)
		if err != nil {
			t.Fatal(err)
		}
		if row.Revision != 2 || row.UpdatedAt != secondUpdatedAt {
			t.Fatalf("lower revision changed the row: revision=%d updated_at=%s", row.Revision, row.UpdatedAt)
		}

		regress := higher
		regress.Revision = 3
		regress.State = "provisional"
		if applied, err = store.UpsertCandle(ctx, conn, regress); err != nil || applied {
			t.Fatalf("closed row must not regress to provisional: applied=%v err=%v", applied, err)
		}

		_, err = conn.Exec(ctx, "INSERT INTO candle (exchange, inst_id, bar, open_time, state, revision, open, high, low, close, volume) VALUES "+
			"('okx','BTC-USDT-SWAP','1m','2026-01-01T00:00:00Z','closed',9,'1','1','1','1','1')")
		var pgErr *pgwire.Error
		if !errors.As(err, &pgErr) || pgErr.Code != "23505" {
			t.Fatalf("duplicate candle_key must raise 23505, got %v", err)
		}
		if got := scalar(t, conn, "SELECT count(*) FROM candle"); got != "1" {
			t.Fatalf("candle rows=%s, want 1", got)
		}
	})

	t.Run("task_key_is_idempotent", func(t *testing.T) {
		ctx := context.Background()
		task := store.Task{
			Exchange: "okx", Category: "swap", InstID: "BTC-USDT-SWAP", Bar: "1m",
			RangeStart: "2026-01-01T00:00:00Z", RangeEnd: "2026-01-02T00:00:00Z",
			TaskType: "backfill", MaxAttempts: 3, Priority: 5,
		}
		created, wasCreated, err := store.SubmitTask(ctx, conn, task)
		if err != nil || !wasCreated {
			t.Fatalf("first submit created=%v err=%v", wasCreated, err)
		}
		again, wasCreated, err := store.SubmitTask(ctx, conn, task)
		if err != nil || wasCreated {
			t.Fatalf("duplicate submit created=%v err=%v", wasCreated, err)
		}
		if again.ID != created.ID || again.State != "pending" || again.Attempt != 0 {
			t.Fatalf("duplicate submit returned %+v, want the existing row %+v", again, created)
		}
		if got := scalar(t, conn, "SELECT count(*) FROM collect_task"); got != "1" {
			t.Fatalf("collect_task rows=%s, want 1", got)
		}
		retried, err := store.RetryTask(ctx, conn, task)
		if err != nil {
			t.Fatal(err)
		}
		if retried.ID != created.ID || retried.Attempt != 1 || retried.State != "running" {
			t.Fatalf("retry reused the wrong row: %+v", retried)
		}
		if got := scalar(t, conn, "SELECT count(*) FROM collect_task"); got != "1" {
			t.Fatalf("retry created a new row: count=%s", got)
		}
		other := task
		other.RangeEnd = "2026-01-03T00:00:00Z"
		if _, wasCreated, err = store.SubmitTask(ctx, conn, other); err != nil || !wasCreated {
			t.Fatalf("a different range must create a new row: created=%v err=%v", wasCreated, err)
		}
		if got := scalar(t, conn, "SELECT count(*) FROM collect_task"); got != "2" {
			t.Fatalf("collect_task rows=%s, want 2", got)
		}
	})

	t.Run("cursor_resumes_and_never_rewinds", func(t *testing.T) {
		ctx := context.Background()
		task := store.Task{
			Exchange: "okx", Category: "swap", InstID: "BTC-USDT-SWAP", Bar: "1m",
			RangeStart: "2026-02-01T00:00:00Z", RangeEnd: "2026-02-02T00:00:00Z",
			TaskType: "backfill", MaxAttempts: 2, Priority: 1,
		}
		row, _, err := store.SubmitTask(ctx, conn, task)
		if err != nil {
			t.Fatal(err)
		}
		advanced, err := store.AdvanceCursor(ctx, conn, task.InstID, task.Bar, row.ID, "2026-02-01T12:00:00Z")
		if err != nil || advanced == "" {
			t.Fatalf("advance cursor value=%q err=%v", advanced, err)
		}
		older, err := store.AdvanceCursor(ctx, conn, task.InstID, task.Bar, row.ID, "2026-02-01T06:00:00Z")
		if err != nil {
			t.Fatal(err)
		}
		if older != advanced {
			t.Fatalf("cursor rewound: %s -> %s", advanced, older)
		}
		newer, err := store.AdvanceCursor(ctx, conn, task.InstID, task.Bar, row.ID, "2026-02-01T18:00:00Z")
		if err != nil || newer == advanced {
			t.Fatalf("cursor did not advance: %s -> %s (err=%v)", advanced, newer, err)
		}

		// A restart opens a new session; the cursor must still be there.
		restarted := connect(t, env.connection(database))
		stored, present, err := store.ReadCursor(ctx, restarted, task.InstID, task.Bar, row.ID)
		if err != nil || !present || stored != newer {
			t.Fatalf("cursor after restart present=%v value=%q want=%q err=%v", present, stored, newer, err)
		}
		_, err = restarted.Exec(ctx, "INSERT INTO backfill_cursor (inst_id, bar, task_id) VALUES ('BTC-USDT-SWAP','1m',"+strconv.FormatInt(row.ID, 10)+")")
		var pgErr *pgwire.Error
		if !errors.As(err, &pgErr) || pgErr.Code != "23505" {
			t.Fatalf("duplicate cursor key must raise 23505, got %v", err)
		}
	})

	t.Run("down_with_data_requires_force", func(t *testing.T) {
		before := scalar(t, conn, "SELECT count(*) FROM candle")
		down := runCLI(t, binary, configPath, "migrate", "down")
		requireCode(t, down, 1, "down with data and no --force")
		requireContains(t, down.stdout, "down plan: version 1 (k1_schema_v1)", "down plan")
		requireContains(t, down.stdout, "drop table candle (rows="+before+")", "down plan row counts")
		requireContains(t, down.stdout, "drop table collect_task (rows=", "down plan row counts")
		requireContains(t, down.stdout, "drop table backfill_cursor (rows=", "down plan row counts")
		requireContains(t, down.stderr, "--force", "down refusal")
		if !tableExists(t, conn, "candle") {
			t.Fatal("refused down must not drop candle")
		}
		if got := scalar(t, conn, "SELECT count(*) FROM candle"); got != before {
			t.Fatalf("candle rows changed on a refused down: %s -> %s", before, got)
		}
	})

	t.Run("down_force_then_status_reports_base", func(t *testing.T) {
		down := runCLI(t, binary, configPath, "migrate", "down", "--force")
		requireCode(t, down, 0, "down with --force")
		requireContains(t, down.stdout, "reverted version 1 (k1_schema_v1)", "down with --force")
		for _, table := range []string{"candle", "collect_task", "backfill_cursor"} {
			if tableExists(t, conn, table) {
				t.Fatalf("table %s survived a forced down", table)
			}
		}
		if !tableExists(t, conn, "schema_migration") {
			t.Fatal("schema_migration must survive a full down")
		}
		status := runCLI(t, binary, configPath, "migrate", "status")
		requireCode(t, status, 0, "status at base")
		requireContains(t, status.stdout, "schema_migration: present", "status at base")
		requireContains(t, status.stdout, "current_version: 0", "status at base")
		requireContains(t, status.stdout, "applied: none", "status at base")
		above := runCLI(t, binary, configPath, "migrate", "down", "--to", "1")
		requireCode(t, above, 2, "down --to above the applied version")
		requireContains(t, above.stderr, "above the applied version", "down --to above the applied version")
		if !tableExists(t, conn, "schema_migration") {
			t.Fatal("an out-of-range --to must not change anything")
		}
		again := runCLI(t, binary, configPath, "migrate", "down")
		requireCode(t, again, 0, "down at base")
		requireContains(t, again.stdout, "already at base", "down at base")
	})

	t.Run("up_down_up_cycle", func(t *testing.T) {
		up := runCLI(t, binary, configPath, "migrate", "up")
		requireCode(t, up, 0, "up after full down")
		requireContains(t, up.stdout, "applied version 1 (k1_schema_v1)", "up after full down")
		status := runCLI(t, binary, configPath, "migrate", "status")
		requireCode(t, status, 0, "status after re-up")
		requireContains(t, status.stdout, "current_version: 1", "status after re-up")
		down := runCLI(t, binary, configPath, "migrate", "down")
		requireCode(t, down, 0, "down on empty tables needs no --force")
		requireContains(t, down.stdout, "drop table candle (rows=0)", "down on empty tables")
		up = runCLI(t, binary, configPath, "migrate", "up")
		requireCode(t, up, 0, "up after second down")
	})

	t.Run("down_to_target_bounds", func(t *testing.T) {
		same := runCLI(t, binary, configPath, "migrate", "down", "--to", "1")
		requireCode(t, same, 0, "down --to the applied version")
		requireContains(t, same.stdout, "already at version 1", "down --to the applied version")
		unknown := runCLI(t, binary, configPath, "migrate", "down", "--to", "9")
		requireCode(t, unknown, 2, "down --to an unknown version")
		if !tableExists(t, conn, "candle") {
			t.Fatal("an invalid --to must not change anything")
		}
	})

	t.Run("checksum_drift_is_hard_failure", func(t *testing.T) {
		original := scalar(t, conn, "SELECT checksum_up FROM schema_migration WHERE version = 1")
		execSQL(t, conn, "UPDATE schema_migration SET checksum_up = '0000000000000000000000000000000000000000000000000000000000000000' WHERE version = 1")
		status := runCLI(t, binary, configPath, "migrate", "status")
		requireCode(t, status, 1, "status with drift")
		requireContains(t, status.stderr, "checksum drift", "status with drift")
		requireContains(t, status.stdout, "current_version: 1", "status with drift still reports")
		up := runCLI(t, binary, configPath, "migrate", "up")
		requireCode(t, up, 1, "up with drift")
		requireContains(t, up.stderr, "checksum drift", "up with drift")
		down := runCLI(t, binary, configPath, "migrate", "down", "--force")
		requireCode(t, down, 1, "down with drift")
		requireContains(t, down.stderr, "checksum drift", "down with drift")
		if !tableExists(t, conn, "candle") {
			t.Fatal("drift must not change the schema")
		}
		execSQL(t, conn, "UPDATE schema_migration SET checksum_up = '"+original+"' WHERE version = 1")
		recovered := runCLI(t, binary, configPath, "migrate", "status")
		requireCode(t, recovered, 0, "status after restoring the checksum")
	})

	t.Run("advisory_lock_timeout", func(t *testing.T) {
		holder := connect(t, env.connection(database))
		ctx := context.Background()
		if _, err := holder.Exec(ctx, fmt.Sprintf("SELECT pg_advisory_lock(%d)", int64(0x4B3100150001))); err != nil {
			t.Fatal(err)
		}
		defer func() { _, _ = holder.Exec(ctx, fmt.Sprintf("SELECT pg_advisory_unlock(%d)", int64(0x4B3100150001))) }()
		started := time.Now()
		up := runCLI(t, binary, configPath, "migrate", "up")
		requireCode(t, up, 1, "up while another session holds the advisory lock")
		requireContains(t, up.stderr, "advisory lock", "lock timeout message")
		t.Logf("lock wait took %s", time.Since(started).Round(time.Second))
	})

	t.Run("failure_injection_rolls_back", func(t *testing.T) {
		failing := "tk_test_" + env.runID + "_fail"
		execSQL(t, admin, "DROP DATABASE IF EXISTS "+failing)
		execSQL(t, admin, "CREATE DATABASE "+failing)
		t.Cleanup(func() { _, _ = admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+failing+" WITH (FORCE)") })
		failingConn := connect(t, env.connection(failing))
		failingConfig := writeConfig(t, env, failing)
		execSQL(t, failingConn, "CREATE TABLE backfill_cursor (blocker text NOT NULL)")

		up := runCLI(t, binary, failingConfig, "migrate", "up")
		requireCode(t, up, 1, "up with a conflicting object")
		requireContains(t, up.stderr, "apply version 1", "failure message names the version")
		for _, table := range []string{"candle", "collect_task"} {
			if tableExists(t, failingConn, table) {
				t.Fatalf("%s survived a failed migration: the transaction must roll back", table)
			}
		}
		if !tableExists(t, failingConn, "backfill_cursor") {
			t.Fatal("the pre-existing conflicting table must be untouched")
		}
		if got := columns(t, failingConn, "backfill_cursor"); strings.Join(got, ",") != "blocker" {
			t.Fatalf("pre-existing table was modified: %v", got)
		}
		if tableExists(t, failingConn, "schema_migration") {
			if got := scalar(t, failingConn, "SELECT count(*) FROM schema_migration"); got != "0" {
				t.Fatalf("schema_migration rows=%s after a failed up, want 0", got)
			}
		}
		status := runCLI(t, binary, failingConfig, "migrate", "status")
		requireCode(t, status, 0, "status after a failed up")
		requireContains(t, status.stdout, "current_version: 0", "status after a failed up")
	})

	t.Run("concurrent_up_is_serialized", func(t *testing.T) {
		concurrent := "tk_test_" + env.runID + "_conc"
		execSQL(t, admin, "DROP DATABASE IF EXISTS "+concurrent)
		execSQL(t, admin, "CREATE DATABASE "+concurrent)
		t.Cleanup(func() { _, _ = admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+concurrent+" WITH (FORCE)") })
		concurrentConfig := writeConfig(t, env, concurrent)

		type outcome struct {
			result cliResult
			err    error
		}
		results := make([]outcome, 2)
		var wait sync.WaitGroup
		for index := range results {
			wait.Add(1)
			go func(slot int) {
				defer wait.Done()
				command := exec.Command(binary, "migrate", "up", "--config", concurrentConfig)
				command.Env = append(os.Environ(), "TRADE_KEEL_DB_PASSWORD="+env.secret)
				var stdout, stderr strings.Builder
				command.Stdout = &stdout
				command.Stderr = &stderr
				err := command.Run()
				code := 0
				if err != nil {
					var exitErr *exec.ExitError
					if errors.As(err, &exitErr) {
						code = exitErr.ExitCode()
					} else {
						results[slot] = outcome{err: err}
						return
					}
				}
				results[slot] = outcome{result: cliResult{code: code, stdout: stdout.String(), stderr: stderr.String()}}
			}(index)
		}
		wait.Wait()
		applied, upToDate := 0, 0
		for index, item := range results {
			if item.err != nil {
				t.Fatalf("concurrent run %d failed to start: %v", index, item.err)
			}
			t.Logf("concurrent run %d: %s", index, item.result.summary())
			if item.result.code != 0 {
				t.Fatalf("concurrent run %d exited %d", index, item.result.code)
			}
			if strings.Contains(item.result.stdout, "applied version 1") {
				applied++
			}
			if strings.Contains(item.result.stdout, "already up to date") {
				upToDate++
			}
		}
		if applied != 1 || upToDate != 1 {
			t.Fatalf("expected one applied and one already-up-to-date run, got applied=%d upToDate=%d", applied, upToDate)
		}
		concurrentConn := connect(t, env.connection(concurrent))
		if got := scalar(t, concurrentConn, "SELECT count(*) FROM schema_migration"); got != "1" {
			t.Fatalf("schema_migration rows=%s after concurrent up, want 1", got)
		}
	})

	t.Run("tls_require_with_scram", func(t *testing.T) {
		tlsDatabase := "tk_test_" + env.runID + "_tls"
		execSQL(t, admin, "DROP DATABASE IF EXISTS "+tlsDatabase)
		execSQL(t, admin, "CREATE DATABASE "+tlsDatabase)
		t.Cleanup(func() {
			_, _ = admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+tlsDatabase+" WITH (FORCE)")
		})
		tlsConfigPath := writeConfigWithSSLMode(t, env, tlsDatabase, "require")

		up := runCLI(t, binary, tlsConfigPath, "migrate", "up")
		requireCode(t, up, 0, "up over sslmode=require")
		requireContains(t, up.stdout, "applied version 1 (k1_schema_v1)", "up over sslmode=require")
		status := runCLI(t, binary, tlsConfigPath, "migrate", "status")
		requireCode(t, status, 0, "status over sslmode=require")
		requireContains(t, status.stdout, "current_version: 1", "status over sslmode=require")

		settings := env.connection(tlsDatabase)
		settings.SSLMode = "require"
		tlsConn := connect(t, settings)
		negotiated := query(t, tlsConn, "SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid()")
		inUse, _ := negotiated.Value(0, 0)
		tlsVersion, _ := negotiated.Value(0, 1)
		cipher, _ := negotiated.Value(0, 2)
		t.Logf("tls session: ssl=%s version=%s cipher=%s", inUse, tlsVersion, cipher)
		if inUse != "t" || tlsVersion == "" || cipher == "" {
			t.Fatalf("expected a TLS session, got ssl=%q version=%q cipher=%q", inUse, tlsVersion, cipher)
		}
		if !strings.HasPrefix(tlsVersion, "TLSv1.") {
			t.Fatalf("unexpected TLS version %q", tlsVersion)
		}

		// The connection comes from the container bridge, so the catch-all host
		// rule is the one that applies; loopback trust rules must not cover it.
		loopback := scalar(t, tlsConn, "SELECT inet_client_addr() << '127.0.0.0/8'::inet")
		if loopback != "f" {
			t.Fatalf("expected a non-loopback client address, got loopback=%s", loopback)
		}
		catchAll := scalar(t, tlsConn, "SELECT auth_method FROM pg_hba_file_rules WHERE type IN ('host', 'hostssl') AND address = 'all' AND auth_method IS NOT NULL ORDER BY line_number DESC LIMIT 1")
		trustCatchAll := scalar(t, tlsConn, "SELECT count(*) FROM pg_hba_file_rules WHERE type IN ('host', 'hostssl') AND address = 'all' AND auth_method = 'trust'")
		t.Logf("client is non-loopback; catch-all host auth_method=%s; catch-all trust rules=%s", catchAll, trustCatchAll)
		if catchAll != "scram-sha-256" || trustCatchAll != "0" {
			t.Fatalf("expected the catch-all host rule to enforce SCRAM-SHA-256, got auth_method=%q trust_rules=%s", catchAll, trustCatchAll)
		}
		if got := scalar(t, tlsConn, "SELECT count(*) FROM schema_migration"); got != "1" {
			t.Fatalf("schema_migration rows=%s over TLS, want 1", got)
		}

		// Negative control: the same TLS endpoint must reject a wrong secret,
		// which proves authentication really ran over the encrypted channel.
		wrong := settings
		wrong.Secret = "not-the-database-secret"
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_, err := pgwire.Dial(ctx, wrong)
		var pgErr *pgwire.Error
		if !errors.As(err, &pgErr) || pgErr.Code != "28P01" {
			t.Fatalf("expected SQLSTATE 28P01 for a wrong secret over TLS, got %v", err)
		}
		t.Logf("wrong secret over TLS rejected: %s", pgErr.Code)
	})
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}
