// Package streamclient is an independent consumer of the WebSocket
// subscription surface of the market data contract.
//
// The package implements the contract of section 9.3 of the contract
// document only: it restores a channel with the REST backfill first, then
// it resumes the subscription with a cursor, and it merges every candle
// by the candle key and the revision. It reads the wire format of the
// frames from the contract and shares no state with the server package,
// so the consumer is a real second implementation of the documented
// behaviour and not a mirror of the server code.
package streamclient

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

// ContractVersion is the version literal of the contract this consumer
// speaks.
const ContractVersion = "kline.contract/v1"

// contractMajor is the major version this consumer depends on. A frame
// that states another major version is refused: the consumer must not
// depend on data it cannot read.
const contractMajor = 1

// The operations of the subscription surface.
const (
	opSubscribe    = "subscribe"
	opUnsubscribe  = "unsubscribe"
	opPing         = "ping"
	opSubscribed   = "subscribed"
	opUnsubscribed = "unsubscribed"
	opRejected     = "rejected"
	opPong         = "pong"
	opHeartbeat    = "heartbeat"
	opError        = "error"
)

// The event kinds of the contract.
const (
	typeKlineUpdate   = "kline.update"
	typeKlineClosed   = "kline.closed"
	typeServiceStatus = "service.status"
)

// The stable codes the consumer reacts to.
const (
	codeCursorExpired = "cursor_expired"
	codeRangeTooLarge = "range_too_large"
	codeSlowConsumer  = "slow_consumer"
)

// healthUnavailable is the health value of a channel the deployment does
// not serve or whose age cannot be measured.
const healthUnavailable = "unavailable"

// Channel is one subscribed channel of the contract.
type Channel struct {
	// InstID is the instrument id of the channel.
	InstID string
	// Bar is the bar literal of the channel.
	Bar string
}

// String renders the channel for a log line.
func (c Channel) String() string { return c.InstID + "/" + c.Bar }

// Candle is one candle of the contract. The field set is the one of
// section 4.6 of the contract document.
type Candle struct {
	OpenTime    string  `json:"open_time"`
	CloseTime   string  `json:"close_time"`
	Open        string  `json:"open"`
	High        string  `json:"high"`
	Low         string  `json:"low"`
	Close       string  `json:"close"`
	Volume      string  `json:"volume"`
	QuoteVolume *string `json:"quote_volume"`
	TradeCount  *int64  `json:"trade_count"`
	State       string  `json:"state"`
	Revision    int64   `json:"revision"`
	UpdatedAt   string  `json:"updated_at"`
}

// Key is the unique key of a candle: the instrument, the bar and the
// open_time. The exchange is the first version only, so it does not take
// part in the key.
func (c Candle) Key(channel Channel) string {
	return channel.InstID + "|" + channel.Bar + "|" + c.OpenTime
}

// Frame is one frame the server sent. The frame carries either a control
// answer or one event, never both.
type Frame struct {
	// Op is the control operation of the frame. It is empty for an
	// event.
	Op string
	// Type is the event kind of the frame. It is empty for a control
	// answer.
	Type string
	// Channel is the instrument id of the frame.
	InstID string
	// Bar is the bar literal of the frame.
	Bar string
	// FromSeq is the first sequence number the server will send.
	FromSeq int64
	// Seq is the sequence number of an event.
	Seq int64
	// EventID is the globally unique identity of an event.
	EventID string
	// Code is the stable code of a rejected channel or of a connection
	// level error.
	Code string
	// Message is the fixed short sentence of the code.
	Message string
	// OldestAvailableSeq is the first sequence number the retained
	// window still holds. It is set for the cursor_expired code.
	OldestAvailableSeq *int64
	// ServerTime is the server time of the frame.
	ServerTime string
	// ContractVersion is the version literal of the frame.
	ContractVersion string
	// Candle is the candle of a kline event.
	Candle *Candle
	// Health is the health of a service status event.
	Health string
	// DataAgeMS is the data age of a service status event.
	DataAgeMS *int64
	// LastClosedOpenTime is the newest closed open_time of a service
	// status event.
	LastClosedOpenTime *string
	// UnresolvedGaps is the number of unresolved gap segments of a
	// service status event.
	UnresolvedGaps *int
}

// wireFrame is the raw shape of a frame on the wire. The consumer reads
// the fields the contract lists and ignores the rest.
type wireFrame struct {
	Op                 string  `json:"op"`
	Type               string  `json:"type"`
	ContractVersion    string  `json:"contract_version"`
	Channel            string  `json:"channel"`
	InstID             string  `json:"instId"`
	Bar                string  `json:"bar"`
	FromSeq            int64   `json:"from_seq"`
	Seq                int64   `json:"seq"`
	EventID            string  `json:"event_id"`
	Code               string  `json:"code"`
	Message            string  `json:"message"`
	OldestAvailableSeq *int64  `json:"oldest_available_seq"`
	ServerTime         string  `json:"server_time"`
	Candle             *Candle `json:"candle"`
	Health             string  `json:"health"`
	DataAgeMS          *int64  `json:"data_age_ms"`
	LastClosedOpenTime *string `json:"last_closed_open_time"`
	UnresolvedGaps     *int    `json:"unresolved_gaps"`
}

// parseFrame reads one frame of the wire.
func parseFrame(payload []byte) (Frame, error) {
	var wire wireFrame
	if err := json.Unmarshal(payload, &wire); err != nil {
		return Frame{}, fmt.Errorf("streamclient: the frame is not a json object: %w", err)
	}
	frame := Frame{
		Op:                 wire.Op,
		Type:               wire.Type,
		InstID:             wire.InstID,
		Bar:                wire.Bar,
		FromSeq:            wire.FromSeq,
		Seq:                wire.Seq,
		EventID:            wire.EventID,
		Code:               wire.Code,
		Message:            wire.Message,
		OldestAvailableSeq: wire.OldestAvailableSeq,
		ServerTime:         wire.ServerTime,
		ContractVersion:    wire.ContractVersion,
		Candle:             wire.Candle,
		Health:             wire.Health,
		DataAgeMS:          wire.DataAgeMS,
		LastClosedOpenTime: wire.LastClosedOpenTime,
		UnresolvedGaps:     wire.UnresolvedGaps,
	}
	return frame, nil
}

// subscribeFrame renders the subscribe frame of one channel.
func subscribeFrame(channel Channel, cursor *int64) ([]byte, error) {
	payload := map[string]any{
		"op":               opSubscribe,
		"contract_version": ContractVersion,
		"channels": []map[string]any{{
			"channel": "kline",
			"instId":  channel.InstID,
			"bar":     channel.Bar,
		}},
	}
	if cursor != nil {
		channels := payload["channels"].([]map[string]any)
		channels[0]["cursor"] = *cursor
	}
	return json.Marshal(payload)
}

// compatibleVersion reports whether the consumer may depend on a frame
// that states this version. The rule is the one of section 3 of the
// contract: only the major version takes part in the decision and a
// version of another family is never compatible.
func compatibleVersion(value string) bool {
	if value == "" {
		return false
	}
	index := strings.LastIndex(value, "/")
	if index <= 0 || index == len(value)-1 {
		return false
	}
	name := value[:index]
	number := value[index+1:]
	if !strings.HasPrefix(number, "v") {
		return false
	}
	digits := number[1:]
	if dot := strings.Index(digits, "."); dot >= 0 {
		digits = digits[:dot]
	}
	if digits == "" {
		return false
	}
	major, err := strconv.Atoi(digits)
	if err != nil {
		return false
	}
	return name == "kline.contract" && major == contractMajor
}
