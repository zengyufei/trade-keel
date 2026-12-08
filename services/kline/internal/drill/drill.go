package drill

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

const (
	// TestDatabasePrefix is the label every restore target must carry. The K1
	// schema contract asks test databases to be named tk_test_<run-id>, so a
	// drill can never point at a production database by accident.
	TestDatabasePrefix = "tk_test_"
	// ArtifactSuffix is the file extension of an encrypted backup artifact.
	ArtifactSuffix = ".tkbk"
	// ManifestName is the metadata file written next to the artifact.
	ManifestName = "manifest.json"

	// VerdictPass is the only verdict that allows a drill to be reported as
	// successful. A drill is never downgraded to a partial pass.
	VerdictPass = "pass"
	// VerdictFail marks a drill that must not be reported as successful.
	VerdictFail = "fail"
)

// Options configures one drill run.
type Options struct {
	Source      config.Database
	Target      config.Database
	Secret      string
	Key         KeyMaterial
	KeyLabel    string
	ArtifactDir string
	Dump        ToolSpec
	Restore     ToolSpec
	Redactor    *Redactor
}

// Environment describes one side of the drill.
type Environment struct {
	Database      string `json:"database"`
	ServerVersion string `json:"server_version"`
	DatabaseBytes int64  `json:"database_bytes"`
	CandleRows    int64  `json:"candle_rows"`
	TaskRows      int64  `json:"task_rows"`
	// IndependentTarget marks the restore side as a separate instance. It is
	// omitted on the source so the report never reads as a claim about it.
	IndependentTarget *bool `json:"independent_target,omitempty"`
}

// BackupRecord describes the encrypted backup artifact.
type BackupRecord struct {
	Artifact        string `json:"artifact"`
	ArtifactBytes   int64  `json:"artifact_bytes"`
	ArtifactSHA256  string `json:"artifact_sha256"`
	PlaintextBytes  int64  `json:"plaintext_bytes"`
	PlaintextSHA256 string `json:"plaintext_sha256"`
	KeyLabel        string `json:"key_label"`
	KeyDerivation   string `json:"key_derivation"`
	ElapsedMS       int64  `json:"elapsed_ms"`
	Invocation      string `json:"invocation"`
}

// ChecksumRecord is the checksum verification that runs before the restore.
type ChecksumRecord struct {
	Recorded string `json:"recorded"`
	Actual   string `json:"actual"`
	Verified bool   `json:"verified"`
}

// RestoreRecord describes the restore into the independent target.
type RestoreRecord struct {
	PlaintextBytes        int64  `json:"plaintext_bytes"`
	PlaintextDigestVerify bool   `json:"plaintext_digest_verified"`
	ElapsedMS             int64  `json:"elapsed_ms"`
	Invocation            string `json:"invocation"`
}

// Report is the drill result. It is written as JSON so the evidence pack can
// keep the machine-readable verdict next to the human-readable log.
type Report struct {
	Drill           string         `json:"drill"`
	Verdict         string         `json:"verdict"`
	Failures        []string       `json:"failures"`
	Host            string         `json:"host"`
	Source          Environment    `json:"source"`
	Target          Environment    `json:"target"`
	Backup          BackupRecord   `json:"backup"`
	Checksum        ChecksumRecord `json:"checksum_verification"`
	Restore         RestoreRecord  `json:"restore"`
	Reconciliation  Diff           `json:"reconciliation"`
	SourceUnchanged Diff           `json:"source_unchanged"`
	ScopeNote       string         `json:"scope_note"`
	NotVerified     []string       `json:"not_verified"`
}

// notVerified lists what this drill does not prove. Every entry is a
// statement of fact, never a claim of a check that did not run.
var notVerified = []string{
	"首版数据量下的备份与恢复耗时未验证：本次只演练已入库小样本",
	"月度可用性、RPO 或 RTO 承诺未验证：本票不做可用性承诺",
	"异地存储与备份与数据不同盘的归档流程未验证",
	"真机 TLS（sslmode=require / verify-ca / verify-full）未验证",
	"生产密钥托管流程未验证：本次密钥只来自运行时环境变量，未验证长期保管与轮换",
}

// scopeNote keeps the measured numbers in proportion.
const scopeNote = "本次备份数据量与耗时来自演练时的小样本，不得当作首版数据量或月度可用性承诺。"

// ValidateIsolation rejects a restore target that is not an explicitly
// labelled independent database. The drill never restores onto the source.
func ValidateIsolation(source, target config.Database) error {
	if strings.TrimSpace(target.DBName) == "" {
		return fmt.Errorf("the restore target has no database name")
	}
	if target.DBName == source.DBName {
		return fmt.Errorf("the restore target %s is the source database; the drill must restore into an independent target", target.DBName)
	}
	if !strings.HasPrefix(target.DBName, TestDatabasePrefix) {
		return fmt.Errorf("the restore target %s is not labelled as an independent test database; it must start with %s", target.DBName, TestDatabasePrefix)
	}
	if !regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`).MatchString(source.DBName) || !regexp.MustCompile(`^tk_test_[a-z0-9_]{1,55}$`).MatchString(target.DBName) {
		return errors.New("source and target must use plain PostgreSQL database names")
	}
	if target.Host == source.Host && target.Port == source.Port {
		return fmt.Errorf("the restore target shares the source endpoint; the drill must restore into an independent instance")
	}
	return nil
}

// dial opens one connection to a database.
func dial(ctx context.Context, database config.Database, secret string) (*pgwire.Conn, error) {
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

func CheckRestoreTarget(ctx context.Context, source, target config.Database, secret string) error {
	if err := ValidateIsolation(source, target); err != nil {
		return err
	}
	sourceConn, err := dial(ctx, source, secret)
	if err != nil {
		return err
	}
	defer sourceConn.Close()
	targetConn, err := dial(ctx, target, secret)
	if err != nil {
		return err
	}
	defer targetConn.Close()
	return verifyTarget(ctx, sourceConn, targetConn)
}

func verifyTarget(ctx context.Context, sourceConn, targetConn *pgwire.Conn) error {
	const identitySQL = "SELECT system_identifier::text FROM pg_catalog.pg_control_system()"
	sourceID, err := queryScalar(ctx, sourceConn, identitySQL)
	if err != nil {
		return fmt.Errorf("verify source instance identity: %w", err)
	}
	targetID, err := queryScalar(ctx, targetConn, identitySQL)
	if err != nil {
		return fmt.Errorf("verify target instance identity: %w", err)
	}
	if sourceID == "" || targetID == "" || sourceID == targetID {
		return errors.New("restore requires distinct PostgreSQL instance identities")
	}
	tables, err := PublicTableCount(ctx, targetConn)
	if err != nil {
		return err
	}
	if tables != 0 {
		return fmt.Errorf("the restore target already holds %d tables; the drill restores into an empty independent target", tables)
	}
	return nil
}

// artifactName builds the artifact file name for one run.
func artifactName(database string, started time.Time) string {
	return database + "-" + started.UTC().Format("20060102T150405Z") + ArtifactSuffix
}

// manifest is the metadata written next to the artifact. It never carries a
// secret, a host or a path, so it can be copied into an evidence pack.
type manifest struct {
	Artifact                   string `json:"artifact"`
	ArtifactSHA256             string `json:"artifact_sha256"`
	ArtifactBytes              int64  `json:"artifact_bytes"`
	PlaintextSHA256            string `json:"plaintext_sha256"`
	PlaintextBytes             int64  `json:"plaintext_bytes"`
	KeyLabel                   string `json:"key_label"`
	KeyDerivation              string `json:"key_derivation"`
	SourceDatabase             string `json:"source_database"`
	SourceServerVersion        string `json:"source_server_version"`
	SourceDatabaseBytes        int64  `json:"source_database_bytes"`
	BackupElapsedMS            int64  `json:"backup_elapsed_ms"`
	RestoreTargetDatabase      string `json:"restore_target_database,omitempty"`
	RestoreTargetServerVersion string `json:"restore_target_server_version,omitempty"`
	RestoreElapsedMS           int64  `json:"restore_elapsed_ms,omitempty"`
	CreatedAt                  string `json:"created_at"`
}

// Run executes the drill and returns the report. The report is always
// populated, so a failed drill still carries the evidence that was collected.
// A drill is only ever pass or fail.
func Run(ctx context.Context, options Options) (Report, error) {
	redactor := options.Redactor
	if redactor == nil {
		redactor = NewRedactor()
	}
	report := Report{
		Drill:       "k1-backup-restore",
		Verdict:     VerdictFail,
		Failures:    []string{},
		Host:        runtime.GOOS + "/" + runtime.GOARCH,
		ScopeNote:   scopeNote,
		NotVerified: notVerified,
	}
	fail := func(err error) (Report, error) {
		if err == nil {
			return report, nil
		}
		report.Failures = append(report.Failures, redactor.String(err.Error()))
		return report, err
	}
	if err := ValidateIsolation(options.Source, options.Target); err != nil {
		return fail(err)
	}

	sourceConn, err := dial(ctx, options.Source, options.Secret)
	if err != nil {
		return fail(fmt.Errorf("unable to connect to the source database %s: %w", options.Source.DBName, err))
	}
	defer sourceConn.Close()
	before, err := Capture(ctx, sourceConn, options.Source.DBName)
	if err != nil {
		return fail(err)
	}
	report.Source = Environment{Database: before.Database, ServerVersion: before.ServerVersion, DatabaseBytes: before.DatabaseBytes, CandleRows: before.CandleRows, TaskRows: before.TaskRows}

	targetConn, err := dial(ctx, options.Target, options.Secret)
	if err != nil {
		return fail(fmt.Errorf("unable to connect to the restore target %s: %w", options.Target.DBName, err))
	}
	defer targetConn.Close()
	if err := verifyTarget(ctx, sourceConn, targetConn); err != nil {
		return fail(err)
	}

	backupStarted := time.Now()
	artifactPath := filepath.Join(options.ArtifactDir, artifactName(options.Source.DBName, backupStarted))
	plaintext, dumpWriter := io.Pipe()
	dumpErr := make(chan error, 1)
	go func() {
		_, dumpFailure := options.Dump.Dump(ctx, options.Source, dumpWriter, redactor)
		_ = dumpWriter.CloseWithError(dumpFailure)
		dumpErr <- dumpFailure
	}()
	info, writeErr := WriteArtifactFile(artifactPath, plaintext, options.Key, options.KeyLabel)
	if writeErr != nil {
		_ = plaintext.CloseWithError(writeErr)
	}
	dumpFailure := <-dumpErr
	if dumpFailure != nil {
		return fail(dumpFailure)
	}
	if writeErr != nil {
		return fail(writeErr)
	}
	report.Backup = BackupRecord{
		Artifact:        filepath.Base(artifactPath),
		ArtifactBytes:   info.Bytes,
		ArtifactSHA256:  info.SHA256,
		PlaintextBytes:  info.PlaintextBytes,
		PlaintextSHA256: info.PlaintextSHA256,
		KeyLabel:        info.KeyLabel,
		KeyDerivation:   info.Derivation,
		ElapsedMS:       time.Since(backupStarted).Milliseconds(),
		Invocation:      options.Dump.Describe(dumpArguments, options.Source, redactor),
	}

	// §6: the artifact checksum is verified before anything is restored.
	recorded, actual, verifyErr := VerifyArtifactChecksum(artifactPath)
	report.Checksum = ChecksumRecord{Recorded: recorded, Actual: actual, Verified: verifyErr == nil}
	if verifyErr != nil {
		return fail(verifyErr)
	}
	if err := writeManifest(options.ArtifactDir, manifest{
		Artifact:            report.Backup.Artifact,
		ArtifactSHA256:      report.Backup.ArtifactSHA256,
		ArtifactBytes:       report.Backup.ArtifactBytes,
		PlaintextSHA256:     report.Backup.PlaintextSHA256,
		PlaintextBytes:      report.Backup.PlaintextBytes,
		KeyLabel:            report.Backup.KeyLabel,
		KeyDerivation:       report.Backup.KeyDerivation,
		SourceDatabase:      before.Database,
		SourceServerVersion: before.ServerVersion,
		SourceDatabaseBytes: before.DatabaseBytes,
		BackupElapsedMS:     report.Backup.ElapsedMS,
		CreatedAt:           backupStarted.UTC().Format(time.RFC3339),
	}); err != nil {
		return fail(err)
	}

	file, err := os.Open(artifactPath)
	if err != nil {
		return fail(fmt.Errorf("unable to reopen the backup artifact: %w", err))
	}
	defer file.Close()
	artifact, err := OpenArtifact(file, options.Key)
	if err != nil {
		return fail(err)
	}
	restoreStarted := time.Now()
	if err := options.Restore.Restore(ctx, options.Target, artifact, redactor); err != nil {
		return fail(err)
	}
	// Drain the artifact so the recorded plaintext digest is verified even
	// when the restore tool stopped reading before the end of the stream.
	if _, err := io.Copy(io.Discard, artifact); err != nil {
		return fail(fmt.Errorf("the restored plaintext does not match the recorded digest: %w", err))
	}
	report.Restore = RestoreRecord{
		PlaintextBytes:        artifact.PlaintextBytes(),
		PlaintextDigestVerify: true,
		ElapsedMS:             time.Since(restoreStarted).Milliseconds(),
		Invocation:            options.Restore.Describe(restoreArguments, options.Target, redactor),
	}

	targetAfter, err := Capture(ctx, targetConn, options.Target.DBName)
	if err != nil {
		return fail(err)
	}
	independent := true
	report.Target = Environment{Database: targetAfter.Database, ServerVersion: targetAfter.ServerVersion, DatabaseBytes: targetAfter.DatabaseBytes, CandleRows: targetAfter.CandleRows, TaskRows: targetAfter.TaskRows, IndependentTarget: &independent}
	if err := writeManifest(options.ArtifactDir, manifest{
		Artifact:                   report.Backup.Artifact,
		ArtifactSHA256:             report.Backup.ArtifactSHA256,
		ArtifactBytes:              report.Backup.ArtifactBytes,
		PlaintextSHA256:            report.Backup.PlaintextSHA256,
		PlaintextBytes:             report.Backup.PlaintextBytes,
		KeyLabel:                   report.Backup.KeyLabel,
		KeyDerivation:              report.Backup.KeyDerivation,
		SourceDatabase:             before.Database,
		SourceServerVersion:        before.ServerVersion,
		SourceDatabaseBytes:        before.DatabaseBytes,
		BackupElapsedMS:            report.Backup.ElapsedMS,
		RestoreTargetDatabase:      targetAfter.Database,
		RestoreTargetServerVersion: targetAfter.ServerVersion,
		RestoreElapsedMS:           report.Restore.ElapsedMS,
		CreatedAt:                  backupStarted.UTC().Format(time.RFC3339),
	}); err != nil {
		return fail(err)
	}

	sourceAfter, err := Capture(ctx, sourceConn, options.Source.DBName)
	if err != nil {
		return fail(err)
	}
	report.Reconciliation = Compare(before, targetAfter)
	report.SourceUnchanged = Compare(before, sourceAfter)
	if !report.Reconciliation.Consistent() {
		report.Failures = append(report.Failures, "the restored target does not match the source: "+redactor.String(report.Reconciliation.Summary()))
	}
	if !report.SourceUnchanged.Consistent() {
		report.Failures = append(report.Failures, "the source database changed during the drill: "+redactor.String(report.SourceUnchanged.Summary()))
	}
	if len(report.Failures) > 0 {
		return report, errors.New("the drill failed: " + report.Failures[0])
	}
	report.Verdict = VerdictPass
	return report, nil
}

// writeManifest stores the artifact metadata next to the artifact.
func writeManifest(directory string, record manifest) error {
	encoded, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return fmt.Errorf("backup manifest: %w", err)
	}
	if err := os.WriteFile(filepath.Join(directory, ManifestName), append(encoded, '\n'), 0o600); err != nil {
		return fmt.Errorf("backup manifest: %w", err)
	}
	return nil
}
