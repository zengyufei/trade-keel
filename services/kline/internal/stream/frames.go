package stream

import (
	"encoding/json"
	"fmt"
)

// The operations of the subscription surface. The client to server set and
// the server to client set are closed: a frame outside the set is an
// invalid request.
const (
	// OpSubscribe is the client operation that opens a subscription.
	OpSubscribe = "subscribe"
	// OpUnsubscribe is the client operation that closes a subscription.
	OpUnsubscribe = "unsubscribe"
	// OpPing is the client operation that asks for a pong.
	OpPing = "ping"
	// OpSubscribed is the server answer of an accepted subscription.
	OpSubscribed = "subscribed"
	// OpUnsubscribed is the server answer of a closed subscription.
	OpUnsubscribed = "unsubscribed"
	// OpRejected is the server answer of a refused channel.
	OpRejected = "rejected"
	// OpPong is the server answer of a ping.
	OpPong = "pong"
	// OpHeartbeat is the server frame that keeps the connection alive.
	OpHeartbeat = "heartbeat"
	// OpError is the server frame of a connection level error. The
	// connection is closed right after it.
	OpError = "error"
)

// The channel name of the contract. The subscription surface carries one
// channel kind.
const ChannelKline = "kline"

// clientFrame is one frame the client sends. The subscribe, unsubscribe
// and ping operations share the shape: the operation name selects the
// meaning of the channels array.
type clientFrame struct {
	Op              string          `json:"op"`
	ContractVersion string          `json:"contract_version"`
	Channels        []clientChannel `json:"channels"`
}

// clientChannel is one channel of a client frame.
type clientChannel struct {
	Channel string `json:"channel"`
	InstID  string `json:"instId"`
	Bar     string `json:"bar"`
	Cursor  *int64 `json:"cursor"`
}

// subscribedFrame answers an accepted subscription. The from_seq field is
// the sequence number of the first event the server will send on that
// channel.
type subscribedFrame struct {
	Op      string `json:"op"`
	Channel string `json:"channel"`
	InstID  string `json:"instId"`
	Bar     string `json:"bar"`
	FromSeq int64  `json:"from_seq"`
}

// unsubscribedFrame answers a closed subscription.
type unsubscribedFrame struct {
	Op      string `json:"op"`
	Channel string `json:"channel"`
	InstID  string `json:"instId"`
	Bar     string `json:"bar"`
}

// rejectedFrame refuses one channel. The oldest_available_seq field is
// only present for the cursor_expired code, where it tells the consumer
// where the retained window starts.
type rejectedFrame struct {
	Op                 string `json:"op"`
	Channel            string `json:"channel"`
	InstID             string `json:"instId"`
	Bar                string `json:"bar"`
	Code               string `json:"code"`
	Message            string `json:"message"`
	OldestAvailableSeq *int64 `json:"oldest_available_seq,omitempty"`
}

// pongFrame answers a ping.
type pongFrame struct {
	Op         string `json:"op"`
	ServerTime string `json:"server_time"`
}

// heartbeatFrame keeps the connection alive. The sequence number of a
// heartbeat counts the heartbeats of one connection; it never consumes a
// channel sequence number, so a consumer can use it to detect a dead
// connection without mistaking it for a lost event.
type heartbeatFrame struct {
	Type       string `json:"type"`
	Seq        int64  `json:"seq"`
	ServerTime string `json:"server_time"`
}

// errorFrame reports a connection level error. The server closes the
// connection right after it.
type errorFrame struct {
	Op      string `json:"op"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

// message renders one server frame as the bytes of a WebSocket text
// message.
func message(value any) ([]byte, error) {
	payload, err := json.Marshal(value)
	if err != nil {
		return nil, fmt.Errorf("encode stream frame: %w", err)
	}
	return payload, nil
}
