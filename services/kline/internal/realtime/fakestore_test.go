package realtime

import (
	"context"
	"sort"
	"sync"

	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// fakeStore is an in-memory implementation of the session persistence
// boundary. It mirrors the store rules the realtime path depends on: a new
// row starts at revision 1, identical content is a no-op, a changed row is
// one revision higher and a closed row never regresses to provisional.
type fakeStore struct {
	mutex sync.Mutex
	rows  map[string]store.Candle
}

func newFakeStore() *fakeStore {
	return &fakeStore{rows: make(map[string]store.Candle)}
}

func (f *fakeStore) WriteCandle(ctx context.Context, candle store.Candle) (store.WriteResult, error) {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	key := candle.Exchange + "\x00" + candle.InstID + "\x00" + candle.Bar + "\x00" + candle.OpenTime
	existing, present := f.rows[key]
	result := store.WriteResult{Outcome: store.OutcomeNoOp, Revision: 1}
	if present {
		result.PreviousState = existing.State
		result.Revision = existing.Revision
		if sameStoreCandle(existing, candle) {
			return result, nil
		}
		if existing.State == "closed" && candle.State == "provisional" {
			result.Outcome = store.OutcomeRegression
			return result, nil
		}
		result.Revision = existing.Revision + 1
	}
	candle.Revision = result.Revision
	f.rows[key] = candle
	result.Outcome = store.OutcomeWritten
	return result, nil
}

func (f *fakeStore) LatestClosedOpenTime(ctx context.Context, exchange, instID, bar string) (string, bool, error) {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	openTimes := make([]string, 0)
	for _, row := range f.rows {
		if row.Exchange == exchange && row.InstID == instID && row.Bar == bar && row.State == "closed" {
			openTimes = append(openTimes, row.OpenTime)
		}
	}
	if len(openTimes) == 0 {
		return "", false, nil
	}
	sort.Strings(openTimes)
	return openTimes[len(openTimes)-1], true, nil
}

func (f *fakeStore) row(instID, bar, openTime string) (store.Candle, bool) {
	f.mutex.Lock()
	defer f.mutex.Unlock()
	row, present := f.rows["okx\x00"+instID+"\x00"+bar+"\x00"+openTime]
	return row, present
}

func sameStoreCandle(first, second store.Candle) bool {
	if first.State != second.State || first.Open != second.Open || first.High != second.High {
		return false
	}
	if first.Low != second.Low || first.Close != second.Close || first.Volume != second.Volume {
		return false
	}
	if first.QuoteVolume == nil || second.QuoteVolume == nil {
		return first.QuoteVolume == nil && second.QuoteVolume == nil
	}
	return *first.QuoteVolume == *second.QuoteVolume
}
