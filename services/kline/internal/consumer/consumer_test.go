package consumer

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// repoFile finds a file of the repository. The consumer reads the contract
// samples of this package and the frozen samples of the contract directory,
// so the test walks up until it finds the file.
func repoFile(t *testing.T, parts ...string) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for {
		candidate := filepath.Join(append([]string{dir}, parts...)...)
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("%s was not found above the working directory", filepath.Join(parts...))
		}
		dir = parent
	}
}

// readSample reads a sample file.
func readSample(t *testing.T, parts ...string) []byte {
	t.Helper()
	data, err := os.ReadFile(repoFile(t, parts...))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestCompatibleSampleIsUsableForANewRiskDecision(t *testing.T) {
	payload := readSample(t, "services", "kline", "internal", "contract", "testdata", "samples", "compatible", "rest-1h.json")
	decision := Evaluate(payload)
	if !decision.UsableForNewRisk {
		t.Fatalf("the compatible sample was refused: %s", decision)
	}
	if decision.Reason != ReasonUsable {
		t.Fatalf("the reason is %q", decision.Reason)
	}
	if decision.ContractVersion != "kline.contract/v1" {
		t.Fatalf("the decision states the version %q", decision.ContractVersion)
	}
	if decision.CandleCount != 2 || decision.ClosedCount != 2 {
		t.Fatalf("the decision counts %d candles and %d closed ones", decision.CandleCount, decision.ClosedCount)
	}
}

func TestIncompatibleSampleIsRefusedForANewRiskDecision(t *testing.T) {
	payload := readSample(t, "services", "kline", "internal", "contract", "testdata", "samples", "incompatible", "rest-v2.json")
	decision := Evaluate(payload)
	if decision.UsableForNewRisk {
		t.Fatalf("the incompatible sample was accepted: %s", decision)
	}
	if decision.Reason != ReasonVersionUnsupported {
		t.Fatalf("the reason is %q", decision.Reason)
	}
}

// TestFrozenSamplesOfTheContractDirectoryAreRefused reads the samples the
// contract directory keeps for the offline check. The consumer must refuse
// every one of them, because none of them may back a new risk decision.
func TestFrozenSamplesOfTheContractDirectoryAreRefused(t *testing.T) {
	directory := repoFile(t, "contracts", "kline", "v0.1", "samples", "invalid")
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) == 0 {
		t.Fatal("the contract directory carries no invalid sample")
	}
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}
		payload, err := os.ReadFile(filepath.Join(directory, entry.Name()))
		if err != nil {
			t.Fatal(err)
		}
		decision := Evaluate(payload)
		if decision.UsableForNewRisk {
			t.Fatalf("the invalid sample %s was accepted: %s", entry.Name(), decision)
		}
	}
}

func TestFrozenVersionSamplesAreRefusedWithTheVersionReason(t *testing.T) {
	for _, name := range []string{"v6-contract-v2.json", "v6-contract-garbage.json"} {
		payload := readSample(t, "contracts", "kline", "v0.1", "samples", "invalid", name)
		decision := Evaluate(payload)
		if decision.UsableForNewRisk {
			t.Fatalf("the sample %s was accepted", name)
		}
		if decision.Reason != ReasonVersionUnsupported {
			t.Fatalf("the sample %s got the reason %q", name, decision.Reason)
		}
	}
}

func TestIncompatibleVersionIsRejectedBeforeDecodingCandles(t *testing.T) {
	decision := Evaluate([]byte(`{"contract_version":"kline.contract/v2","candles":{"unknown_shape":true}}`))
	if decision.UsableForNewRisk || decision.Reason != ReasonVersionUnsupported || decision.CandleCount != 0 {
		t.Fatalf("unexpected decision: %+v", decision)
	}
}

func TestConsumerRefusesTheBrokenPayloads(t *testing.T) {
	compatible := string(readSample(t, "services", "kline", "internal", "contract", "testdata", "samples", "compatible", "rest-1h.json"))
	cases := []struct {
		name    string
		payload string
		reason  string
	}{
		{name: "not json", payload: "not json", reason: ReasonInvalidPayload},
		{name: "missing field", payload: `{"contract_version":"kline.contract/v1"}`, reason: ReasonMissingField},
		{name: "no version", payload: replace(compatible, `"contract_version": "kline.contract/v1"`, `"contract_version": ""`), reason: ReasonVersionUnsupported},
		{name: "provisional candle", payload: replace(compatible, `"state": "closed"`, `"state": "provisional"`), reason: ReasonProvisionalCandles},
		{name: "close_time mismatch", payload: replace(compatible, `"close_time": "2026-12-04T07:00:00Z"`, `"close_time": "2026-12-04T07:30:00Z"`), reason: ReasonCloseTimeMismatch},
		{name: "stale health", payload: replace(compatible, `"health": "healthy"`, `"health": "stale"`), reason: ReasonHealth},
		{name: "coverage without gaps", payload: replace(compatible, `"covered_ratio": 1.0`, `"covered_ratio": 0.5`), reason: ReasonCoverageMismatch},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			decision := Evaluate([]byte(testCase.payload))
			if decision.UsableForNewRisk {
				t.Fatalf("the payload was accepted: %s", decision)
			}
			if decision.Reason != testCase.reason {
				t.Fatalf("the reason is %q, want %q", decision.Reason, testCase.reason)
			}
		})
	}
}

// replace returns the payload with one fragment exchanged.
func replace(payload, old, new string) string {
	return strings.Replace(payload, old, new, 1)
}
