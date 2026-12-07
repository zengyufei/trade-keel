package realtime

import (
	"sort"
	"sync"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
)

// CandleEvent is one final close of one candle_key. An unfinished update
// produces no event: only the first close confirmation does, and an exchange
// revision of a closed candle does not produce a second one.
type CandleEvent struct {
	InstID   string
	Bar      string
	OpenTime string
}

// tracker records which candle keys have been confirmed closed, and the
// highest revision seen for each key. It is independent of the database, so
// duplicate and out of order frames can be refused before a write.
type tracker struct {
	mutex  sync.Mutex
	closed map[string]bool
}

func newTracker() *tracker {
	return &tracker{
		closed: make(map[string]bool),
	}
}

func candleKey(instID, bar, openTime string) string {
	return instID + "\x00" + bar + "\x00" + openTime
}

// confirmClose records a closed candle. It returns true only for the first
// close of one candle_key: a repeated close or an exchange revision of the
// same close produces no second event.
func (t *tracker) confirmClose(candle okx.Candle) bool {
	key := candleKey(candle.InstID, candle.Bar, candle.OpenTime)
	t.mutex.Lock()
	defer t.mutex.Unlock()
	if t.closed[key] {
		return false
	}
	t.closed[key] = true
	return true
}

// isClosed reports whether the key has been confirmed closed.
func (t *tracker) isClosed(instID, bar, openTime string) bool {
	t.mutex.Lock()
	defer t.mutex.Unlock()
	return t.closed[candleKey(instID, bar, openTime)]
}

// events returns the final events in a stable order. It is used by tests to
// assert that exactly one close was emitted for one candle_key.
func (t *tracker) events() []CandleEvent {
	t.mutex.Lock()
	defer t.mutex.Unlock()
	keys := make([]string, 0, len(t.closed))
	for key, closed := range t.closed {
		if closed {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	events := make([]CandleEvent, 0, len(keys))
	for _, key := range keys {
		fields := splitKey(key)
		events = append(events, CandleEvent{
			InstID:   fields[0],
			Bar:      fields[1],
			OpenTime: fields[2],
		})
	}
	return events
}

func splitKey(key string) [3]string {
	var fields [3]string
	index := 0
	start := 0
	for position := 0; position < len(key) && index < 2; position++ {
		if key[position] == 0 {
			fields[index] = key[start:position]
			index++
			start = position + 1
		}
	}
	fields[2] = key[start:]
	return fields
}
