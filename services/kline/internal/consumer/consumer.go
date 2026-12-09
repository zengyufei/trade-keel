// Package consumer is the minimal contract consumer of the acceptance
// package. It exists to prove one rule of REQ-G-02: a consumer that cannot
// read the version of the data must refuse to use that data for a new risk
// decision, and it must never fall back to another reading of the same
// payload.
//
// The consumer is not a desktop, not a strategy and not an order path. It
// reads one payload of the REST history query and reports whether that
// payload may back a new risk decision.
package consumer

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
)

// The stable reasons of a decision. They name the contract rule that was
// broken, so a rejection is auditable.
const (
	// ReasonUsable means every rule of the contract holds.
	ReasonUsable = "usable"
	// ReasonInvalidPayload means the payload is not a contract response.
	ReasonInvalidPayload = "invalid_payload"
	// ReasonMissingField means a required field of the envelope is
	// absent.
	ReasonMissingField = "missing_field"
	// ReasonVersionUnsupported means the payload states a version this
	// consumer cannot read. This is the rule of C1.
	ReasonVersionUnsupported = "contract_version_unsupported"
	// ReasonCloseTimeMismatch means a candle breaks the derived
	// close_time rule of C4.
	ReasonCloseTimeMismatch = "close_time_mismatch"
	// ReasonStateRegression means a candle breaks the revision order of
	// C3.
	ReasonStateRegression = "state_regression"
	// ReasonUnsortedCandles means the array is not ordered by open_time.
	ReasonUnsortedCandles = "candles_unsorted"
	// ReasonCoverageMismatch means the coverage contradicts the gaps.
	ReasonCoverageMismatch = "coverage_gaps_mismatch"
	// ReasonProvisionalCandles means the payload carries a candle that
	// is not closed. Only closed candles may back a risk decision (C2).
	ReasonProvisionalCandles = "provisional_candles"
	// ReasonHealth blocks a new risk decision because the channel is
	// delayed, stale or unavailable (C7).
	ReasonHealth = "data_health"
	// ReasonBarAlignment means a candle does not open on the grid of
	// its bar.
	ReasonBarAlignment = "bar_alignment"
)

// timeLayout is the contract time format.
const timeLayout = "2006-01-02T15:04:05Z"

// requiredFields returns the fields the contract envelope always carries.
// The lists are returned as fresh values and are not package level tables,
// so no other code can edit the contract surface at run time.
func requiredFields() []string {
	return []string{
		"contract_version",
		"request_id",
		"generated_at",
		"query",
		"coverage",
		"freshness",
		"backfill",
		"candles",
	}
}

// nestedObjects returns the nested objects of the envelope, in the order
// they are checked.
func nestedObjects() []string {
	return []string{"query", "coverage", "freshness", "backfill"}
}

// nestedFields returns the fields a nested object of the envelope always
// carries. A missing field is refused even when its value may be null: the
// contract requires the field to be there.
func nestedFields(name string) []string {
	switch name {
	case "query":
		return []string{"exchange", "category", "instId", "bar", "start", "end", "only_closed"}
	case "coverage":
		return []string{"requested_start", "requested_end", "covered_ratio", "gaps"}
	case "freshness":
		return []string{"last_closed_open_time", "data_age_ms", "health"}
	case "backfill":
		return []string{"state", "task_id"}
	default:
		return nil
	}
}

// candleFields returns the fields every candle of the payload always
// carries.
func candleFields() []string {
	return []string{
		"open_time",
		"close_time",
		"open",
		"high",
		"low",
		"close",
		"volume",
		"quote_volume",
		"trade_count",
		"state",
		"revision",
		"updated_at",
	}
}

// Decision is the outcome of one evaluation.
type Decision struct {
	// UsableForNewRisk reports whether the payload may back a new risk
	// decision.
	UsableForNewRisk bool `json:"usable_for_new_risk"`
	// Reason is the stable reason of the outcome.
	Reason string `json:"reason"`
	// ContractVersion is the version the payload states.
	ContractVersion string `json:"contract_version"`
	// CandleCount is the number of candles in the payload.
	CandleCount int `json:"candle_count"`
	// ClosedCount is the number of closed candles in the payload.
	ClosedCount int `json:"closed_count"`
	// Health is the health the payload reports.
	Health string `json:"health"`
	// GapCount is the number of missing intervals the payload reports.
	GapCount int `json:"gap_count"`
}

// Evaluate reads one payload of the REST history query and decides whether
// it may back a new risk decision.
//
// The rules are the ones of the contract: the version must be readable
// (C1), every candle must be closed (C2), the revision order must hold
// (C3), the close_time must be the derived one (C4), the array must be
// ordered (C5) and the channel must be healthy without gaps (C7). The
// decision is deliberately conservative: anything that is not proven good
// is refused, because a refused payload only costs a wait.
func Evaluate(payload []byte) Decision {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(payload, &fields); err != nil {
		return Decision{Reason: ReasonInvalidPayload}
	}
	var version string
	if json.Unmarshal(fields["contract_version"], &version) != nil || !contract.CompatibleVersion(version) {
		return Decision{Reason: ReasonVersionUnsupported, ContractVersion: version}
	}
	for _, name := range requiredFields() {
		if _, ok := fields[name]; !ok {
			return Decision{Reason: ReasonMissingField}
		}
	}
	for _, name := range nestedObjects() {
		var nested map[string]json.RawMessage
		if err := json.Unmarshal(fields[name], &nested); err != nil {
			return Decision{Reason: ReasonInvalidPayload}
		}
		for _, required := range nestedFields(name) {
			if _, ok := nested[required]; !ok {
				return Decision{Reason: ReasonMissingField}
			}
		}
	}
	var candles []map[string]json.RawMessage
	if err := json.Unmarshal(fields["candles"], &candles); err != nil {
		return Decision{Reason: ReasonInvalidPayload}
	}
	for _, candle := range candles {
		for _, required := range candleFields() {
			if _, ok := candle[required]; !ok {
				return Decision{Reason: ReasonMissingField}
			}
		}
	}
	var response contract.Response
	if err := json.Unmarshal(payload, &response); err != nil {
		return Decision{Reason: ReasonInvalidPayload}
	}
	decision := Decision{
		ContractVersion: response.ContractVersion,
		CandleCount:     len(response.Candles),
		Health:          response.Freshness.Health,
		GapCount:        len(response.Coverage.Gaps),
	}
	closed := 0
	for _, candle := range response.Candles {
		if candle.State == contract.StateClosed {
			closed++
		}
	}
	decision.ClosedCount = closed
	if reason := checkCandles(response); reason != "" {
		decision.Reason = reason
		return decision
	}
	if reason := checkCoverage(response); reason != "" {
		decision.Reason = reason
		return decision
	}
	if closed != len(response.Candles) {
		decision.Reason = ReasonProvisionalCandles
		return decision
	}
	if response.Freshness.Health != contract.HealthHealthy || len(response.Coverage.Gaps) > 0 || len(response.Candles) == 0 {
		decision.Reason = ReasonHealth
		return decision
	}
	decision.UsableForNewRisk = true
	decision.Reason = ReasonUsable
	return decision
}

// checkCandles applies the candle rules of the contract. The bar duration
// comes from the query of the payload, so a payload of another bar is read
// with its own grid.
func checkCandles(response contract.Response) string {
	duration, ok := contract.BarDurationSeconds(response.Query.Bar)
	if !ok {
		return ReasonInvalidPayload
	}
	var previous time.Time
	revisions := map[string]int64{}
	for _, candle := range response.Candles {
		opened, err := time.Parse(timeLayout, candle.OpenTime)
		if err != nil {
			return ReasonInvalidPayload
		}
		closed, err := time.Parse(timeLayout, candle.CloseTime)
		if err != nil {
			return ReasonInvalidPayload
		}
		if closed.Sub(opened) != time.Duration(duration)*time.Second {
			return ReasonCloseTimeMismatch
		}
		if opened.Unix()%duration != 0 {
			return ReasonBarAlignment
		}
		if !previous.IsZero() && !opened.After(previous) {
			// The array must be ordered by open_time and must not
			// repeat a key.
			if opened.Equal(previous) {
				return ReasonStateRegression
			}
			return ReasonUnsortedCandles
		}
		previous = opened
		key := response.Query.InstID + "|" + response.Query.Bar + "|" + candle.OpenTime
		if candle.State == contract.StateClosed {
			if stored, ok := revisions[key]; ok && candle.Revision <= stored {
				return ReasonStateRegression
			}
			revisions[key] = candle.Revision
		}
	}
	return ""
}

// checkCoverage applies the coverage rule of the contract: a ratio below
// one must come with the missing intervals, ordered and non empty.
func checkCoverage(response contract.Response) string {
	coverage := response.Coverage
	if coverage.CoveredRatio < 0 || coverage.CoveredRatio > 1 {
		return ReasonCoverageMismatch
	}
	if coverage.CoveredRatio < 1 && len(coverage.Gaps) == 0 {
		return ReasonCoverageMismatch
	}
	previous := ""
	for _, gap := range coverage.Gaps {
		if gap.From >= gap.To {
			return ReasonCoverageMismatch
		}
		if previous != "" && gap.From < previous {
			return ReasonCoverageMismatch
		}
		previous = gap.From
	}
	return ""
}

// String renders the decision as one short line.
func (d Decision) String() string {
	return fmt.Sprintf("usable_for_new_risk=%t reason=%s", d.UsableForNewRisk, d.Reason)
}
