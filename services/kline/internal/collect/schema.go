package collect

import (
	"context"
	"fmt"
	"strconv"

	"github.com/zengyufei/trade-keel/services/kline/internal/migrate"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

// VerifySchemaAtHead checks that the database already carries the schema this
// binary expects. It never migrates: the operator runs `kline migrate up`.
func VerifySchemaAtHead(ctx context.Context, conn *pgwire.Conn) error {
	migrations := migrate.Default()
	head := migrate.Head(migrations)

	result, err := conn.SimpleQuery(ctx, "SELECT to_regclass('schema_migration') IS NOT NULL")
	if err != nil {
		return fmt.Errorf("schema check: %w", err)
	}
	if len(result.Rows) == 0 {
		return fmt.Errorf("schema check: schema_migration is absent; run `kline migrate up` first")
	}
	present, _ := result.Value(0, 0)
	if present != "t" {
		return fmt.Errorf("schema check: schema_migration is absent; run `kline migrate up` first")
	}

	applied, err := conn.SimpleQuery(ctx,
		"SELECT version, name, checksum_up, checksum_down FROM schema_migration ORDER BY version")
	if err != nil {
		return fmt.Errorf("schema check: %w", err)
	}
	current := 0
	for index := range applied.Rows {
		versionText, _ := applied.Value(index, 0)
		version, err := strconv.Atoi(versionText)
		if err != nil {
			return fmt.Errorf("schema check: version %q is not an integer", versionText)
		}
		migration, ok := findMigration(migrations, version)
		if !ok {
			return fmt.Errorf("schema check: applied version %d is unknown to this binary; run `kline migrate up` first", version)
		}
		checksumUp, _ := applied.Value(index, 2)
		checksumDown, _ := applied.Value(index, 3)
		if checksumUp != migration.ChecksumUp() {
			return &migrate.DriftError{
				Version: version, Name: migration.Name, Field: "checksum_up",
				Recorded: checksumUp, Embedded: migration.ChecksumUp(),
			}
		}
		if checksumDown != migration.ChecksumDown() {
			return &migrate.DriftError{
				Version: version, Name: migration.Name, Field: "checksum_down",
				Recorded: checksumDown, Embedded: migration.ChecksumDown(),
			}
		}
		if version > current {
			current = version
		}
	}
	if current != head {
		return fmt.Errorf("schema check: schema is at version %d but this binary needs %d; run `kline migrate up` first",
			current, head)
	}
	return nil
}

// findMigration returns the migration with the given version.
func findMigration(migrations []migrate.Migration, version int) (migrate.Migration, bool) {
	for _, migration := range migrations {
		if migration.Version == version {
			return migration, true
		}
	}
	return migrate.Migration{}, false
}
