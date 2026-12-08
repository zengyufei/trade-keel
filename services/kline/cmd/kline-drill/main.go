// Command kline-drill runs the K1 backup and restore drill against an
// explicitly labelled independent PostgreSQL target. It is a headless
// operator tool: it never talks to a desktop client and it never reads a
// credential from a file.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
	"github.com/zengyufei/trade-keel/services/kline/internal/drill"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

const (
	// usage documents the command surface.
	usage = "usage: kline-drill <drill|backup|restore|snapshot|reconcile|seed-sample|scan> [flags]"
	// databaseSecretEnv is the only source of the database password.
	databaseSecretEnv = "TRADE_KEEL_DB_PASSWORD"
	// backupKeyEnv is the only source of the backup encryption key. The key
	// is never written to a file and never stored next to the artifact.
	backupKeyEnv = "TRADE_KEEL_BACKUP_KEY"
)

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

// run dispatches one command.
func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	redactor := drill.NewRedactor(os.Getenv(databaseSecretEnv), os.Getenv(backupKeyEnv))
	switch args[0] {
	case "drill":
		return runDrill(args[1:], stdout, stderr, redactor)
	case "backup":
		return runBackup(args[1:], stdout, stderr, redactor)
	case "restore":
		return runRestore(args[1:], stdout, stderr, redactor)
	case "snapshot":
		return runSnapshot(args[1:], stdout, stderr, redactor)
	case "reconcile":
		return runReconcile(args[1:], stdout, stderr, redactor)
	case "seed-sample":
		return runSeedSample(args[1:], stdout, stderr, redactor)
	case "scan":
		return runScan(args[1:], stdout, stderr, redactor)
	default:
		fmt.Fprintln(stderr, usage)
		return 2
	}
}

// stringList collects a repeatable flag.
type stringList []string

// String renders the list for the flag package.
func (s *stringList) String() string { return strings.Join(*s, " ") }

// Set appends one value.
func (s *stringList) Set(value string) error {
	*s = append(*s, value)
	return nil
}

// toolFlags holds the pg_dump and pg_restore invocation flags.
type toolFlags struct {
	dumpProgram    string
	dumpArgs       stringList
	dumpConnect    string
	restoreProgram string
	restoreArgs    stringList
	restoreConnect string
}

// register adds the tool flags to a flag set.
func (t *toolFlags) register(flags *flag.FlagSet) {
	flags.StringVar(&t.dumpProgram, "pg-dump", "pg_dump", "pg_dump executable, or a wrapper such as docker")
	flags.Var(&t.dumpArgs, "pg-dump-arg", "argument before the pg_dump arguments (repeatable; put the subcommand last)")
	flags.StringVar(&t.dumpConnect, "pg-dump-connect", drill.ConnectTCP, "pg_dump connection mode: tcp or socket")
	flags.StringVar(&t.restoreProgram, "pg-restore", "pg_restore", "pg_restore executable, or a wrapper such as docker")
	flags.Var(&t.restoreArgs, "pg-restore-arg", "argument before the pg_restore arguments (repeatable; put the subcommand last)")
	flags.StringVar(&t.restoreConnect, "pg-restore-connect", drill.ConnectTCP, "pg_restore connection mode: tcp or socket")
}

// specs builds the two tool specs.
func (t *toolFlags) specs(secret string, sslMode string) (drill.ToolSpec, drill.ToolSpec) {
	dump := drill.ToolSpec{Program: t.dumpProgram, Args: t.dumpArgs, Connect: t.dumpConnect, SSLMode: sslMode, Secret: secret}
	restore := drill.ToolSpec{Program: t.restoreProgram, Args: t.restoreArgs, Connect: t.restoreConnect, SSLMode: sslMode, Secret: secret}
	return dump, restore
}

// loadDatabase reads the database section of a configuration file.
func loadDatabase(path string) (config.Database, error) {
	if path == "" {
		return config.Database{}, errors.New("a configuration path is required")
	}
	cfg, err := config.Load(path)
	if err != nil {
		return config.Database{}, err
	}
	if cfg.Database == nil {
		return config.Database{}, fmt.Errorf("the configuration has no database section")
	}
	return *cfg.Database, nil
}

// secretFromEnvironment reads the database secret without touching a file.
func secretFromEnvironment() (string, error) {
	secret, present := os.LookupEnv(databaseSecretEnv)
	if !present || secret == "" {
		return "", fmt.Errorf("the database secret environment variable %s is not set", databaseSecretEnv)
	}
	return secret, nil
}

// keyFromEnvironment reads the backup encryption key.
func keyFromEnvironment() (drill.KeyMaterial, error) {
	value, present := os.LookupEnv(backupKeyEnv)
	if !present || strings.TrimSpace(value) == "" {
		return drill.KeyMaterial{}, fmt.Errorf("the backup key environment variable %s is not set", backupKeyEnv)
	}
	return drill.ParseKeyMaterial(value)
}

// contextWithSignals returns a context that ends on an interrupt.
func contextWithSignals() (context.Context, context.CancelFunc) {
	return signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
}

// writeJSON prints an indented JSON document.
func writeJSON(w io.Writer, value any) error {
	encoder := json.NewEncoder(w)
	encoder.SetIndent("", "  ")
	return encoder.Encode(value)
}

// runDrill runs the whole drill: encrypted backup, checksum verification,
// restore into the independent target, and the before/after reconciliation.
func runDrill(args []string, stdout, stderr io.Writer, redactor *drill.Redactor) int {
	flags := flag.NewFlagSet("drill", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	sourcePath := flags.String("source-config", "", "source database configuration")
	targetPath := flags.String("target-config", "", "independent restore target configuration")
	artifactDir := flags.String("artifact-dir", "", "directory for the encrypted artifact")
	keyLabel := flags.String("key-label", "k1-drill", "non-secret key label")
	reportPath := flags.String("report", "", "optional path for the JSON report")
	var tools toolFlags
	tools.register(flags)
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || *sourcePath == "" || *targetPath == "" || *artifactDir == "" {
		fmt.Fprintln(stderr, "usage: kline-drill drill --source-config <path> --target-config <path> --artifact-dir <dir> [--key-label <label>] [--report <path>] [tool flags]")
		return 2
	}
	source, err := loadDatabase(*sourcePath)
	if err != nil {
		fmt.Fprintf(stderr, "source config: %s\n", redactor.Error(err))
		return 2
	}
	target, err := loadDatabase(*targetPath)
	if err != nil {
		fmt.Fprintf(stderr, "target config: %s\n", redactor.Error(err))
		return 2
	}
	secret, err := secretFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, redactor.Error(err))
		return 2
	}
	key, err := keyFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, redactor.Error(err))
		return 2
	}
	if err := os.MkdirAll(*artifactDir, 0o700); err != nil {
		fmt.Fprintf(stderr, "artifact directory: %s\n", redactor.Error(err))
		return 1
	}
	dump, restore := tools.specs(secret, source.SSLMode)
	restore.SSLMode = target.SSLMode
	ctx, cancel := contextWithSignals()
	defer cancel()
	report, runErr := drill.Run(ctx, drill.Options{
		Source:      source,
		Target:      target,
		Secret:      secret,
		Key:         key,
		KeyLabel:    *keyLabel,
		ArtifactDir: *artifactDir,
		Dump:        dump,
		Restore:     restore,
		Redactor:    redactor,
	})
	if err := writeJSON(stdout, report); err != nil {
		fmt.Fprintf(stderr, "unable to write the report: %s\n", redactor.Error(err))
	}
	if *reportPath != "" {
		if err := writeReportFile(*reportPath, report); err != nil {
			fmt.Fprintf(stderr, "unable to write the report file: %s\n", redactor.Error(err))
			return 1
		}
	}
	fmt.Fprintf(stderr, "drill verdict: %s\n", report.Verdict)
	if runErr != nil {
		fmt.Fprintf(stderr, "drill failed: %s\n", redactor.Error(runErr))
		return 1
	}
	if report.Verdict != drill.VerdictPass {
		return 1
	}
	return 0
}

// writeReportFile stores the JSON report with owner-only permissions.
func writeReportFile(path string, report drill.Report) error {
	data, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o600)
}

// runBackup writes the encrypted backup artifact and its checksum.
func runBackup(args []string, stdout, stderr io.Writer, redactor *drill.Redactor) int {
	flags := flag.NewFlagSet("backup", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	configPath := flags.String("config", "", "source database configuration")
	artifactDir := flags.String("artifact-dir", "", "directory for the encrypted artifact")
	keyLabel := flags.String("key-label", "k1-drill", "non-secret key label")
	var tools toolFlags
	tools.register(flags)
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || *configPath == "" || *artifactDir == "" {
		fmt.Fprintln(stderr, "usage: kline-drill backup --config <path> --artifact-dir <dir> [--key-label <label>] [tool flags]")
		return 2
	}
	source, err := loadDatabase(*configPath)
	if err != nil {
		fmt.Fprintf(stderr, "config: %s\n", redactor.Error(err))
		return 2
	}
	secret, err := secretFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, redactor.Error(err))
		return 2
	}
	key, err := keyFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, redactor.Error(err))
		return 2
	}
	if err := os.MkdirAll(*artifactDir, 0o700); err != nil {
		fmt.Fprintf(stderr, "artifact directory: %s\n", redactor.Error(err))
		return 1
	}
	dump, _ := tools.specs(secret, source.SSLMode)
	started := time.Now().UTC()
	path := filepath.Join(*artifactDir, artifactFileName(source.DBName, started))
	ctx, cancel := contextWithSignals()
	defer cancel()
	plaintext, dumpWriter := io.Pipe()
	dumpErr := make(chan error, 1)
	go func() {
		_, dumpFailure := dump.Dump(ctx, source, dumpWriter, redactor)
		_ = dumpWriter.CloseWithError(dumpFailure)
		dumpErr <- dumpFailure
	}()
	info, writeErr := drill.WriteArtifactFile(path, plaintext, key, *keyLabel)
	if writeErr != nil {
		_ = plaintext.CloseWithError(writeErr)
	}
	dumpFailure := <-dumpErr
	if dumpFailure != nil {
		fmt.Fprintf(stderr, "backup failed: %s\n", redactor.Error(dumpFailure))
		return 1
	}
	if writeErr != nil {
		fmt.Fprintf(stderr, "backup failed: %s\n", redactor.Error(writeErr))
		return 1
	}
	recorded, actual, err := drill.VerifyArtifactChecksum(path)
	if err != nil {
		fmt.Fprintf(stderr, "checksum: %s\n", redactor.Error(err))
		return 1
	}
	if err := writeJSON(stdout, map[string]any{
		"artifact":               filepath.Base(path),
		"artifact_bytes":         info.Bytes,
		"artifact_sha256":        recorded,
		"artifact_sha256_actual": actual,
		"plaintext_bytes":        info.PlaintextBytes,
		"plaintext_sha256":       info.PlaintextSHA256,
		"key_label":              info.KeyLabel,
		"key_derivation":         info.Derivation,
		"elapsed_ms":             time.Since(started).Milliseconds(),
	}); err != nil {
		fmt.Fprintf(stderr, "unable to write the result: %s\n", redactor.Error(err))
		return 1
	}
	return 0
}

// artifactFileName builds the artifact name for one run.
func artifactFileName(database string, started time.Time) string {
	return database + "-" + started.UTC().Format("20060102T150405Z") + drill.ArtifactSuffix
}

// runRestore verifies the artifact checksum and restores it into the
// independent target.
func runRestore(args []string, stdout, stderr io.Writer, redactor *drill.Redactor) int {
	flags := flag.NewFlagSet("restore", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	configPath := flags.String("target-config", "", "independent restore target configuration")
	sourcePath := flags.String("source-config", "", "source database configuration")
	artifactPath := flags.String("artifact", "", "encrypted backup artifact")
	var tools toolFlags
	tools.register(flags)
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || *sourcePath == "" || *configPath == "" || *artifactPath == "" {
		fmt.Fprintln(stderr, "usage: kline-drill restore --source-config <path> --target-config <path> --artifact <file> [tool flags]")
		return 2
	}
	target, err := loadDatabase(*configPath)
	if err != nil {
		fmt.Fprintf(stderr, "config: %s\n", redactor.Error(err))
		return 2
	}
	secret, err := secretFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, redactor.Error(err))
		return 2
	}
	key, err := keyFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, redactor.Error(err))
		return 2
	}
	source, err := loadDatabase(*sourcePath)
	if err != nil {
		fmt.Fprintf(stderr, "source config: %s\n", redactor.Error(err))
		return 2
	}
	if err := drill.ValidateIsolation(source, target); err != nil {
		fmt.Fprintf(stderr, "target: %s\n", redactor.Error(err))
		return 2
	}
	recorded, actual, err := drill.VerifyArtifactChecksum(*artifactPath)
	if err != nil {
		fmt.Fprintf(stderr, "checksum: %s\n", redactor.Error(err))
		return 1
	}
	file, err := os.Open(*artifactPath)
	if err != nil {
		fmt.Fprintf(stderr, "artifact: %s\n", redactor.Error(err))
		return 1
	}
	defer file.Close()
	artifact, err := drill.OpenArtifact(file, key)
	if err != nil {
		fmt.Fprintf(stderr, "artifact: %s\n", redactor.Error(err))
		return 1
	}
	_, restore := tools.specs(secret, target.SSLMode)
	ctx, cancel := contextWithSignals()
	defer cancel()
	if err := drill.CheckRestoreTarget(ctx, source, target, secret); err != nil {
		fmt.Fprintf(stderr, "target: %s\n", redactor.Error(err))
		return 1
	}
	started := time.Now()
	if err := restore.Restore(ctx, target, artifact, redactor); err != nil {
		fmt.Fprintf(stderr, "restore failed: %s\n", redactor.Error(err))
		return 1
	}
	if _, err := io.Copy(io.Discard, artifact); err != nil {
		fmt.Fprintf(stderr, "plaintext digest: %s\n", redactor.Error(err))
		return 1
	}
	if err := writeJSON(stdout, map[string]any{
		"artifact":                  filepath.Base(*artifactPath),
		"artifact_sha256_recorded":  recorded,
		"artifact_sha256_actual":    actual,
		"checksum_verified":         true,
		"target_database":           target.DBName,
		"plaintext_bytes":           artifact.PlaintextBytes(),
		"plaintext_digest_verified": true,
		"elapsed_ms":                time.Since(started).Milliseconds(),
	}); err != nil {
		fmt.Fprintf(stderr, "unable to write the result: %s\n", redactor.Error(err))
		return 1
	}
	return 0
}

// runSnapshot prints the reconciliation view of one database.
func runSnapshot(args []string, stdout, stderr io.Writer, redactor *drill.Redactor) int {
	flags := flag.NewFlagSet("snapshot", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	configPath := flags.String("config", "", "database configuration")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || *configPath == "" {
		fmt.Fprintln(stderr, "usage: kline-drill snapshot --config <path>")
		return 2
	}
	database, err := loadDatabase(*configPath)
	if err != nil {
		fmt.Fprintf(stderr, "config: %s\n", redactor.Error(err))
		return 2
	}
	secret, err := secretFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, redactor.Error(err))
		return 2
	}
	ctx, cancel := contextWithSignals()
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
		fmt.Fprintf(stderr, "connect: %s\n", redactor.Error(err))
		return 1
	}
	defer conn.Close()
	snapshot, err := drill.Capture(ctx, conn, database.DBName)
	if err != nil {
		fmt.Fprintf(stderr, "snapshot: %s\n", redactor.Error(err))
		return 1
	}
	if err := writeJSON(stdout, snapshot); err != nil {
		fmt.Fprintf(stderr, "unable to write the snapshot: %s\n", redactor.Error(err))
		return 1
	}
	return 0
}

// runReconcile compares two databases and prints the diff.
func runReconcile(args []string, stdout, stderr io.Writer, redactor *drill.Redactor) int {
	flags := flag.NewFlagSet("reconcile", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	sourcePath := flags.String("source-config", "", "source database configuration")
	targetPath := flags.String("target-config", "", "independent restore target configuration")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || *sourcePath == "" || *targetPath == "" {
		fmt.Fprintln(stderr, "usage: kline-drill reconcile --source-config <path> --target-config <path>")
		return 2
	}
	source, err := loadDatabase(*sourcePath)
	if err != nil {
		fmt.Fprintf(stderr, "source config: %s\n", redactor.Error(err))
		return 2
	}
	target, err := loadDatabase(*targetPath)
	if err != nil {
		fmt.Fprintf(stderr, "target config: %s\n", redactor.Error(err))
		return 2
	}
	secret, err := secretFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, redactor.Error(err))
		return 2
	}
	ctx, cancel := contextWithSignals()
	defer cancel()
	connect := func(database config.Database) (*pgwire.Conn, error) {
		return pgwire.Dial(ctx, pgwire.Config{
			Host:           database.Host,
			Port:           database.Port,
			User:           database.User,
			Database:       database.DBName,
			Secret:         secret,
			SSLMode:        database.SSLMode,
			ConnectTimeout: 15 * time.Second,
		})
	}
	sourceConn, err := connect(source)
	if err != nil {
		fmt.Fprintf(stderr, "source connect: %s\n", redactor.Error(err))
		return 1
	}
	defer sourceConn.Close()
	targetConn, err := connect(target)
	if err != nil {
		fmt.Fprintf(stderr, "target connect: %s\n", redactor.Error(err))
		return 1
	}
	defer targetConn.Close()
	sourceSnapshot, err := drill.Capture(ctx, sourceConn, source.DBName)
	if err != nil {
		fmt.Fprintf(stderr, "source snapshot: %s\n", redactor.Error(err))
		return 1
	}
	targetSnapshot, err := drill.Capture(ctx, targetConn, target.DBName)
	if err != nil {
		fmt.Fprintf(stderr, "target snapshot: %s\n", redactor.Error(err))
		return 1
	}
	diff := drill.Compare(sourceSnapshot, targetSnapshot)
	if err := writeJSON(stdout, diff); err != nil {
		fmt.Fprintf(stderr, "unable to write the diff: %s\n", redactor.Error(err))
		return 1
	}
	fmt.Fprintln(stderr, redactor.String(diff.Summary()))
	if !diff.Consistent() {
		return 1
	}
	return 0
}

// runSeedSample writes the synthetic drill sample.
func runSeedSample(args []string, stdout, stderr io.Writer, redactor *drill.Redactor) int {
	flags := flag.NewFlagSet("seed-sample", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	configPath := flags.String("config", "", "database configuration")
	candles := flags.Int("candles", 24, "candles per (inst_id, bar) group")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || *configPath == "" {
		fmt.Fprintln(stderr, "usage: kline-drill seed-sample --config <path> [--candles <n>]")
		return 2
	}
	database, err := loadDatabase(*configPath)
	if err != nil {
		fmt.Fprintf(stderr, "config: %s\n", redactor.Error(err))
		return 2
	}
	secret, err := secretFromEnvironment()
	if err != nil {
		fmt.Fprintln(stderr, redactor.Error(err))
		return 2
	}
	ctx, cancel := contextWithSignals()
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
		fmt.Fprintf(stderr, "connect: %s\n", redactor.Error(err))
		return 1
	}
	defer conn.Close()
	summary, err := drill.SeedSample(ctx, conn, *candles)
	if err != nil {
		fmt.Fprintf(stderr, "seed: %s\n", redactor.Error(err))
		return 1
	}
	if err := writeJSON(stdout, summary); err != nil {
		fmt.Fprintf(stderr, "unable to write the summary: %s\n", redactor.Error(err))
		return 1
	}
	return 0
}

var (
	// passwordAssignment finds a credential assignment that still carries a
	// value rather than a placeholder.
	passwordAssignment = regexp.MustCompile(`(?i)(pgpassword|password|passwd|secret|token|api[_-]?key)\s*[:=]\s*[^<\s]`)
	// ipv4Pattern finds an address that should have been redacted.
	ipv4Pattern = regexp.MustCompile(`\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b`)
)

// runScan proves that no secret reached the evidence files.
func runScan(args []string, stdout, stderr io.Writer, redactor *drill.Redactor) int {
	flags := flag.NewFlagSet("scan", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var paths stringList
	flags.Var(&paths, "path", "file or directory to scan (repeatable)")
	secretEnv := flags.String("secret-env", databaseSecretEnv, "environment variable that holds the secret to look for")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || len(paths) == 0 {
		fmt.Fprintln(stderr, "usage: kline-drill scan --path <file-or-dir> [--path <file-or-dir>] [--secret-env <name>]")
		return 2
	}
	secret := os.Getenv(*secretEnv)
	home, _ := os.UserHomeDir()
	findings := 0
	files := 0
	for _, path := range paths {
		walkErr := filepath.Walk(path, func(current string, info os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			if info.IsDir() {
				return nil
			}
			files++
			data, err := os.ReadFile(current)
			if err != nil {
				return err
			}
			text := string(data)
			if secret != "" && strings.Contains(text, secret) {
				findings++
				fmt.Fprintf(stdout, "leak: %s carries the database secret\n", redactor.String(current))
			}
			if passwordAssignment.MatchString(text) {
				findings++
				fmt.Fprintf(stdout, "leak: %s carries a credential assignment with a value\n", redactor.String(current))
			}
			if ipv4Pattern.MatchString(text) {
				findings++
				fmt.Fprintf(stdout, "leak: %s carries an IPv4 address\n", redactor.String(current))
			}
			if home != "" && strings.Contains(text, home) {
				findings++
				fmt.Fprintf(stdout, "leak: %s carries the home directory\n", redactor.String(current))
			}
			return nil
		})
		if walkErr != nil {
			fmt.Fprintf(stderr, "scan %s: %s\n", redactor.String(path), redactor.Error(walkErr))
			return 1
		}
	}
	fmt.Fprintf(stdout, "scanned %d files, %d findings\n", files, findings)
	if findings > 0 {
		return 1
	}
	return 0
}
