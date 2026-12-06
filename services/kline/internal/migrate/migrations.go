// Package migrate applies the embedded K1 schema versions. Every version ships
// a reviewable Up/Down pair, runs inside a single transaction while holding a
// session advisory lock, and records its checksums in schema_migration.
package migrate

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"sort"
)

//go:embed sql/*.sql
var sqlFiles embed.FS

// Migration is one reviewable schema version.
type Migration struct {
	Version int
	Name    string
	Up      string
	Down    string
	// DownObjects lists the objects the Down statement drops, in drop order,
	// so the runner can print them with their row counts before executing.
	DownObjects []string
}

// ChecksumUp is the SHA-256 of the embedded Up statement.
func (m Migration) ChecksumUp() string { return Checksum(m.Up) }

// ChecksumDown is the SHA-256 of the embedded Down statement.
func (m Migration) ChecksumDown() string { return Checksum(m.Down) }

// Checksum is the recorded checksum form: lowercase SHA-256 hex.
func Checksum(sql string) string {
	sum := sha256.Sum256([]byte(sql))
	return hex.EncodeToString(sum[:])
}

// Default returns the migrations embedded in this binary, ordered by version.
func Default() []Migration {
	migrations := []Migration{{
		Version:     1,
		Name:        "k1_schema_v1",
		Up:          mustRead("sql/0001_k1_schema_v1.up.sql"),
		Down:        mustRead("sql/0001_k1_schema_v1.down.sql"),
		DownObjects: []string{"backfill_cursor", "collect_task", "candle"},
	}}
	if err := Validate(migrations); err != nil {
		panic(err)
	}
	return migrations
}

// Validate rejects duplicate, non-positive or unordered versions.
func Validate(migrations []Migration) error {
	seen := map[int]bool{}
	previous := 0
	for _, migration := range migrations {
		if migration.Version < 1 {
			return fmt.Errorf("migration version %d must be positive", migration.Version)
		}
		if seen[migration.Version] {
			return fmt.Errorf("duplicate migration version %d", migration.Version)
		}
		if migration.Version <= previous {
			return fmt.Errorf("migration version %d is out of order", migration.Version)
		}
		if migration.Name == "" || migration.Up == "" || migration.Down == "" {
			return fmt.Errorf("migration version %d is incomplete", migration.Version)
		}
		seen[migration.Version] = true
		previous = migration.Version
	}
	return nil
}

// Head returns the highest known version, or 0 when there are none.
func Head(migrations []Migration) int {
	versions := make([]int, 0, len(migrations))
	for _, migration := range migrations {
		versions = append(versions, migration.Version)
	}
	sort.Ints(versions)
	if len(versions) == 0 {
		return 0
	}
	return versions[len(versions)-1]
}

func mustRead(name string) string {
	data, err := sqlFiles.ReadFile(name)
	if err != nil {
		panic(fmt.Sprintf("migrate: embedded %s is missing: %v", name, err))
	}
	return string(data)
}
