package itest

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/consumer"
	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// TestRestHistoryQueryIntegration drives the REST history query of the
// market data contract against a real PostgreSQL server. The fixtures are
// synthetic market data with a deliberate hole, so the coverage and the
// missing interval are checked against the stored rows.
func TestRestHistoryQueryIntegration(t *testing.T) {
	env := loadEnvironment(t)
	admin := connect(t, env.connection(env.adminDB))
	database := "tk_test_" + env.runID + "_rest"
	execSQL(t, admin, "DROP DATABASE IF EXISTS "+database)
	execSQL(t, admin, "CREATE DATABASE "+database)
	t.Cleanup(func() { _, _ = admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+database+" WITH (FORCE)") })
	t.Logf("server=%s", scalar(t, admin, "SHOW server_version"))
	t.Logf("database=%s", database)

	binary := buildBinary(t, env.repoRoot)
	configPath := writeConfig(t, env, database)
	up := runCLI(t, binary, configPath, "migrate", "up")
	requireCode(t, up, 0, "migrate up on the isolated test database")

	conn := connect(t, env.connection(database))
	now := time.Now().UTC()
	aligned := now.Truncate(time.Hour)
	start := aligned.Add(-3 * time.Hour)
	end := aligned

	// The fixtures keep the first bar and drop the second one, so the
	// query must report the missing interval instead of hiding it.
	written := []store.Candle{
		{
			Exchange: "okx", InstID: "BTC-USDT-SWAP", Bar: "1h",
			OpenTime: start.Format(time.RFC3339), State: contract.StateClosed,
			Open: "100.0", High: "101.0", Low: "99.0", Close: "100.5", Volume: "12.5",
		},
		{
			Exchange: "okx", InstID: "BTC-USDT-SWAP", Bar: "1h",
			OpenTime: aligned.Add(-time.Hour).Format(time.RFC3339), State: contract.StateClosed,
			Open: "102.0", High: "103.0", Low: "101.0", Close: "102.5", Volume: "13.5",
		},
	}
	for _, candle := range written {
		result, err := store.WriteCandle(context.Background(), conn, candle)
		if err != nil {
			t.Fatalf("write candle: %v", err)
		}
		if result.Outcome != store.OutcomeWritten {
			t.Fatalf("the candle was not written: %+v", result)
		}
	}
	// A provisional candle fills the hole for a query that reads every
	// state, and it must never appear in a closed only answer.
	for _, candle := range []store.Candle{
		{
			Exchange: "okx", InstID: "BTC-USDT-SWAP", Bar: "1h",
			OpenTime: start.Add(time.Hour).Format(time.RFC3339), State: contract.StateProvisional,
			Open: "102.0", High: "102.5", Low: "101.5", Close: "102.2", Volume: "2.5",
		},
		// A second instrument and a second bar must never leak into
		// the answer of the first one.
		{
			Exchange: "okx", InstID: "ETH-USDT-SWAP", Bar: "1h",
			OpenTime: start.Format(time.RFC3339), State: contract.StateClosed,
			Open: "7.0", High: "7.1", Low: "6.9", Close: "7.05", Volume: "1.5",
		},
		{
			Exchange: "okx", InstID: "BTC-USDT-SWAP", Bar: "5m",
			OpenTime: start.Format(time.RFC3339), State: contract.StateClosed,
			Open: "100.0", High: "101.0", Low: "99.0", Close: "100.5", Volume: "1.5",
		},
		{
			Exchange: "okx", InstID: "BTC-USDT", Bar: "1h",
			OpenTime: start.Format(time.RFC3339), State: contract.StateClosed,
			Open: "100.0", High: "101.0", Low: "99.0", Close: "100.6", Volume: "1.5",
		},
		{
			Exchange: "okx", InstID: "BTC-USDT-SWAP", Bar: "1h",
			OpenTime: end.Format(time.RFC3339), State: contract.StateProvisional,
			Open: "100.0", High: "101.0", Low: "99.0", Close: "100.7", Volume: "1.5",
		},
	} {
		if _, err := store.WriteCandle(context.Background(), conn, candle); err != nil {
			t.Fatalf("write candle: %v", err)
		}
	}
	stored := scalar(t, conn, "SELECT count(*) FROM candle")
	if stored != "7" {
		t.Fatalf("the database holds %s candles, want 7", stored)
	}

	baseURL := startServer(t, binary, configPath)
	window := fmt.Sprintf("exchange=okx&category=SWAP&instId=BTC-USDT-SWAP&bar=1h&start=%s&end=%s&only_closed=true",
		start.Format(time.RFC3339), end.Format(time.RFC3339))

	t.Run("the answer matches the stored data", func(t *testing.T) {
		status, payload := request(t, baseURL, window, map[string]string{contract.VersionHeader: contract.Version})
		if status != http.StatusOK {
			t.Fatalf("the status is %d: %s", status, payload)
		}
		var response contract.Response
		if err := json.Unmarshal(payload, &response); err != nil {
			t.Fatal(err)
		}
		if response.Query != (contract.Query{Exchange: "okx", Category: "SWAP", InstID: "BTC-USDT-SWAP", Bar: "1h", Start: start.Format(time.RFC3339), End: end.Format(time.RFC3339), OnlyClosed: true}) {
			t.Fatalf("unexpected query echo: %+v", response.Query)
		}
		if len(response.Candles) != 2 {
			t.Fatalf("the answer carries %d candles", len(response.Candles))
		}
		if response.Candles[0].OpenTime != start.Format(time.RFC3339) {
			t.Fatalf("the first candle opens at %q", response.Candles[0].OpenTime)
		}
		if response.Candles[0].CloseTime != start.Add(time.Hour).Format(time.RFC3339) {
			t.Fatalf("the first candle closes at %q", response.Candles[0].CloseTime)
		}
		if response.Candles[0].Close != "100.5" || response.Candles[0].Volume != "12.5" {
			t.Fatalf("the first candle carries %+v", response.Candles[0])
		}
		if response.Candles[0].State != contract.StateClosed {
			t.Fatalf("the state is %q", response.Candles[0].State)
		}
		if response.Candles[1].OpenTime != aligned.Add(-time.Hour).Format(time.RFC3339) {
			t.Fatalf("the second candle opens at %q", response.Candles[1].OpenTime)
		}
		if response.Candles[0].QuoteVolume != nil || response.Candles[0].TradeCount != nil {
			t.Fatalf("the candle carries values the collector never wrote: %+v", response.Candles[0])
		}
		rows := query(t, conn, "SELECT to_char(open_time AT TIME ZONE 'UTC','YYYY-MM-DD')"+
			" || 'T' || to_char(open_time AT TIME ZONE 'UTC','HH24:MI:SS') || 'Z', close, volume"+
			" FROM candle WHERE exchange = 'okx' AND inst_id = 'BTC-USDT-SWAP' AND bar = '1h'"+
			" AND state = 'closed' ORDER BY open_time")
		if len(rows.Rows) != 2 {
			t.Fatalf("the database holds %d closed rows of the channel", len(rows.Rows))
		}
		for index := range rows.Rows {
			openTime, _ := rows.Value(index, 0)
			closeValue, _ := rows.Value(index, 1)
			volume, _ := rows.Value(index, 2)
			if response.Candles[index].OpenTime != openTime {
				t.Fatalf("the answer carries %q, the row carries %q", response.Candles[index].OpenTime, openTime)
			}
			if response.Candles[index].Close != closeValue || response.Candles[index].Volume != volume {
				t.Fatalf("the answer carries %+v, the row carries %q and %q", response.Candles[index], closeValue, volume)
			}
		}
	})

	t.Run("concurrent requests use one database session safely", func(t *testing.T) {
		for index := 0; index < 8; index++ {
			t.Run(fmt.Sprint(index), func(t *testing.T) {
				t.Parallel()
				status, payload := request(t, baseURL, window, nil)
				var response contract.Response
				if status != http.StatusOK || json.Unmarshal(payload, &response) != nil || len(response.Candles) != 2 {
					t.Fatalf("unexpected history response: %d %s", status, payload)
				}
			})
		}
	})

	t.Run("the answer reports the missing interval", func(t *testing.T) {
		before := time.Now()
		status, payload := request(t, baseURL, window, nil)
		after := time.Now()
		if status != http.StatusOK {
			t.Fatalf("the status is %d: %s", status, payload)
		}
		var response contract.Response
		if err := json.Unmarshal(payload, &response); err != nil {
			t.Fatal(err)
		}
		if len(response.Coverage.Gaps) != 1 {
			t.Fatalf("the answer carries %d gaps", len(response.Coverage.Gaps))
		}
		gap := response.Coverage.Gaps[0]
		if gap.From != start.Add(time.Hour).Format(time.RFC3339) || gap.To != aligned.Add(-time.Hour).Format(time.RFC3339) {
			t.Fatalf("the gap is %+v", gap)
		}
		if response.Coverage.CoveredRatio != 2.0/3.0 {
			t.Fatalf("the covered ratio is %v", response.Coverage.CoveredRatio)
		}
		if response.Freshness.LastClosedOpenTime == nil ||
			*response.Freshness.LastClosedOpenTime != aligned.Add(-time.Hour).Format(time.RFC3339) {
			t.Fatalf("the newest closed candle is %v", response.Freshness.LastClosedOpenTime)
		}
		if response.Freshness.DataAgeMS == nil || *response.Freshness.DataAgeMS < before.Sub(aligned).Milliseconds() ||
			*response.Freshness.DataAgeMS > after.Sub(aligned).Milliseconds() {
			t.Fatalf("the data age is %v", response.Freshness.DataAgeMS)
		}
		switch response.Freshness.Health {
		case contract.HealthHealthy, contract.HealthDelayed, contract.HealthStale, contract.HealthUnavailable:
		default:
			t.Fatalf("the health is %q", response.Freshness.Health)
		}
	})

	t.Run("an empty range is answered with the whole interval missing", func(t *testing.T) {
		empty := fmt.Sprintf("exchange=okx&category=SWAP&instId=BTC-USDT-SWAP&bar=1h&start=%s&end=%s",
			start.Add(-10*time.Hour).Format(time.RFC3339), start.Add(-9*time.Hour).Format(time.RFC3339))
		status, payload := request(t, baseURL, empty, nil)
		if status != http.StatusOK {
			t.Fatalf("the status is %d: %s", status, payload)
		}
		var response contract.Response
		if err := json.Unmarshal(payload, &response); err != nil {
			t.Fatal(err)
		}
		if len(response.Candles) != 0 {
			t.Fatalf("the answer carries %d candles", len(response.Candles))
		}
		if response.Candles == nil || response.Coverage.CoveredRatio != 0 {
			t.Fatalf("the covered ratio is %v", response.Coverage.CoveredRatio)
		}
		if len(response.Coverage.Gaps) != 1 {
			t.Fatalf("the answer carries %d gaps", len(response.Coverage.Gaps))
		}
		if response.Coverage.Gaps[0] != (contract.Gap{From: start.Add(-10 * time.Hour).Format(time.RFC3339), To: start.Add(-9 * time.Hour).Format(time.RFC3339)}) {
			t.Fatalf("unexpected empty-range gap: %+v", response.Coverage.Gaps)
		}
	})

	t.Run("an over sized range is refused instead of truncated", func(t *testing.T) {
		wide := fmt.Sprintf("exchange=okx&category=SWAP&instId=BTC-USDT-SWAP&bar=5m&start=%s&end=%s&limit=2",
			start.Format(time.RFC3339), end.Format(time.RFC3339))
		status, payload := request(t, baseURL, wide, nil)
		if status != http.StatusBadRequest {
			t.Fatalf("the status is %d: %s", status, payload)
		}
		if code := errorCode(t, payload); code != contract.CodeRangeTooLarge {
			t.Fatalf("the code is %q", code)
		}
	})

	t.Run("a query that reads every state sees the provisional candle", func(t *testing.T) {
		every := fmt.Sprintf("exchange=okx&category=SWAP&instId=BTC-USDT-SWAP&bar=1h&start=%s&end=%s&only_closed=false",
			start.Format(time.RFC3339), end.Format(time.RFC3339))
		status, payload := request(t, baseURL, every, nil)
		if status != http.StatusOK {
			t.Fatalf("the status is %d: %s", status, payload)
		}
		var response contract.Response
		if err := json.Unmarshal(payload, &response); err != nil {
			t.Fatal(err)
		}
		if len(response.Candles) != 3 {
			t.Fatalf("the answer carries %d candles", len(response.Candles))
		}
		if response.Candles[1].State != contract.StateProvisional {
			t.Fatalf("the second candle is %q", response.Candles[1].State)
		}
		if len(response.Coverage.Gaps) != 0 {
			t.Fatalf("the answer carries %d gaps", len(response.Coverage.Gaps))
		}
	})

	t.Run("an unknown instrument is refused", func(t *testing.T) {
		unknown := fmt.Sprintf("exchange=okx&category=SWAP&instId=DOGE-USDT&bar=1h&start=%s&end=%s",
			start.Format(time.RFC3339), end.Format(time.RFC3339))
		status, payload := request(t, baseURL, unknown, nil)
		if status != http.StatusNotFound {
			t.Fatalf("the status is %d: %s", status, payload)
		}
		if code := errorCode(t, payload); code != contract.CodeInstrumentNotFound {
			t.Fatalf("the code is %q", code)
		}
	})

	t.Run("an incompatible contract version is refused", func(t *testing.T) {
		status, payload := request(t, baseURL, window, map[string]string{contract.VersionHeader: "kline.contract/v2"})
		if status != http.StatusConflict {
			t.Fatalf("the status is %d: %s", status, payload)
		}
		if code := errorCode(t, payload); code != contract.CodeContractVersionUnsupported {
			t.Fatalf("the code is %q", code)
		}
	})

	t.Run("the contract consumer accepts the answer and refuses an incompatible one", func(t *testing.T) {
		status, payload := request(t, baseURL, window, nil)
		if status != http.StatusOK {
			t.Fatalf("the status is %d: %s", status, payload)
		}
		decision := consumer.Evaluate(payload)
		t.Logf("consumer decision: %s", decision)
		if !decision.UsableForNewRisk && decision.Reason != consumer.ReasonHealth {
			t.Fatalf("the consumer refused the answer: %s", decision)
		}
		incompatible := `{"contract_version":"kline.contract/v2","request_id":"r","generated_at":"2026-12-04T09:00:00Z",` +
			`"query":{"exchange":"okx","category":"SWAP","instId":"BTC-USDT-SWAP","bar":"1h","start":"2026-12-04T06:00:00Z",` +
			`"end":"2026-12-04T07:00:00Z","only_closed":true},"coverage":{"requested_start":"2026-12-04T06:00:00Z",` +
			`"requested_end":"2026-12-04T07:00:00Z","covered_ratio":1,"gaps":[]},"freshness":{"last_closed_open_time":null,` +
			`"data_age_ms":null,"health":"healthy"},"backfill":{"state":"idle","task_id":null},"candles":[]}`
		refused := consumer.Evaluate([]byte(incompatible))
		if refused.UsableForNewRisk || refused.Reason != consumer.ReasonVersionUnsupported {
			t.Fatalf("the consumer accepted an incompatible payload: %s", refused)
		}
	})
}

// startServer starts the query server on a port the operating system picks
// and returns its base url. The server is stopped when the test ends.
func startServer(t *testing.T, binary, configPath string) string {
	t.Helper()
	command := exec.Command(binary, "serve", "--config", configPath)
	command.Env = append(os.Environ(),
		"TRADE_KEEL_DB_PASSWORD="+os.Getenv("TRADE_KEEL_DB_PASSWORD"),
		"TRADE_KEEL_HTTP_PORT=0",
	)
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	command.Stderr = os.Stderr
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = command.Process.Kill()
		_ = command.Wait()
	})
	address := ""
	scanner := bufio.NewScanner(stdout)
	for scanner.Scan() {
		line := scanner.Text()
		t.Logf("server: %s", line)
		if strings.HasPrefix(line, "listening addr=") {
			address = strings.TrimPrefix(line, "listening addr=")
			break
		}
	}
	if address == "" {
		t.Fatal("the server did not report its address")
	}
	return "http://" + address
}

// request performs one history query and returns the status and the body.
func request(t *testing.T, baseURL, query string, headers map[string]string) (int, []byte) {
	t.Helper()
	httpRequest, err := http.NewRequest(http.MethodGet, baseURL+"/api/v1/klines?"+query, nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, value := range headers {
		httpRequest.Header.Set(name, value)
	}
	response, err := http.DefaultClient.Do(httpRequest)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return response.StatusCode, body
}

// errorCode reads the stable code of an error envelope.
func errorCode(t *testing.T, payload []byte) string {
	t.Helper()
	var envelope contract.ErrorResponse
	if err := json.Unmarshal(payload, &envelope); err != nil {
		t.Fatal(err)
	}
	return envelope.Error.Code
}
