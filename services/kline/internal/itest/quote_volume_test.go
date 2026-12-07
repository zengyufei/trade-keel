package itest

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/collect"
	"github.com/zengyufei/trade-keel/services/kline/internal/migrate"
	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// TestCollectQuoteVolumeAdjudication proves the #17 quote volume ruling
// against a real PostgreSQL server.
//
// A missing quote volume keeps the row: the candle is stored and its
// quote_volume column reads back as NULL. A quote volume that is present but
// invalid rejects the whole row: nothing is written for that candle_key, so
// the record never appears in the database. trade_count is always NULL,
// because K1 does not collect it.
func TestCollectQuoteVolumeAdjudication(t *testing.T) {
	env := loadEnvironment(t)
	admin := connect(t, env.connection(env.adminDB))
	database := "tk_test_" + env.runID + "_quotevolume"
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
	// The fake source serves 5m rows that open at 18:20:00Z and step back by
	// five minutes. Two of them carry a quote volume the source does not
	// have to provide: one without any value and one with a broken value.
	const (
		missingTimestamp = "1796580900000" // 2026-12-06T18:15:00Z
		invalidTimestamp = "1796580600000" // 2026-12-06T18:10:00Z
		missingOpenTime  = "2026-12-06T18:15:00Z"
		invalidOpenTime  = "2026-12-06T18:10:00Z"
	)
	source.setMutate(func(instID, bar string, row []string) []string {
		switch row[0] {
		case missingTimestamp:
			changed := make([]string, len(row))
			copy(changed, row)
			changed[7] = ""
			return changed
		case invalidTimestamp:
			changed := make([]string, len(row))
			copy(changed, row)
			changed[7] = "-1"
			return changed
		}
		return row
	})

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
	stats, err := collector.SyncOnce(ctx)
	if err != nil {
		t.Fatalf("sync: %v", err)
	}
	t.Logf("sync: %s", stats.String())
	if stats.Rejected != 1 {
		t.Fatalf("rejected rows=%d, want 1", stats.Rejected)
	}
	if !strings.Contains(warnings.String(), "quote_volume") {
		t.Fatalf("the invalid quote volume must be reported: %q", warnings.String())
	}
	t.Logf("warning: %s", strings.TrimSpace(warnings.String()))

	// Case one: the row without a quote volume is stored and its
	// quote_volume column reads back as NULL.
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+missingOpenTime+"'"); got != "1" {
		t.Fatalf("rows for the missing quote volume key=%s, want 1", got)
	}
	if got := scalar(t, conn, "SELECT quote_volume IS NULL FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+missingOpenTime+"'"); got != "t" {
		t.Fatalf("quote_volume IS NULL=%s, want t", got)
	}
	if got := scalar(t, conn, "SELECT trade_count IS NULL FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+missingOpenTime+"'"); got != "t" {
		t.Fatalf("trade_count IS NULL=%s, want t", got)
	}
	if got := scalar(t, conn, "SELECT state || '/' || revision || '/' || open || '/' || high || '/' || low || '/' || close || '/' || volume "+
		"FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+missingOpenTime+"'"); got != "closed/1/100/110/90/105/12.5" {
		t.Fatalf("the stored row changed: %s", got)
	}
	row, present, err := store.ReadCandle(ctx, conn, "okx", "BTC-USDT", "5m", missingOpenTime)
	if err != nil || !present {
		t.Fatalf("read candle present=%v err=%v", present, err)
	}
	if row.QuoteVolume != nil {
		t.Fatalf("quote_volume must read back as NULL, got %q", *row.QuoteVolume)
	}
	if row.TradeCount != nil {
		t.Fatalf("trade_count must read back as NULL, got %d", *row.TradeCount)
	}
	t.Logf("missing quote volume: open_time=%s state=%s quote_volume=NULL trade_count=NULL", row.OpenTime, row.State)

	// Case two: the row with an invalid quote volume is rejected as a whole,
	// so nothing is written for its candle_key.
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE inst_id = 'BTC-USDT' AND bar = '5m' AND open_time = '"+invalidOpenTime+"'"); got != "0" {
		t.Fatalf("rows for the invalid quote volume key=%s, want 0", got)
	}
	if _, present, err := store.ReadCandle(ctx, conn, "okx", "BTC-USDT", "5m", invalidOpenTime); err != nil || present {
		t.Fatalf("the rejected candle must not be readable: present=%v err=%v", present, err)
	}
	t.Logf("invalid quote volume: open_time=%s rows=0 (the whole row was rejected)", invalidOpenTime)

	// The rest of the window is untouched and no row carries a trade count
	// or a broken quote volume.
	if got := scalar(t, conn, "SELECT count(*) FROM candle"); got != "200" {
		t.Fatalf("candle rows=%s, want 200", got)
	}
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE trade_count IS NOT NULL"); got != "0" {
		t.Fatalf("rows with a trade count: %s", got)
	}
	if got := scalar(t, conn, "SELECT count(*) FROM candle WHERE quote_volume IS NOT NULL AND quote_volume !~ '^[0-9]+(\\.[0-9]+)?$'"); got != "0" {
		t.Fatalf("rows with an invalid quote volume: %s", got)
	}
	t.Logf("stored rows=%s, every trade_count is NULL, every quote_volume is a decimal or NULL",
		scalar(t, conn, "SELECT count(*) FROM candle"))
}
