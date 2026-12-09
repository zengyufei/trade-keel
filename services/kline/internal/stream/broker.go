package stream

import (
	"fmt"
	"sync"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
)

// Key identifies one subscription channel. The channel of the contract is
// the pair of the instrument and the bar; the cursor of a channel never
// belongs to another channel.
type Key struct {
	// InstID is the instrument id of the channel.
	InstID string
	// Bar is the bar literal of the channel.
	Bar string
}

// Delivery is the path of one subscription to one connection. The
// implementation never blocks: a connection that cannot take a frame
// reports itself as a slow consumer instead of holding the broker lock.
type Delivery interface {
	// Deliver queues one frame for the connection.
	Deliver(payload []byte)
}

// Rejection refuses one channel of a subscription.
type Rejection struct {
	// Code is the stable code of the refusal.
	Code string
	// Message is the fixed short sentence of the code.
	Message string
	// OldestAvailableSeq is the first sequence number the retained
	// window still holds. It is set for the cursor_expired code only.
	OldestAvailableSeq *int64
}

// Broker assigns the sequence numbers of the channels and keeps the
// retained window of every channel.
type Broker struct {
	mu       sync.Mutex
	options  Options
	channels map[Key]*channelState
	ids      eventIDs
}

// channelState is the state of one channel: the next sequence number, the
// retained frames and the subscriptions that follow the channel.
type channelState struct {
	nextSeq int64
	frames  []retainedFrame
	subs    map[*subscription]struct{}
}

// retainedFrame is one event of the retained window.
type retainedFrame struct {
	seq     int64
	payload []byte
}

// subscription follows one channel on behalf of one connection.
type subscription struct {
	key      Key
	delivery Delivery
}

// NewBroker builds the broker of the subscription server.
func NewBroker(options Options) *Broker {
	options = options.withDefaults()
	return &Broker{
		options:  options,
		channels: make(map[Key]*channelState),
		ids:      eventIDs{now: options.Now},
	}
}

// channelLocked returns the state of one channel and creates it when the
// channel is new. The caller holds the broker lock.
func (b *Broker) channelLocked(key Key) *channelState {
	state, present := b.channels[key]
	if !present {
		state = &channelState{subs: make(map[*subscription]struct{})}
		b.channels[key] = state
	}
	return state
}

// Publish appends one event to the retained window of a channel and hands
// it to every subscriber of that channel. The builder receives the
// sequence number of the event, so the sequence number inside the frame
// and the sequence number of the window can never drift apart.
func (b *Broker) Publish(key Key, build func(seq int64) ([]byte, error)) (int64, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	state := b.channelLocked(key)
	state.nextSeq++
	seq := state.nextSeq
	payload, err := build(seq)
	if err != nil {
		state.nextSeq--
		return 0, err
	}
	state.frames = append(state.frames, retainedFrame{seq: seq, payload: payload})
	if len(state.frames) > b.options.Retention {
		// The trimmed frames are copied into a fresh slice, so the
		// payloads of the dropped events are not kept alive by the
		// backing array of the window.
		kept := make([]retainedFrame, b.options.Retention)
		copy(kept, state.frames[len(state.frames)-b.options.Retention:])
		state.frames = kept
	}
	for sub := range state.subs {
		sub.delivery.Deliver(payload)
	}
	return seq, nil
}

// PublishKline publishes one candle event on a channel. The kind is the
// event type of the contract: an unfinished candle is a kline.update and
// a final candle is a kline.closed.
func (b *Broker) PublishKline(key Key, kind string, candle contract.Candle) (int64, error) {
	category, known := categoryOf(key.InstID)
	if !known {
		return 0, fmt.Errorf("publish kline: unknown instrument %q", key.InstID)
	}
	seconds, valid := contract.BarDurationSeconds(key.Bar)
	if !valid {
		return 0, fmt.Errorf("publish kline: unknown bar literal %q", key.Bar)
	}
	opened, err := time.Parse(timeLayout, candle.OpenTime)
	if err != nil {
		return 0, fmt.Errorf("publish kline: open_time %q is not a contract timestamp", candle.OpenTime)
	}
	// The close_time is a derived quantity of the contract: it always
	// equals the open_time plus the bar duration, so a publisher can
	// never put a second time source on the wire.
	candle.CloseTime = opened.Add(time.Duration(seconds) * time.Second).UTC().Format(timeLayout)
	if (kind == TypeKlineClosed && candle.State != contract.StateClosed) ||
		(kind == TypeKlineUpdate && candle.State != contract.StateProvisional) {
		return 0, fmt.Errorf("publish kline: the event kind %q does not match the candle state %q", kind, candle.State)
	}
	return b.Publish(key, func(seq int64) ([]byte, error) {
		event := klineEvent{
			eventCommon: eventCommon{
				Type:            kind,
				ContractVersion: contract.Version,
				Seq:             seq,
				EventID:         b.ids.next(),
				Exchange:        contract.ExchangeOkx,
				Category:        category,
				InstID:          key.InstID,
				Bar:             key.Bar,
				ServerTime:      serverTime(b.options.Now()),
			},
			Candle: candle,
		}
		return message(event)
	})
}

// Status is the data health of one channel.
type Status struct {
	// Health is the health value of the freshness section.
	Health string
	// DataAgeMS is the age of the newest closed candle. It is nil when
	// the age cannot be measured.
	DataAgeMS *int64
	// LastClosedOpenTime is the open_time of the newest closed candle.
	LastClosedOpenTime *string
	// UnresolvedGaps is the number of unresolved gap segments of the
	// channel.
	UnresolvedGaps int
}

// PublishStatus publishes the data health of one channel.
func (b *Broker) PublishStatus(key Key, status Status) (int64, error) {
	category, known := categoryOf(key.InstID)
	if !known {
		return 0, fmt.Errorf("publish status: unknown instrument %q", key.InstID)
	}
	return b.Publish(key, func(seq int64) ([]byte, error) {
		event := statusEvent{
			eventCommon: eventCommon{
				Type:            TypeServiceStatus,
				ContractVersion: contract.Version,
				Seq:             seq,
				EventID:         b.ids.next(),
				Exchange:        contract.ExchangeOkx,
				Category:        category,
				InstID:          key.InstID,
				Bar:             key.Bar,
				ServerTime:      serverTime(b.options.Now()),
			},
			Health:             status.Health,
			DataAgeMS:          status.DataAgeMS,
			LastClosedOpenTime: status.LastClosedOpenTime,
			UnresolvedGaps:     status.UnresolvedGaps,
		}
		return message(event)
	})
}

// Subscribe opens one channel for one connection.
//
// The cursor rules are the frozen ones of the contract:
//
//   - without a cursor the channel starts at the next sequence number, so
//     only new events are sent;
//   - with a cursor the channel starts at cursor plus one, and the
//     retained events from that point are replayed;
//   - a cursor that the retained window no longer covers, or a cursor
//     that is ahead of the channel, is refused with cursor_expired and
//     the first sequence number the window still holds.
//
// The accepted frame is queued before the replayed events, so a consumer
// reads the answer of its subscribe before the events it asked for.
func (b *Broker) Subscribe(key Key, cursor *int64, delivery Delivery, accept func(fromSeq int64) ([]byte, error)) (int64, *Rejection, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	state := b.channelLocked(key)
	b.removeLocked(key, delivery)
	oldest := state.oldestSeq()
	if cursor != nil {
		if *cursor < 0 || *cursor+1 < oldest || *cursor > state.nextSeq {
			available := oldest
			return 0, &Rejection{
				Code:               CodeCursorExpired,
				Message:            "the cursor is outside the retained window",
				OldestAvailableSeq: &available,
			}, nil
		}
	}
	fromSeq := state.nextSeq + 1
	if cursor != nil {
		fromSeq = *cursor + 1
	}
	acceptPayload, err := accept(fromSeq)
	if err != nil {
		return 0, nil, fmt.Errorf("encode subscription acknowledgement: %w", err)
	}
	sub := &subscription{key: key, delivery: delivery}
	state.subs[sub] = struct{}{}
	delivery.Deliver(acceptPayload)
	for _, frame := range state.frames {
		if frame.seq >= fromSeq {
			delivery.Deliver(frame.payload)
		}
	}
	return fromSeq, nil, nil
}

// Unsubscribe closes one channel of one connection.
func (b *Broker) Unsubscribe(key Key, delivery Delivery) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.removeLocked(key, delivery)
}

// Remove drops every channel of one connection. The server calls it when
// the connection ends, so a dead connection never keeps receiving events.
func (b *Broker) Remove(delivery Delivery) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for key := range b.channels {
		b.removeLocked(key, delivery)
	}
}

// removeLocked drops the subscription of one delivery on one channel. The
// caller holds the broker lock.
func (b *Broker) removeLocked(key Key, delivery Delivery) {
	state, present := b.channels[key]
	if !present {
		return
	}
	for sub := range state.subs {
		if sub.delivery == delivery {
			delete(state.subs, sub)
		}
	}
}

// oldestSeq returns the first sequence number the retained window still
// holds. An empty window starts at the next sequence number.
func (c *channelState) oldestSeq() int64 {
	if len(c.frames) == 0 {
		return c.nextSeq + 1
	}
	return c.frames[0].seq
}
