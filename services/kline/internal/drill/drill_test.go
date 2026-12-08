package drill

import (
	"strings"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/config"
)

func database(name string, port int) config.Database {
	return config.Database{Host: "127.0.0.1", Port: port, DBName: name, User: "kline", SSLMode: "disable"}
}

func TestValidateIsolationRejectsUnsafeTargets(t *testing.T) {
	source := database("tk_test_issue23_source", 15432)
	cases := []struct {
		name   string
		target config.Database
		want   string
	}{
		{"same database", database("tk_test_issue23_source", 25432), "is the source database"},
		{"production name", database("tk_prod_kline", 25432), "not labelled as an independent test database"},
		{"same endpoint", database("tk_test_issue23_restore_target", 15432), "shares the source endpoint"},
		{"empty name", database("", 25432), "no database name"},
	}
	for _, testCase := range cases {
		err := ValidateIsolation(source, testCase.target)
		if err == nil {
			t.Fatalf("%s: the drill accepted an unsafe restore target", testCase.name)
		}
		if !strings.Contains(err.Error(), testCase.want) {
			t.Fatalf("%s: unexpected error %q", testCase.name, err.Error())
		}
	}
}

func TestValidateIsolationAcceptsAnIndependentTarget(t *testing.T) {
	source := database("tk_test_issue23_source", 15432)
	target := database("tk_test_issue23_restore_target", 25432)
	if err := ValidateIsolation(source, target); err != nil {
		t.Fatalf("an independent target was rejected: %v", err)
	}
}

func TestArtifactNameIsUniquePerRun(t *testing.T) {
	started := time.Date(2026, 12, 8, 9, 30, 0, 0, time.UTC)
	name := artifactName("tk_test_issue23_source", started)
	if name != "tk_test_issue23_source-20261208T093000Z.tkbk" {
		t.Fatalf("unexpected artifact name %q", name)
	}
}

func TestToolSpecArgumentsNeverCarryTheSecret(t *testing.T) {
	spec := ToolSpec{Program: "pg_dump", Connect: ConnectTCP, SSLMode: "disable", Secret: "synthetic-secret-for-tests"}
	arguments := spec.arguments(dumpArguments, database("tk_test_issue23_source", 15432))
	joined := strings.Join(arguments, " ")
	if strings.Contains(joined, "synthetic-secret-for-tests") {
		t.Fatalf("the secret reached the argument vector: %s", joined)
	}
	if !strings.Contains(joined, "--dbname=tk_test_issue23_source") || !strings.Contains(joined, "--port=15432") {
		t.Fatalf("the connection arguments are incomplete: %s", joined)
	}
	socket := ToolSpec{Program: "docker", Args: []string{"exec", "-i", "tk23-source", "pg_dump"}, Connect: ConnectSocket}
	arguments = socket.arguments(dumpArguments, database("tk_test_issue23_source", 15432))
	joined = strings.Join(arguments, " ")
	if strings.Contains(joined, "--host") || strings.Contains(joined, "--port") {
		t.Fatalf("a socket connection must not carry a host or a port: %s", joined)
	}
	if !strings.HasPrefix(joined, "exec -i tk23-source pg_dump --format=custom") {
		t.Fatalf("the wrapper arguments were not preserved: %s", joined)
	}
}
