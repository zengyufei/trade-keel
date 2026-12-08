package drill

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
)

// The two ways the drill reaches pg_dump and pg_restore.
const (
	// ConnectTCP connects over the network with the database secret from the
	// environment. The secret never reaches the argument vector.
	ConnectTCP = "tcp"
	// ConnectSocket connects over the local socket of the tool host, which is
	// how a tool inside a container reaches its own PostgreSQL server.
	ConnectSocket = "socket"
)

var (
	// pg_dump writes to the standard output when --file is absent, and
	// pg_restore reads the standard input when it is given no file.
	dumpArguments    = []string{"--format=custom", "--no-owner", "--no-privileges"}
	restoreArguments = []string{"--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction"}
)

// ToolSpec describes how the drill reaches pg_dump and pg_restore. Program is
// the executable, and Args are the arguments that come before the tool
// arguments: `docker exec -i <container> pg_dump` reaches a tool that only
// exists inside the database container, while the default `pg_dump` runs the
// client directly on the host.
type ToolSpec struct {
	Program string
	Args    []string
	Connect string
	SSLMode string
	Secret  string
}

// arguments builds the full argument vector for one tool invocation.
func (t ToolSpec) arguments(toolArguments []string, database config.Database) []string {
	arguments := make([]string, 0, len(t.Args)+len(toolArguments)+4)
	arguments = append(arguments, t.Args...)
	arguments = append(arguments, toolArguments...)
	arguments = append(arguments, "--dbname="+database.DBName, "--username="+database.User)
	if t.Connect != ConnectSocket {
		arguments = append(arguments, "--host="+database.Host, "--port="+strconv.Itoa(database.Port))
	}
	return arguments
}

// command builds the exec.Cmd for one tool invocation.
func (t ToolSpec) command(ctx context.Context, toolArguments []string, database config.Database) *exec.Cmd {
	command := exec.CommandContext(ctx, t.Program, t.arguments(toolArguments, database)...)
	var environment []string
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "PG") || strings.HasPrefix(entry, "TRADE_KEEL_DB_PASSWORD=") || strings.HasPrefix(entry, "TRADE_KEEL_BACKUP_KEY=") {
			continue
		}
		environment = append(environment, entry)
	}
	environment = append(environment, "PGCLIENTENCODING=UTF8", "PGCONNECT_TIMEOUT=30", "PGPASSFILE=/dev/null")
	if t.Connect != ConnectSocket {
		environment = append(environment, "PGPASSWORD="+t.Secret, "PGSSLMODE="+t.SSLMode)
	}
	command.Env = environment
	return command
}

// Describe renders the invocation for the evidence pack. The secret is never
// part of the argument vector, so only the host and the port are redacted.
func (t ToolSpec) Describe(toolArguments []string, database config.Database, redactor *Redactor) string {
	line := t.Program + " " + strings.Join(t.arguments(toolArguments, database), " ")
	if redactor == nil {
		return line
	}
	return redactor.String(line)
}

// Dump streams a logical backup of the database into the writer and returns
// the number of plaintext bytes. The dump is written to the standard output
// of the tool, so it never lands on the disk before it is encrypted.
func (t ToolSpec) Dump(ctx context.Context, database config.Database, out io.Writer, redactor *Redactor) (int64, error) {
	command := t.command(ctx, dumpArguments, database)
	counter := &countingWriter{writer: out}
	command.Stdout = counter
	stderr := &bytes.Buffer{}
	command.Stderr = stderr
	if err := command.Run(); err != nil {
		return counter.written, fmt.Errorf("the logical backup failed: %s: %w", redactor.String(strings.TrimSpace(stderr.String())), err)
	}
	if counter.written == 0 {
		return 0, fmt.Errorf("the logical backup produced no output for %s", database.DBName)
	}
	return counter.written, nil
}

// Restore reads a logical backup from the reader and restores it into the
// database. Any tool error fails the restore; it is never downgraded.
func (t ToolSpec) Restore(ctx context.Context, database config.Database, in io.Reader, redactor *Redactor) error {
	command := t.command(ctx, restoreArguments, database)
	command.Stdin = in
	stderr := &bytes.Buffer{}
	command.Stderr = stderr
	if err := command.Run(); err != nil {
		return fmt.Errorf("the restore failed: %s: %w", redactor.String(strings.TrimSpace(stderr.String())), err)
	}
	return nil
}

// countingWriter counts the bytes that pass through it.
type countingWriter struct {
	writer  io.Writer
	written int64
}

// Write counts and forwards the bytes.
func (c *countingWriter) Write(p []byte) (int, error) {
	written, err := c.writer.Write(p)
	c.written += int64(written)
	return written, err
}
