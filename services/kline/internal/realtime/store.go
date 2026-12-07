package realtime

import (
	"context"

	"github.com/zengyufei/trade-keel/services/kline/internal/okx"
	"github.com/zengyufei/trade-keel/services/kline/internal/pgwire"
	"github.com/zengyufei/trade-keel/services/kline/internal/store"
)

// Store is the persistence boundary of the realtime session. The production
// implementation is the shared store package, so the realtime path and the
// REST path agree on the revision semantics and the closed-to-provisional
// guard. A test injects an in-memory implementation.
type Store interface {
	LatestClosedOpenTime(ctx context.Context, exchange, instID, bar string) (string, bool, error)
	WriteCandle(ctx context.Context, candle store.Candle) (store.WriteResult, error)
}

// pgStore is the PostgreSQL adapter.
type pgStore struct {
	conn *pgwire.Conn
}

// LatestClosedOpenTime reads the newest closed candle of one channel.
func (p pgStore) LatestClosedOpenTime(ctx context.Context, exchange, instID, bar string) (string, bool, error) {
	return store.LatestClosedOpenTime(ctx, p.conn, exchange, instID, bar)
}

// WriteCandle applies one candle through the idempotent upsert.
func (p pgStore) WriteCandle(ctx context.Context, candle store.Candle) (store.WriteResult, error) {
	return store.WriteCandle(ctx, p.conn, candle)
}

// okxCandle converts a normalized frame candle into a stored row.
func okxCandle(candle okx.Candle) store.Candle {
	return store.Candle{
		Exchange:    okx.Exchange,
		InstID:      candle.InstID,
		Bar:         candle.Bar,
		OpenTime:    candle.OpenTime,
		State:       candle.State,
		Open:        candle.Open,
		High:        candle.High,
		Low:         candle.Low,
		Close:       candle.Close,
		Volume:      candle.Volume,
		QuoteVolume: candle.QuoteVolume,
	}
}
