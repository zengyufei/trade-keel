package migrate

import (
	"context"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

// advisoryLockKey is the fixed session-level advisory lock key that serializes
// migrate runs. It is a constant, never derived from configuration.
const advisoryLockKey int64 = 0x4B3100150001

const (
	// DefaultLockTimeout bounds how long a run waits for the advisory lock.
	DefaultLockTimeout = 30 * time.Second
	lockPollInterval   = 100 * time.Millisecond
	rollbackTimeout    = 5 * time.Second
)

const migrationTableDDL = `CREATE TABLE IF NOT EXISTS schema_migration (
	version integer PRIMARY KEY,
	name text NOT NULL,
	checksum_up text NOT NULL,
	checksum_down text NOT NULL,
	applied_at timestamptz NOT NULL DEFAULT now()
)`

// DriftError reports a recorded checksum that no longer matches this binary.
type DriftError struct {
	Version  int
	Name     string
	Field    string
	Recorded string
	Embedded string
}

func (e *DriftError) Error() string {
	return fmt.Sprintf("checksum drift: version %d (%s) %s recorded=%s embedded=%s", e.Version, e.Name, e.Field, e.Recorded, e.Embedded)
}

// UnknownVersionError reports an applied version this binary does not know.
type UnknownVersionError struct{ Version int }

func (e *UnknownVersionError) Error() string {
	return fmt.Sprintf("checksum drift: applied version %d is unknown to this binary", e.Version)
}

// NeedsForceError reports that Down would drop non-empty objects without --force.
type NeedsForceError struct{ Objects []string }

func (e *NeedsForceError) Error() string {
	return fmt.Sprintf("refusing to drop non-empty objects without --force: %s", strings.Join(e.Objects, ", "))
}

// LockTimeoutError reports that the advisory lock could not be acquired in time.
type LockTimeoutError struct{ Timeout time.Duration }

func (e *LockTimeoutError) Error() string {
	return fmt.Sprintf("timed out after %s waiting for the migration advisory lock", e.Timeout)
}

// UsageError reports a command-line problem, which exits with code 2.
type UsageError struct{ Reason string }

func (e *UsageError) Error() string { return e.Reason }

// Options configures one run.
type Options struct {
	LockTimeout time.Duration
	Force       bool
	To          *int
	Out         io.Writer
	Err         io.Writer
}

// Runner applies migrations over one connection.
type Runner struct {
	conn       *pgwire.Conn
	migrations []Migration
	options    Options
}

// New builds a runner. A nil writer discards output.
func New(conn *pgwire.Conn, migrations []Migration, options Options) *Runner {
	if options.Out == nil {
		options.Out = io.Discard
	}
	if options.Err == nil {
		options.Err = io.Discard
	}
	if options.LockTimeout <= 0 {
		options.LockTimeout = DefaultLockTimeout
	}
	return &Runner{conn: conn, migrations: migrations, options: options}
}

// Prepare pins the session settings the runner and the store rely on.
func Prepare(ctx context.Context, conn *pgwire.Conn) error {
	for _, statement := range []string{
		"SET search_path TO public",
		"SET DateStyle TO 'ISO, MDY'",
		"SET TimeZone TO 'UTC'",
		"SET client_min_messages TO warning",
	} {
		if _, err := conn.Exec(ctx, statement); err != nil {
			return fmt.Errorf("prepare session: %w", err)
		}
	}
	return nil
}

// ValidateTarget rejects a --to value that is neither base (0) nor a known
// version. It needs no connection, so an invalid target never dials.
func ValidateTarget(migrations []Migration, target int) error {
	if target < 0 {
		return &UsageError{Reason: fmt.Sprintf("--to %d is below base", target)}
	}
	if target == 0 {
		return nil
	}
	for _, migration := range migrations {
		if migration.Version == target {
			return nil
		}
	}
	return &UsageError{Reason: fmt.Sprintf("--to %d is not a known migration version", target)}
}

type appliedVersion struct {
	Version      int
	Name         string
	ChecksumUp   string
	ChecksumDown string
	AppliedAt    string
}

// Up applies every pending version in order, in one transaction.
func (r *Runner) Up(ctx context.Context) error {
	if err := r.acquireLock(ctx); err != nil {
		return err
	}
	defer r.releaseLock()
	tx, err := r.begin(ctx)
	if err != nil {
		return err
	}
	defer tx.rollback()
	if err := r.ensureMigrationTable(ctx); err != nil {
		return err
	}
	applied, err := r.readApplied(ctx)
	if err != nil {
		return err
	}
	if err := r.verify(applied); err != nil {
		return err
	}
	known := map[int]bool{}
	for _, row := range applied {
		known[row.Version] = true
	}
	pending := make([]Migration, 0, len(r.migrations))
	for _, migration := range r.migrations {
		if !known[migration.Version] {
			pending = append(pending, migration)
		}
	}
	if len(pending) == 0 {
		fmt.Fprintln(r.options.Out, "already up to date")
		return tx.commit(ctx)
	}
	for _, migration := range pending {
		if _, err := r.conn.Exec(ctx, migration.Up); err != nil {
			return fmt.Errorf("apply version %d (%s): %w", migration.Version, migration.Name, err)
		}
		record := fmt.Sprintf(
			"INSERT INTO schema_migration (version, name, checksum_up, checksum_down) VALUES (%d, %s, %s, %s)",
			migration.Version, quote(migration.Name), quote(migration.ChecksumUp()), quote(migration.ChecksumDown()),
		)
		if _, err := r.conn.Exec(ctx, record); err != nil {
			return fmt.Errorf("record version %d (%s): %w", migration.Version, migration.Name, err)
		}
		fmt.Fprintf(r.options.Out, "applied version %d (%s)\n", migration.Version, migration.Name)
	}
	return tx.commit(ctx)
}

// Down reverts applied versions above the target, printing the objects and row
// counts first and refusing non-empty objects without --force.
func (r *Runner) Down(ctx context.Context) error {
	target := 0
	if r.options.To != nil {
		target = *r.options.To
	}
	if err := ValidateTarget(r.migrations, target); err != nil {
		return err
	}
	if err := r.acquireLock(ctx); err != nil {
		return err
	}
	defer r.releaseLock()
	tx, err := r.begin(ctx)
	if err != nil {
		return err
	}
	defer tx.rollback()
	if err := r.ensureMigrationTable(ctx); err != nil {
		return err
	}
	applied, err := r.readApplied(ctx)
	if err != nil {
		return err
	}
	if err := r.verify(applied); err != nil {
		return err
	}
	current := 0
	for _, row := range applied {
		if row.Version > current {
			current = row.Version
		}
	}
	if target > current {
		return &UsageError{Reason: fmt.Sprintf("--to %d is above the applied version %d", target, current)}
	}
	revert := make([]Migration, 0, len(applied))
	for index := len(applied) - 1; index >= 0; index-- {
		if applied[index].Version <= target {
			continue
		}
		migration, ok := r.find(applied[index].Version)
		if !ok {
			return &UnknownVersionError{Version: applied[index].Version}
		}
		revert = append(revert, migration)
	}
	if len(revert) == 0 {
		if target == 0 {
			fmt.Fprintln(r.options.Out, "already at base")
		} else {
			fmt.Fprintf(r.options.Out, "already at version %d\n", target)
		}
		return tx.commit(ctx)
	}
	nonEmpty := make([]string, 0)
	for _, migration := range revert {
		fmt.Fprintf(r.options.Out, "down plan: version %d (%s)\n", migration.Version, migration.Name)
		for _, object := range migration.DownObjects {
			rows, err := r.countRows(ctx, object)
			if err != nil {
				return err
			}
			fmt.Fprintf(r.options.Out, "  drop table %s (rows=%d)\n", object, rows)
			if rows > 0 {
				nonEmpty = append(nonEmpty, object)
			}
		}
	}
	if len(nonEmpty) > 0 && !r.options.Force {
		return &NeedsForceError{Objects: nonEmpty}
	}
	for _, migration := range revert {
		if _, err := r.conn.Exec(ctx, migration.Down); err != nil {
			return fmt.Errorf("revert version %d (%s): %w", migration.Version, migration.Name, err)
		}
		forget := fmt.Sprintf("DELETE FROM schema_migration WHERE version = %d", migration.Version)
		if _, err := r.conn.Exec(ctx, forget); err != nil {
			return fmt.Errorf("forget version %d (%s): %w", migration.Version, migration.Name, err)
		}
		fmt.Fprintf(r.options.Out, "reverted version %d (%s)\n", migration.Version, migration.Name)
	}
	return tx.commit(ctx)
}

// Status reports the current version and pending versions without changing
// anything and without taking the advisory lock.
func (r *Runner) Status(ctx context.Context) error {
	present, err := r.tableExists(ctx, "schema_migration")
	if err != nil {
		return err
	}
	applied, err := r.readApplied(ctx)
	if err != nil {
		return err
	}
	for _, line := range statusLines(present, applied, r.migrations) {
		fmt.Fprintln(r.options.Out, line)
	}
	return r.verify(applied)
}

func statusLines(present bool, applied []appliedVersion, migrations []Migration) []string {
	current := 0
	appliedNames := make([]string, 0, len(applied))
	known := map[int]bool{}
	for _, row := range applied {
		if row.Version > current {
			current = row.Version
		}
		known[row.Version] = true
		appliedNames = append(appliedNames, fmt.Sprintf("%d (%s)", row.Version, row.Name))
	}
	pendingNames := make([]string, 0, len(migrations))
	for _, migration := range migrations {
		if !known[migration.Version] {
			pendingNames = append(pendingNames, fmt.Sprintf("%d (%s)", migration.Version, migration.Name))
		}
	}
	presence := "absent"
	if present {
		presence = "present"
	}
	return []string{
		"schema_migration: " + presence,
		fmt.Sprintf("current_version: %d", current),
		"applied: " + joinOrNone(appliedNames),
		"pending: " + joinOrNone(pendingNames),
	}
}

func (r *Runner) verify(applied []appliedVersion) error {
	for _, row := range applied {
		migration, ok := r.find(row.Version)
		if !ok {
			return &UnknownVersionError{Version: row.Version}
		}
		if row.ChecksumUp != migration.ChecksumUp() {
			return &DriftError{Version: row.Version, Name: migration.Name, Field: "checksum_up", Recorded: row.ChecksumUp, Embedded: migration.ChecksumUp()}
		}
		if row.ChecksumDown != migration.ChecksumDown() {
			return &DriftError{Version: row.Version, Name: migration.Name, Field: "checksum_down", Recorded: row.ChecksumDown, Embedded: migration.ChecksumDown()}
		}
	}
	return nil
}

func (r *Runner) find(version int) (Migration, bool) {
	for _, migration := range r.migrations {
		if migration.Version == version {
			return migration, true
		}
	}
	return Migration{}, false
}

func (r *Runner) ensureMigrationTable(ctx context.Context) error {
	if _, err := r.conn.Exec(ctx, migrationTableDDL); err != nil {
		return fmt.Errorf("ensure schema_migration: %w", err)
	}
	return nil
}

func (r *Runner) readApplied(ctx context.Context) ([]appliedVersion, error) {
	present, err := r.tableExists(ctx, "schema_migration")
	if err != nil {
		return nil, err
	}
	if !present {
		return nil, nil
	}
	result, err := r.conn.SimpleQuery(ctx, "SELECT version, name, checksum_up, checksum_down, applied_at FROM schema_migration ORDER BY version")
	if err != nil {
		return nil, fmt.Errorf("read schema_migration: %w", err)
	}
	rows := make([]appliedVersion, 0, len(result.Rows))
	for index := range result.Rows {
		versionText, ok := result.Value(index, 0)
		if !ok {
			return nil, fmt.Errorf("read schema_migration: row %d has no version", index)
		}
		version, err := strconv.Atoi(versionText)
		if err != nil {
			return nil, fmt.Errorf("read schema_migration: version %q is not an integer", versionText)
		}
		name, _ := result.Value(index, 1)
		checksumUp, _ := result.Value(index, 2)
		checksumDown, _ := result.Value(index, 3)
		appliedAt, _ := result.Value(index, 4)
		rows = append(rows, appliedVersion{Version: version, Name: name, ChecksumUp: checksumUp, ChecksumDown: checksumDown, AppliedAt: appliedAt})
	}
	return rows, nil
}

func (r *Runner) tableExists(ctx context.Context, name string) (bool, error) {
	result, err := r.conn.SimpleQuery(ctx, fmt.Sprintf("SELECT to_regclass(%s) IS NOT NULL", quote(name)))
	if err != nil {
		return false, fmt.Errorf("probe %s: %w", name, err)
	}
	value, _ := result.Value(0, 0)
	return value == "t", nil
}

func (r *Runner) countRows(ctx context.Context, object string) (int64, error) {
	present, err := r.tableExists(ctx, object)
	if err != nil {
		return 0, err
	}
	if !present {
		return 0, nil
	}
	result, err := r.conn.SimpleQuery(ctx, "SELECT count(*) FROM "+quoteIdentifier(object))
	if err != nil {
		return 0, fmt.Errorf("count %s: %w", object, err)
	}
	value, ok := result.Value(0, 0)
	if !ok {
		return 0, fmt.Errorf("count %s: no value returned", object)
	}
	count, err := strconv.ParseInt(value, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("count %s: %q is not an integer", object, value)
	}
	return count, nil
}

func (r *Runner) acquireLock(ctx context.Context) error {
	statement := fmt.Sprintf("SELECT pg_try_advisory_lock(%d)", advisoryLockKey)
	deadline := time.Now().Add(r.options.LockTimeout)
	for {
		result, err := r.conn.SimpleQuery(ctx, statement)
		if err != nil {
			return fmt.Errorf("acquire advisory lock: %w", err)
		}
		if value, _ := result.Value(0, 0); value == "t" {
			return nil
		}
		if !time.Now().Before(deadline) {
			return &LockTimeoutError{Timeout: r.options.LockTimeout}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(lockPollInterval):
		}
	}
}

func (r *Runner) releaseLock() {
	ctx, cancel := context.WithTimeout(context.Background(), rollbackTimeout)
	defer cancel()
	_, _ = r.conn.SimpleQuery(ctx, fmt.Sprintf("SELECT pg_advisory_unlock(%d)", advisoryLockKey))
}

type transaction struct {
	runner   *Runner
	finished bool
}

func (r *Runner) begin(ctx context.Context) (*transaction, error) {
	if _, err := r.conn.Exec(ctx, "BEGIN"); err != nil {
		return nil, fmt.Errorf("begin transaction: %w", err)
	}
	return &transaction{runner: r}, nil
}

func (t *transaction) commit(ctx context.Context) error {
	t.finished = true
	if _, err := t.runner.conn.Exec(ctx, "COMMIT"); err != nil {
		return fmt.Errorf("commit transaction: %w", err)
	}
	return nil
}

func (t *transaction) rollback() {
	if t.finished {
		return
	}
	t.finished = true
	ctx, cancel := context.WithTimeout(context.Background(), rollbackTimeout)
	defer cancel()
	_, _ = t.runner.conn.Exec(ctx, "ROLLBACK")
}

func joinOrNone(values []string) string {
	if len(values) == 0 {
		return "none"
	}
	return strings.Join(values, ", ")
}

// quote renders a SQL string literal. The runner only quotes values it derives
// itself (names, checksums, object names), never operator input.
func quote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "''") + "'"
}

func quoteIdentifier(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}
