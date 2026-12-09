package stream

import (
	"fmt"
	"sync/atomic"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/instrument"
)

// The event kinds of the contract. An event carries the data of one
// channel; the control frames of the subscription surface carry no data.
const (
	// TypeKlineUpdate reports an unfinished candle. It is for display
	// and warm up only and never enters a signal.
	TypeKlineUpdate = "kline.update"
	// TypeKlineClosed reports a final candle. The same candle key may
	// appear again with a greater revision.
	TypeKlineClosed = "kline.closed"
	// TypeServiceStatus reports the state of the data service of one
	// channel.
	TypeServiceStatus = "service.status"
)

// eventCommon holds the fields every event carries. The field set is the
// one of section 5.2 of the contract.
type eventCommon struct {
	Type            string `json:"type"`
	ContractVersion string `json:"contract_version"`
	Seq             int64  `json:"seq"`
	EventID         string `json:"event_id"`
	Exchange        string `json:"exchange"`
	Category        string `json:"category"`
	InstID          string `json:"instId"`
	Bar             string `json:"bar"`
	ServerTime      string `json:"server_time"`
}

// klineEvent reports one candle of one channel.
type klineEvent struct {
	eventCommon
	Candle contract.Candle `json:"candle"`
}

// statusEvent reports the data health of one channel. The field set is the
// freshness object of section 4.4 plus the unresolved gap count of
// section 9.4.
type statusEvent struct {
	eventCommon
	Health             string  `json:"health"`
	DataAgeMS          *int64  `json:"data_age_ms"`
	LastClosedOpenTime *string `json:"last_closed_open_time"`
	UnresolvedGaps     int     `json:"unresolved_gaps"`
}

// eventIDs numbers the events of the process. The identity of an event is
// globally unique: the timestamp of the server plus a counter.
type eventIDs struct {
	counter atomic.Uint64
	now     func() time.Time
}

// next returns the identity of the next event.
func (e *eventIDs) next() string {
	sequence := e.counter.Add(1)
	return fmt.Sprintf("evt-%s-%06d", e.now().UTC().Format("20060102T150405.000000000Z"), sequence)
}

// categoryOf returns the product category of one instrument. The category
// follows the frozen rule of the instrument catalog, so the event and the
// REST query of one channel always agree.
func categoryOf(instID string) (string, bool) {
	entry, known := instrument.Lookup(instID)
	if !known {
		return "", false
	}
	return entry.Category, true
}

// serverTime renders the current time of the server in the contract
// format.
func serverTime(now time.Time) string {
	return now.UTC().Format(timeLayout)
}
