package itest

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/collect"
	"github.com/zengyufei/trade-keel/services/kline/internal/migrate"
	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
)

// collectSource is a fake OKX endpoint with a per combination override.
type collectSource struct {
	server *httptest.Server
	mu     sync.Mutex
	// mutate changes one row before it is served. It receives the bar and
	// the row and returns the row to serve.
	mutate func(instID, bar string, row []string) []string
}

// collectRows builds a descending series of rows for one instrument and bar.
func collectRows(instID, bar string) [][]string {
	base, step := int64(1796515200000), int64(86400000)
	switch bar {
	case "5m":
		base, step = 1796581200000, 300000
	}
	rows := make([][]string, 0, 500)
	for index := 0; index < 500; index++ {
		timestamp := base - int64(index)*step
		confirm := "1"
		if index == 0 {
			confirm = "0"
		}
		rows = append(rows, []string{
			strconv.FormatInt(timestamp, 10), "100", "110", "90", "105", "12.5", "12.5", "1250.5", confirm,
		})
	}
	return rows
}

// startCollectSource starts the fake endpoint.
func startCollectSource(t *testing.T) *collectSource {
	t.Helper()
	source := &collectSource{}
	source.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		query := request.URL.Query()
		instID := query.Get("instId")
		bar := query.Get("bar")
		all := collectRows(instID, bar)
		after, _ := strconv.ParseInt(query.Get("after"), 10, 64)
		page := make([][]string, 0, 100)
		for _, row := range all {
			timestamp, _ := strconv.ParseInt(row[0], 10, 64)
			if after > 0 && timestamp >= after {
				continue
			}
			source.mu.Lock()
			mutate := source.mutate
			source.mu.Unlock()
			if mutate != nil {
				row = mutate(instID, bar, row)
			}
			page = append(page, row)
			if len(page) == 100 {
				break
			}
		}
		writer.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(writer).Encode(map[string]any{"code": "0", "msg": "", "data": page})
	}))
	t.Cleanup(source.server.Close)
	return source
}

// setMutate installs the row override.
func (s *collectSource) setMutate(mutate func(instID, bar string, row []string) []string) {
	s.mu.Lock()
	s.mutate = mutate
	s.mu.Unlock()
}

// candleFingerprint hashes the stored rows so a rewrite can be detected even
// when the timestamps are equal.
func candleFingerprint(t *testing.T, conn *pgwire.Conn) string {
	t.Helper()
	result, err := conn.SimpleQuery(context.Background(),
		"SELECT md5(string_agg(open_time::text || ':' || state || ':' || revision::text || ':' || updated_at::text, ',' ORDER BY open_time)) FROM candle")
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Rows) == 0 {
		return ""
	}
	value, _ := result.Value(0, 0)
	return value
}

// TestCollectIntegration drives the collector against a real PostgreSQL
// server: the initial window, the idempotent second run, the revision on a
// changed candle and the refusal to regress a closed candle.
func TestCollectIntegration(t *testing.T) {
	env := loadEnvironment(t)
	admin := connect(t, env.connection(env.adminDB))
	database := "tk_test_" + env.runID + "_collect"
	execSQL(t, admin, "DROP DATABASE IF EXISTS "+database)
	execSQL(t, admin, "CREATE DATABASE "+database)
	t.Cleanup(func() {
		_, _ = admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+database+" WITH (FORCE)")
	})
	conn := connect(t, env.connection(database))
	ctx := context.Background()

	runner := migrate.New(conn, migrate.Default(), migrate.Options{Out: os.Stdout, Err: os.Stderr})
	if err := runner.Up(ctx); err != nil {
		t.Fatal(err)
	}
	if err := collect.VerifySchemaAtHead(ctx, conn); err != nil {
		t.Fatalf("the schema check must pass on a migrated database: %v", err)
	}

	source := startCollectSource(t)
	client, err := okx.NewClient(okx.ClientConfig{
		RestBaseURL:       source.server.URL,
		RequestTimeout:    10 * time.Second,
		RequestsPerSecond: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	instIDs := []string{"BTC-USDT", "ETH-USDT"}
	bars := []string{"5m", "1h", "4h", "1d"}
	var warnings strings.Builder
	collector := collect.New(collect.Options{
		Client:  client,
		Conn:    conn,
		InstIDs: instIDs,
		Bars:    bars,
		Warn:    &warnings,
		Info:    os.Stdout,
	})

	first, err := collector.SyncOnce(ctx)
	if err != nil {
		t.Fatalf("first sync: %v", err)
	}
	t.Logf("first sync: %s", first.String())
	wantRows := len(instIDs) * len(bars) * collect.InitialWindow
	if got := scalar(t, conn, "SELECT count(*) FROM candle"); got != strconv.Itoa(wantRows) {
		t.Fatalf("candle rows=%s, want %d", got, wantRows)
	}
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE revision <> 1"); got != "0" {
		t.Fatalf("rows with a revision other than 1: %s", got)
	}
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE trade_count IS NOT NULL"); got != "0" {
		t.Fatalf("rows with a trade count: %s", got)
	}
	// The #17 adjudication: a quote volume is a decimal string or NULL, never
	// a broken decimal and never an empty string.
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE quote_volume IS NOT NULL AND quote_volume !~ '^[0-9]+(\\.[0-9]+)?$'"); got != "0" {
		t.Fatalf("rows with an invalid quote volume: %s", got)
	}
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE state <> 'closed'"); got != "0" {
		t.Fatalf("rows that are not closed: %s", got)
	}
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE bar = '1d' AND to_char(open_time AT TIME ZONE 'UTC', 'HH24:MI:SS') <> '00:00:00'"); got != "0" {
		t.Fatalf("daily rows that do not open at 00:00 UTC: %s", got)
	}
	for _, bar := range []string{"5m", "1h", "4h"} {
		if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE bar = '"+bar+"'"); got != strconv.Itoa(len(instIDs)*collect.InitialWindow) {
			t.Fatalf("bar %s rows=%s, want %d", bar, got, len(instIDs)*collect.InitialWindow)
		}
	}

	fingerprint := candleFingerprint(t, conn)
	second, err := collector.SyncOnce(ctx)
	if err != nil {
		t.Fatalf("second sync: %v", err)
	}
	t.Logf("second sync: %s", second.String())
	if got := scalar(t, conn, "SELECT count(*) FROM candle"); got != strconv.Itoa(wantRows) {
		t.Fatalf("candle rows after the second sync=%s, want %d", got, wantRows)
	}
	if second.Written != 0 {
		t.Fatalf("the second sync wrote %d rows", second.Written)
	}
	if second.NoOp != wantRows {
		t.Fatalf("the second sync reported %d no-ops, want %d", second.NoOp, wantRows)
	}
	if after := candleFingerprint(t, conn); after != fingerprint {
		t.Fatalf("the second sync changed the stored rows: %s -> %s", fingerprint, after)
	}
}

// TestCollectRevisionIntegration proves the revision semantics against a real
// PostgreSQL server: a changed candle gets the next revision, an identical
// candle is a no-op, and a closed candle never regresses to provisional.
func TestCollectRevisionIntegration(t *testing.T) {
	env := loadEnvironment(t)
	admin := connect(t, env.connection(env.adminDB))
	database := "tk_test_" + env.runID + "_revision"
	execSQL(t, admin, "DROP DATABASE IF EXISTS "+database)
	execSQL(t, admin, "CREATE DATABASE "+database)
	t.Cleanup(func() {
		_, _ = admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+database+" WITH (FORCE)")
	})
	conn := connect(t, env.connection(database))
	ctx := context.Background()
	runner := migrate.New(conn, migrate.Default(), migrate.Options{Out: os.Stdout, Err: os.Stderr})
	if err := runner.Up(ctx); err != nil {
		t.Fatal(err)
	}

	source := startCollectSource(t)
	client, err := okx.NewClient(okx.ClientConfig{
		RestBaseURL:       source.server.URL,
		RequestTimeout:    10 * time.Second,
		RequestsPerSecond: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	var warnings strings.Builder
	collector := collect.New(collect.Options{
		Client:  client,
		Conn:    conn,
		InstIDs: []string{"BTC-USDT"},
		Bars:    []string{"5m"},
		Warn:    &warnings,
		Info:    os.Stdout,
	})
	if _, err := collector.SyncOnce(ctx); err != nil {
		t.Fatal(err)
	}
	target := "2026-12-06T18:15:00Z"
	if got := scalar(t, conn, "SELECT revision FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+target+"'"); got != "1" {
		t.Fatalf("revision=%s, want 1", got)
	}
	before := scalar(t, conn, "SELECT updated_at FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+target+"'")

	time.Sleep(50 * time.Millisecond)
	source.setMutate(func(instID, bar string, row []string) []string {
		if row[0] == "1796580900000" {
			changed := make([]string, len(row))
			copy(changed, row)
			changed[4] = "106"
			return changed
		}
		return row
	})
	third, err := collector.SyncOnce(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("third sync: %s", third.String())
	if third.Written != 1 {
		t.Fatalf("the third sync wrote %d rows, want 1", third.Written)
	}
	if got := scalar(t, conn, "SELECT revision FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+target+"'"); got != "2" {
		t.Fatalf("revision=%s, want 2", got)
	}
	if got := scalar(t, conn, "SELECT close FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+target+"'"); got != "106" {
		t.Fatalf("close=%s, want 106", got)
	}
	after := scalar(t, conn, "SELECT updated_at FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+target+"'")
	if after == before {
		t.Fatalf("the revised row kept its updated_at: %s", after)
	}

	// A provisional row is only observed by a poll, so the regression is
	// exercised through PollOnce: the poll reports the closed candle as
	// provisional and the stored closed row must survive.
	time.Sleep(50 * time.Millisecond)
	source.setMutate(func(instID, bar string, row []string) []string {
		if row[0] == "1796580900000" {
			changed := make([]string, len(row))
			copy(changed, row)
			changed[8] = "0"
			return changed
		}
		return row
	})
	warnings.Reset()
	poll, err := collector.PollOnce(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("poll: %s", poll.String())
	if got := scalar(t, conn, "SELECT state FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+target+"'"); got != "closed" {
		t.Fatalf("state=%s, want closed", got)
	}
	if got := scalar(t, conn, "SELECT revision FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+target+"'"); got != "2" {
		t.Fatalf("revision=%s, want 2", got)
	}
	if !strings.Contains(warnings.String(), "must not regress to provisional") {
		t.Fatalf("the regression must be reported: %q", warnings.String())
	}
	// The poll stores the forming candle as provisional.
	if got := scalar(t, conn, "SELECT state FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '2026-12-06T18:20:00Z'"); got != "provisional" {
		t.Fatalf("state=%s, want provisional", got)
	}
	if got := scalar(t, conn, "SELECT revision FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '2026-12-06T18:20:00Z'"); got != "1" {
		t.Fatalf("revision=%s, want 1", got)
	}
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE trade_count IS NOT NULL"); got != "0" {
		t.Fatalf("rows with a trade count: %s", got)
	}
}
