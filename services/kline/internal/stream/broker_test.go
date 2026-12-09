package stream

import (
	"encoding/json"
	"testing"
	"time"
)

type deliveryRecorder struct{ frames [][]byte }

func (d *deliveryRecorder) Deliver(payload []byte) {
	d.frames = append(d.frames, append([]byte(nil), payload...))
}

func TestSubscribeReplaysEventsAfterChannelCursor(t *testing.T) {
	broker := NewBroker(Options{Retention: 3, Now: func() time.Time { return time.Date(2026, 12, 9, 1, 2, 3, 0, time.UTC) }})
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	for index := 0; index < 3; index++ {
		if _, err := broker.Publish(key, func(seq int64) ([]byte, error) {
			return json.Marshal(map[string]int64{"seq": seq})
		}); err != nil {
			t.Fatal(err)
		}
	}
	delivery := &deliveryRecorder{}
	cursor := int64(1)
	from, rejected, err := broker.Subscribe(key, &cursor, delivery, func(from int64) ([]byte, error) {
		return json.Marshal(map[string]int64{"from_seq": from})
	})
	if err != nil {
		t.Fatal(err)
	}
	if rejected != nil {
		t.Fatalf("subscription rejected: %+v", rejected)
	}
	if from != 2 {
		t.Fatalf("from_seq=%d, want 2", from)
	}
	if len(delivery.frames) != 3 {
		t.Fatalf("frames=%d, want subscribed plus two replayed events", len(delivery.frames))
	}
	var first map[string]int64
	if err := json.Unmarshal(delivery.frames[1], &first); err != nil {
		t.Fatal(err)
	}
	if first["seq"] != 2 {
		t.Fatalf("first replayed sequence=%d, want 2", first["seq"])
	}
}

func TestSubscribeRejectsCursorOutsideRetentionWindow(t *testing.T) {
	broker := NewBroker(Options{Retention: 2})
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	for index := 0; index < 3; index++ {
		if _, err := broker.Publish(key, func(seq int64) ([]byte, error) { return []byte{byte(seq)}, nil }); err != nil {
			t.Fatal(err)
		}
	}
	delivery := &deliveryRecorder{}
	cursor := int64(0)
	_, rejected, err := broker.Subscribe(key, &cursor, delivery, func(int64) ([]byte, error) { return []byte(`{"op":"subscribed"}`), nil })
	if err != nil {
		t.Fatal(err)
	}
	if rejected == nil || rejected.Code != CodeCursorExpired {
		t.Fatalf("rejection=%+v, want cursor_expired", rejected)
	}
	if rejected.OldestAvailableSeq == nil || *rejected.OldestAvailableSeq != 2 {
		t.Fatalf("oldest_available_seq=%v, want 2", rejected.OldestAvailableSeq)
	}
	if len(delivery.frames) != 0 {
		t.Fatalf("frames=%d, want no accepted or replayed frames", len(delivery.frames))
	}
}

func TestSubscribeWithoutCursorStartsWithNewEventsOnly(t *testing.T) {
	broker := NewBroker(Options{Retention: 4})
	key := Key{InstID: "BTC-USDT-SWAP", Bar: "1h"}
	_, _ = broker.Publish(key, func(seq int64) ([]byte, error) { return []byte("old"), nil })
	delivery := &deliveryRecorder{}
	from, rejected, err := broker.Subscribe(key, nil, delivery, func(from int64) ([]byte, error) {
		return json.Marshal(map[string]int64{"from_seq": from})
	})
	if err != nil {
		t.Fatal(err)
	}
	if rejected != nil || from != 2 {
		t.Fatalf("from_seq=%d rejection=%+v, want from_seq=2", from, rejected)
	}
	if len(delivery.frames) != 1 {
		t.Fatalf("frames=%d, want only subscribed", len(delivery.frames))
	}
}
