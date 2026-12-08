//go:build drill_integration

// Package drilltest drives the K1 backup and restore drill against two real,
// disposable PostgreSQL instances: a source and an explicitly labelled
// independent restore target. The drill_integration tag keeps the default
// `go test ./...` hermetic. The
// database-free reconciliation logic is unit-tested in internal/drill.
package drilltest

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
	"github.com/zengyufei/trade-keel/services/kline/internal/drill"
	"github.com/zengyufei/trade-keel/services/kline/internal/migrate"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

// environment is one drill test environment.
type environment struct {
	sourceHost      string
	sourcePort      int
	targetHost      string
	targetPort      int
	user            string
	adminDB         string
	secret          string
	key             string
	sourceContainer string
	targetContainer string
	runID           string
}

// loadEnvironment reads the drill environment.
func loadEnvironment(t *testing.T) environment {
	t.Helper()
	sourceHost := os.Getenv("TRADE_KEEL_DRILL_IT_SOURCE_HOST")
	if sourceHost == "" {
		t.Fatal("set TRADE_KEEL_DRILL_IT_SOURCE_HOST to run the backup and restore drill")
	}
	env := environment{
		sourceHost:      sourceHost,
		targetHost:      os.Getenv("TRADE_KEEL_DRILL_IT_TARGET_HOST"),
		user:            os.Getenv("TRADE_KEEL_IT_PG_USER"),
		adminDB:         os.Getenv("TRADE_KEEL_IT_PG_ADMIN_DB"),
		secret:          os.Getenv("TRADE_KEEL_DB_PASSWORD"),
		key:             os.Getenv("TRADE_KEEL_BACKUP_KEY"),
		sourceContainer: os.Getenv("TRADE_KEEL_DRILL_IT_SOURCE_CONTAINER"),
		targetContainer: os.Getenv("TRADE_KEEL_DRILL_IT_TARGET_CONTAINER"),
		runID:           os.Getenv("TRADE_KEEL_IT_RUN_ID"),
	}
	if env.targetHost == "" {
		t.Fatal("TRADE_KEEL_DRILL_IT_TARGET_HOST must be set")
	}
	if env.secret == "" {
		t.Fatal("TRADE_KEEL_DB_PASSWORD must be set")
	}
	if env.key == "" {
		t.Fatal("TRADE_KEEL_BACKUP_KEY must be set")
	}
	if env.sourceContainer == "" || env.targetContainer == "" {
		t.Fatal("TRADE_KEEL_DRILL_IT_SOURCE_CONTAINER and TRADE_KEEL_DRILL_IT_TARGET_CONTAINER must be set")
	}
	if env.user == "" {
		env.user = "kline"
	}
	if env.adminDB == "" {
		env.adminDB = "postgres"
	}
	if env.runID == "" {
		env.runID = strconv.FormatInt(time.Now().UnixNano()%1_000_000_000, 10)
	}
	if !regexp.MustCompile(`^[a-z0-9_]{1,16}$`).MatchString(env.runID) {
		t.Fatal("invalid integration run ID")
	}
	if env.sourceHost != "127.0.0.1" || env.targetHost != "127.0.0.1" || env.sourceContainer == env.targetContainer {
		t.Fatal("integration requires two disposable loopback containers")
	}
	env.sourcePort = mustPort(t, "TRADE_KEEL_DRILL_IT_SOURCE_PORT")
	env.targetPort = mustPort(t, "TRADE_KEEL_DRILL_IT_TARGET_PORT")
	if _, err := exec.LookPath("docker"); err != nil {
		t.Fatalf("the drill needs the docker command: %v", err)
	}
	return env
}

// mustPort reads a required port.
func mustPort(t *testing.T, name string) int {
	t.Helper()
	value := os.Getenv(name)
	port, err := strconv.Atoi(value)
	if err != nil || port < 1 {
		t.Fatalf("%s must be a port number, got %q", name, value)
	}
	return port
}

// databaseConfig builds the connection section of one database.
func databaseConfig(env environment, host string, port int, name string) config.Database {
	return config.Database{Host: host, Port: port, DBName: name, User: env.user, SSLMode: "disable"}
}

// connect opens one connection.
func connect(t *testing.T, database config.Database, secret string) *pgwire.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	conn, err := pgwire.Dial(ctx, pgwire.Config{
		Host:           database.Host,
		Port:           database.Port,
		User:           database.User,
		Database:       database.DBName,
		Secret:         secret,
		SSLMode:        database.SSLMode,
		ConnectTimeout: 15 * time.Second,
	})
	if err != nil {
		t.Fatalf("connect to %s: %v", database.DBName, err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// createDatabase creates one disposable database on the given instance.
func createDatabase(t *testing.T, env environment, host string, port int, name string) {
	t.Helper()
	admin := connect(t, databaseConfig(env, host, port, env.adminDB), env.secret)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cleanupCancel()
		_, _ = admin.Exec(cleanupCtx, "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)")
	})
}

// migrateUp applies the K1 schema to one database.
func migrateUp(t *testing.T, database config.Database, secret string) {
	t.Helper()
	conn := connect(t, database, secret)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if err := migrate.Prepare(ctx, conn); err != nil {
		t.Fatalf("prepare the migration session: %v", err)
	}
	runner := migrate.New(conn, migrate.Default(), migrate.Options{})
	if err := runner.Up(ctx); err != nil {
		t.Fatalf("migrate up: %v", err)
	}
}

// seedSample writes the synthetic drill sample.
func seedSample(t *testing.T, database config.Database, secret string, candles int) drill.SampleSummary {
	t.Helper()
	conn := connect(t, database, secret)
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	summary, err := drill.SeedSample(ctx, conn, candles)
	if err != nil {
		t.Fatalf("seed the sample: %v", err)
	}
	return summary
}

// captureSnapshot reads the reconciliation view of one database.
func captureSnapshot(t *testing.T, database config.Database, secret string) drill.Snapshot {
	t.Helper()
	conn := connect(t, database, secret)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	snapshot, err := drill.Capture(ctx, conn, database.DBName)
	if err != nil {
		t.Fatalf("capture %s: %v", database.DBName, err)
	}
	return snapshot
}

// drillOptions builds one drill against the two containers.
func drillOptions(t *testing.T, env environment, source, target config.Database, artifactDir string, restoreProgram string, restoreArgs []string) drill.Options {
	t.Helper()
	key, err := drill.ParseKeyMaterial(env.key)
	if err != nil {
		t.Fatalf("parse the backup key: %v", err)
	}
	return drill.Options{
		Source:      source,
		Target:      target,
		Secret:      env.secret,
		Key:         key,
		KeyLabel:    "k1-drill-itest-" + env.runID,
		ArtifactDir: artifactDir,
		Dump:        drill.ToolSpec{Program: "docker", Args: []string{"exec", "-i", env.sourceContainer, "pg_dump"}, Connect: drill.ConnectSocket},
		Restore:     drill.ToolSpec{Program: restoreProgram, Args: restoreArgs, Connect: drill.ConnectSocket},
		Redactor:    drill.NewRedactor(env.secret, env.key),
	}
}

// artifacts lists the artifact files in a directory.
func artifacts(t *testing.T, directory string) []string {
	t.Helper()
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatalf("read the artifact directory: %v", err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			names = append(names, filepath.Join(directory, entry.Name()))
		}
	}
	if len(names) == 0 {
		t.Fatal("the drill wrote no artifact")
	}
	return names
}

// TestDrillIntegration runs the full drill against two real instances.
func TestDrillIntegration(t *testing.T) {
	env := loadEnvironment(t)
	ctx := context.Background()
	source := databaseConfig(env, env.sourceHost, env.sourcePort, "tk_test_"+env.runID+"_drill_source")
	target := databaseConfig(env, env.targetHost, env.targetPort, "tk_test_"+env.runID+"_drill_restore_target")
	createDatabase(t, env, env.sourceHost, env.sourcePort, source.DBName)
	createDatabase(t, env, env.targetHost, env.targetPort, target.DBName)
	migrateUp(t, source, env.secret)
	summary := seedSample(t, source, env.secret, 24)
	if summary.CandleRows == 0 || summary.TaskRows != 5 || summary.CursorRows != 4 {
		t.Fatalf("unexpected sample summary: %+v", summary)
	}
	before := captureSnapshot(t, source, env.secret)

	artifactDir := t.TempDir()
	report, err := drill.Run(ctx, drillOptions(t, env, source, target, artifactDir, "docker", []string{"exec", "-i", env.targetContainer, "pg_restore"}))
	if err != nil {
		t.Fatalf("the drill failed: %v: %v", err, report.Failures)
	}
	if report.Verdict != drill.VerdictPass {
		t.Fatalf("verdict = %q, want %q: %v", report.Verdict, drill.VerdictPass, report.Failures)
	}
	if !report.Checksum.Verified {
		t.Fatal("the artifact checksum was not verified before the restore")
	}
	if !report.Reconciliation.Consistent() || !report.SourceUnchanged.Consistent() {
		t.Fatalf("reconciliation = %s, source unchanged = %s", report.Reconciliation.Summary(), report.SourceUnchanged.Summary())
	}
	if report.Source.CandleRows != summary.CandleRows {
		t.Fatalf("source candle rows = %d, want %d", report.Source.CandleRows, summary.CandleRows)
	}
	if report.Target.Database != target.DBName {
		t.Fatalf("target database = %q, want %q", report.Target.Database, target.DBName)
	}
	if report.Restore.PlaintextBytes != report.Backup.PlaintextBytes {
		t.Fatalf("restored plaintext bytes = %d, want %d", report.Restore.PlaintextBytes, report.Backup.PlaintextBytes)
	}
	if report.Backup.ArtifactBytes == 0 || report.Backup.PlaintextBytes == 0 {
		t.Fatal("the backup recorded no data volume")
	}
	if len(report.NotVerified) == 0 {
		t.Fatal("the report must state what it did not verify")
	}

	// The artifact must be ciphertext, and the manifest must describe it.
	names := artifacts(t, artifactDir)
	var artifactPath string
	for _, name := range names {
		if strings.HasSuffix(name, drill.ArtifactSuffix) {
			artifactPath = name
		}
	}
	if artifactPath == "" {
		t.Fatalf("no encrypted artifact was written: %v", names)
	}
	contents, err := os.ReadFile(artifactPath)
	if err != nil {
		t.Fatalf("read the artifact: %v", err)
	}
	for _, marker := range []string{"PostgreSQL database dump", "CREATE TABLE", "COPY public.candle"} {
		if bytes.Contains(contents, []byte(marker)) {
			t.Fatalf("the artifact carries the plaintext marker %q", marker)
		}
	}
	manifestPath := filepath.Join(artifactDir, drill.ManifestName)
	manifestBytes, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("read the manifest: %v", err)
	}
	if strings.Contains(string(manifestBytes), env.secret) || strings.Contains(string(manifestBytes), env.key) {
		t.Fatal("the manifest carries a secret")
	}
	var recorded struct {
		ArtifactSHA256 string `json:"artifact_sha256"`
		SourceDatabase string `json:"source_database"`
	}
	if err := json.Unmarshal(manifestBytes, &recorded); err != nil {
		t.Fatalf("parse the manifest: %v", err)
	}
	if recorded.ArtifactSHA256 != report.Backup.ArtifactSHA256 || recorded.SourceDatabase != source.DBName {
		t.Fatalf("the manifest does not describe the run: %+v", recorded)
	}

	// The test keeps its own before/after snapshots, so the source-unchanged
	// claim does not rest only on the tool's own comparison.
	after := captureSnapshot(t, source, env.secret)
	if diff := drill.Compare(before, after); !diff.Consistent() {
		t.Fatalf("the source changed during the drill: %s", diff.Summary())
	}
	restored := captureSnapshot(t, target, env.secret)
	if diff := drill.Compare(after, restored); !diff.Consistent() {
		t.Fatalf("an independent reconciliation found a difference: %s", diff.Summary())
	}
}

// TestDrillFailsWhenTheRestoreFails proves a restore failure is a failed
// drill, never a partial pass.
func TestDrillFailsWhenTheRestoreFails(t *testing.T) {
	env := loadEnvironment(t)
	ctx := context.Background()
	source := databaseConfig(env, env.sourceHost, env.sourcePort, "tk_test_"+env.runID+"_fail_source")
	target := databaseConfig(env, env.targetHost, env.targetPort, "tk_test_"+env.runID+"_fail_restore_target")
	createDatabase(t, env, env.sourceHost, env.sourcePort, source.DBName)
	createDatabase(t, env, env.targetHost, env.targetPort, target.DBName)
	migrateUp(t, source, env.secret)
	seedSample(t, source, env.secret, 4)
	report, err := drill.Run(ctx, drillOptions(t, env, source, target, t.TempDir(), "sh", []string{"-c", "exit 3"}))
	if err == nil {
		t.Fatal("a failed restore was reported as a successful drill")
	}
	if report.Verdict != drill.VerdictFail {
		t.Fatalf("verdict = %q, want %q", report.Verdict, drill.VerdictFail)
	}
	if len(report.Failures) == 0 || !strings.Contains(report.Failures[0], "restore failed") {
		t.Fatalf("the report does not name the restore failure: %v", report.Failures)
	}
}

// TestDrillRefusesANonEmptyTarget proves the drill never merges into a target
// that already holds tables.
func TestDrillRefusesANonEmptyTarget(t *testing.T) {
	env := loadEnvironment(t)
	ctx := context.Background()
	source := databaseConfig(env, env.sourceHost, env.sourcePort, "tk_test_"+env.runID+"_nonempty_source")
	target := databaseConfig(env, env.targetHost, env.targetPort, "tk_test_"+env.runID+"_nonempty_restore_target")
	createDatabase(t, env, env.sourceHost, env.sourcePort, source.DBName)
	createDatabase(t, env, env.targetHost, env.targetPort, target.DBName)
	migrateUp(t, source, env.secret)
	seedSample(t, source, env.secret, 4)
	migrateUp(t, target, env.secret)
	report, err := drill.Run(ctx, drillOptions(t, env, source, target, t.TempDir(), "docker", []string{"exec", "-i", env.targetContainer, "pg_restore"}))
	if err == nil {
		t.Fatal("a non-empty restore target was accepted")
	}
	if report.Verdict != drill.VerdictFail || !strings.Contains(strings.Join(report.Failures, " "), "already holds") {
		t.Fatalf("unexpected verdict %q: %v", report.Verdict, report.Failures)
	}
}

// TestDrillRefusesTheSourceAsTarget proves the drill never restores onto the
// source database.
func TestDrillRefusesTheSourceAsTarget(t *testing.T) {
	env := loadEnvironment(t)
	ctx := context.Background()
	source := databaseConfig(env, env.sourceHost, env.sourcePort, "tk_test_"+env.runID+"_self_source")
	createDatabase(t, env, env.sourceHost, env.sourcePort, source.DBName)
	migrateUp(t, source, env.secret)
	report, err := drill.Run(ctx, drillOptions(t, env, source, source, t.TempDir(), "docker", []string{"exec", "-i", env.sourceContainer, "pg_restore"}))
	if err == nil {
		t.Fatal("the drill restored onto the source database")
	}
	if report.Verdict != drill.VerdictFail {
		t.Fatalf("verdict = %q, want %q", report.Verdict, drill.VerdictFail)
	}
}

// TestReconcileDetectsTargetDrift proves a real data difference between the
// source and the restored target fails the reconciliation.
func TestReconcileDetectsTargetDrift(t *testing.T) {
	env := loadEnvironment(t)
	ctx := context.Background()
	source := databaseConfig(env, env.sourceHost, env.sourcePort, "tk_test_"+env.runID+"_drift_source")
	target := databaseConfig(env, env.targetHost, env.targetPort, "tk_test_"+env.runID+"_drift_restore_target")
	createDatabase(t, env, env.sourceHost, env.sourcePort, source.DBName)
	createDatabase(t, env, env.targetHost, env.targetPort, target.DBName)
	migrateUp(t, source, env.secret)
	seedSample(t, source, env.secret, 8)
	restore := `container=$1; database=$2; user=$3; shift 3
docker exec -i "$container" pg_restore "$@" &&
docker exec "$container" psql -X -q -v ON_ERROR_STOP=1 -U "$user" -d "$database" -c "UPDATE public.candle SET close = '1' WHERE exchange = 'okx' AND inst_id = 'BTC-USDT' AND bar = '5m'"`
	report, err := drill.Run(ctx, drillOptions(t, env, source, target, t.TempDir(), "sh", []string{"-c", restore, "restore-with-drift", env.targetContainer, target.DBName, env.user}))
	if err == nil || report.Verdict != drill.VerdictFail || !report.Restore.PlaintextDigestVerify {
		t.Fatalf("expected completed restore followed by drill failure, got %s: %v", report.Verdict, report.Failures)
	}
	diff := report.Reconciliation
	categories := map[string]bool{}
	for _, mismatch := range diff.Mismatches {
		categories[mismatch.Category] = true
	}
	if !categories["table_digest"] || !report.SourceUnchanged.Consistent() {
		t.Fatalf("unexpected mismatch categories: %s", diff.Summary())
	}
	fmt.Printf("expected drift detected: %s\n", diff.Summary())
}
