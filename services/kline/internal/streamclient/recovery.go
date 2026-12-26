package streamclient

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// timeLayout is the contract time format: RFC3339 UTC with second
// precision and a Z suffix.
const timeLayout = "2006-01-02T15:04:05Z"

// The REST query of the contract.
const historyPath = "/api/v1/klines"

// Gap is one missing interval of a requested range, left closed and right
// open.
type Gap struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// BackfillResult is the outcome of one REST backfill.
type BackfillResult struct {
	// Candles are the closed candles the service holds in the window.
	Candles []Candle
	// Gaps are the missing intervals of the window.
	Gaps []Gap
	// CoveredRatio is the smallest covered ratio of the windows that
	// were read.
	CoveredRatio float64
	// Health is the health the service reported for the channel.
	Health string
	// LastClosedOpenTime is the open_time of the newest closed candle
	// the service holds for the channel. It is empty when the service
	// holds none.
	LastClosedOpenTime string
}

// timeRangeError reports a window that ends after the server time. The
// consumer retries the window with the server time of the answer, so a
// small clock difference between the consumer and the service never turns
// into a refused backfill.
type timeRangeError struct {
	// ServerNow is the generated_at value of the error envelope.
	ServerNow string
}

// Error renders the refusal.
func (e *timeRangeError) Error() string {
	return "streamclient: the requested window ends after the server time"
}

// restEnvelope is the REST answer of the contract.
type restEnvelope struct {
	ContractVersion string `json:"contract_version"`
	GeneratedAt     string `json:"generated_at"`
	Coverage        struct {
		RequestedStart string  `json:"requested_start"`
		RequestedEnd   string  `json:"requested_end"`
		CoveredRatio   float64 `json:"covered_ratio"`
		Gaps           []Gap   `json:"gaps"`
	} `json:"coverage"`
	Freshness struct {
		LastClosedOpenTime *string `json:"last_closed_open_time"`
		DataAgeMS          *int64  `json:"data_age_ms"`
		Health             string  `json:"health"`
	} `json:"freshness"`
	Candles []Candle `json:"candles"`
	Error   *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// window is one requested interval.
type window struct {
	start time.Time
	end   time.Time
}

// Recoverer reads the REST history of the contract. It splits a window
// that the service refuses as range_too_large, so the consumer always
// covers the whole interval instead of a truncated part of it.
type Recoverer struct {
	config Config
	client *http.Client
}

// NewRecoverer builds the REST reader of the consumer.
func NewRecoverer(config Config) *Recoverer {
	config = config.withDefaults()
	return &Recoverer{config: config, client: &http.Client{Timeout: config.Timeout}}
}

// Backfill reads the closed candles of one channel in the window
// [start, end). A window the service refuses because it ends after the
// server time is read again with the server time of the answer.
func (r *Recoverer) Backfill(ctx context.Context, channel Channel, start, end time.Time) (BackfillResult, error) {
	duration, ok := barDuration(channel.Bar)
	if !ok {
		return BackfillResult{}, fmt.Errorf("streamclient: unknown bar literal %q", channel.Bar)
	}
	start = start.UTC().Truncate(duration)
	result, err := r.read(ctx, channel, start, end)
	var rangeErr *timeRangeError
	if errors.As(err, &rangeErr) {
		serverNow, parseErr := time.Parse(timeLayout, rangeErr.ServerNow)
		if parseErr != nil || !serverNow.Before(end) {
			return BackfillResult{}, err
		}
		return r.read(ctx, channel, start, serverNow)
	}
	return result, err
}

// read reads the closed candles of one channel in the window
// [start, end).
func (r *Recoverer) read(ctx context.Context, channel Channel, start, end time.Time) (BackfillResult, error) {
	duration, ok := barDuration(channel.Bar)
	if !ok {
		return BackfillResult{}, fmt.Errorf("streamclient: unknown bar literal %q", channel.Bar)
	}
	result := BackfillResult{CoveredRatio: 1}
	pending := []window{{start: start.UTC(), end: end.UTC()}}
	for len(pending) > 0 {
		current := pending[0]
		pending = pending[1:]
		partial, tooLarge, err := r.fetch(ctx, channel, current)
		if err != nil {
			return BackfillResult{}, err
		}
		if tooLarge {
			middle := current.start.Add(current.end.Sub(current.start) / 2).Truncate(duration)
			if !middle.After(current.start) || !current.end.After(middle) {
				return BackfillResult{}, fmt.Errorf("streamclient: the window cannot be split any further")
			}
			pending = append([]window{{start: current.start, end: middle}, {start: middle, end: current.end}}, pending...)
			continue
		}
		result.Candles = append(result.Candles, partial.Candles...)
		result.Gaps = append(result.Gaps, partial.Gaps...)
		if partial.CoveredRatio < result.CoveredRatio {
			result.CoveredRatio = partial.CoveredRatio
		}
		if partial.Health != "" {
			result.Health = partial.Health
		}
		if partial.LastClosedOpenTime != "" {
			result.LastClosedOpenTime = partial.LastClosedOpenTime
		}
	}
	sort.Slice(result.Candles, func(first, second int) bool {
		return result.Candles[first].OpenTime < result.Candles[second].OpenTime
	})
	sort.Slice(result.Gaps, func(first, second int) bool {
		return result.Gaps[first].From < result.Gaps[second].From
	})
	return result, nil
}

// fetch reads one window. It reports tooLarge when the service refuses
// the window with range_too_large.
func (r *Recoverer) fetch(ctx context.Context, channel Channel, span window) (BackfillResult, bool, error) {
	values := url.Values{}
	values.Set("exchange", "okx")
	values.Set("category", categoryOf(channel.InstID))
	values.Set("instId", channel.InstID)
	values.Set("bar", channel.Bar)
	values.Set("start", span.start.Format(timeLayout))
	values.Set("end", span.end.Format(timeLayout))
	values.Set("only_closed", "true")
	values.Set("limit", fmt.Sprintf("%d", r.config.HistoryLimit))
	endpoint := strings.TrimRight(r.config.HTTPBaseURL, "/") + historyPath + "?" + values.Encode()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return BackfillResult{}, false, fmt.Errorf("streamclient: the history request could not be built: %w", err)
	}
	request.Header.Set("X-Contract-Version", ContractVersion)
	response, err := r.client.Do(request)
	if err != nil {
		return BackfillResult{}, false, fmt.Errorf("streamclient: the history request failed: %w", err)
	}
	defer func() { _ = response.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(response.Body, 8<<20))
	if err != nil {
		return BackfillResult{}, false, fmt.Errorf("streamclient: the history answer could not be read: %w", err)
	}
	var envelope restEnvelope
	if err := json.Unmarshal(body, &envelope); err != nil {
		return BackfillResult{}, false, fmt.Errorf("streamclient: the history answer is not a json object: %w", err)
	}
	if response.StatusCode != http.StatusOK {
		if envelope.Error != nil && envelope.Error.Code == codeRangeTooLarge {
			return BackfillResult{}, true, nil
		}
		if envelope.Error != nil && envelope.Error.Code == "invalid_time_range" && envelope.GeneratedAt != "" {
			return BackfillResult{}, false, &timeRangeError{ServerNow: envelope.GeneratedAt}
		}
		code := "invalid_request"
		if envelope.Error != nil && envelope.Error.Code != "" {
			code = envelope.Error.Code
		}
		return BackfillResult{}, false, fmt.Errorf("streamclient: the history query was refused with %s", code)
	}
	if envelope.ContractVersion != "" && !compatibleVersion(envelope.ContractVersion) {
		return BackfillResult{}, false, ErrIncompatibleContract
	}
	result := BackfillResult{
		Candles:      envelope.Candles,
		Gaps:         envelope.Coverage.Gaps,
		CoveredRatio: envelope.Coverage.CoveredRatio,
		Health:       envelope.Freshness.Health,
	}
	if envelope.Freshness.LastClosedOpenTime != nil {
		result.LastClosedOpenTime = *envelope.Freshness.LastClosedOpenTime
	}
	return result, false, nil
}

// Recovery reports the outcome of one restore of a channel.
type Recovery struct {
	// Channel is the restored channel.
	Channel Channel
	// Candles are the merged candles of the channel after the backfill.
	Candles []Candle
	// Gaps are the missing intervals of the last backfill window.
	Gaps []Gap
	// CoverageComplete reports whether the backfill window had no gap.
	CoverageComplete bool
	// Health is the health the service reported for the channel.
	Health string
	// Cursor is the cursor the consumer subscribed with. It is nil when
	// the consumer had to subscribe without a cursor.
	Cursor *int64
	// Widened reports whether the window had to be widened because the
	// cursor had left the retained window.
	Widened bool
	// SlowConsumer reports whether the server closed the connection
	// because the consumer did not keep up with the replay.
	SlowConsumer bool
	// Resubscribed reports whether the subscription was accepted again.
	Resubscribed bool
}

// Restore restores one channel after a disconnect. It follows the order of
// section 9.3 of the contract:
//
//  1. the last processed sequence number and the last confirmed closed
//     open_time are the state of the channel;
//  2. the REST window [last confirmed open_time, now) is read with
//     only_closed=true, and a window the service refuses as
//     range_too_large is split until the whole interval is covered;
//  3. while coverage.gaps is not empty the channel is not declared
//     recovered and the health is reported;
//  4. the channel is subscribed again with the cursor of the last
//     processed sequence number;
//  5. a cursor_expired rejection widens the REST window and the channel is
//     subscribed again without a cursor;
//  6. every candle is merged by the candle key and the revision.
func (c *Client) Restore(ctx context.Context, channel Channel) (Recovery, error) {
	if err := c.EnsureConnected(ctx); err != nil {
		return Recovery{}, err
	}
	duration, ok := barDuration(channel.Bar)
	if !ok {
		return Recovery{}, fmt.Errorf("streamclient: unknown bar literal %q", channel.Bar)
	}
	recoverer := NewRecoverer(c.config)
	now := c.config.Now().UTC()
	bars := c.config.InitialBackfillBars
	state := c.State(channel)
	start := now.Add(-time.Duration(bars) * duration)
	if state.LastClosedOpenTime != "" {
		if parsed, err := time.Parse(timeLayout, state.LastClosedOpenTime); err == nil {
			start = parsed
		}
	}
	recovery := Recovery{Channel: channel}
	withoutCursor := false
	for attempt := 0; attempt < 8; attempt++ {
		result, err := recoverer.Backfill(ctx, channel, start, now)
		if err != nil {
			return Recovery{}, err
		}
		for _, candle := range result.Candles {
			c.store.Merge(channel, candle)
		}
		recovery.Candles = c.store.Candles(channel)
		recovery.Gaps = unresolvedGaps(result, duration)
		recovery.Health = result.Health
		recovery.CoverageComplete = len(recovery.Gaps) == 0
		if result.Health == healthUnavailable {
			// The contract blocks the recovery on the health as well as
			// on the gaps: a channel whose newest closed candle is
			// missing, whose age cannot be measured or that this
			// deployment does not collect is never declared recovered
			// and is never subscribed again, even when the window has
			// no gap left.
			recovery.CoverageComplete = false
			return recovery, nil
		}
		if !recovery.CoverageComplete || result.Health != "healthy" {
			// Complete coverage alone is insufficient: data health must be
			// healthy before the consumer resumes the stream.
			return recovery, nil
		}
		var cursor *int64
		if state.LastSeq > 0 && !recovery.Widened && !withoutCursor {
			value := state.LastSeq
			cursor = &value
		}
		if err := c.Subscribe(ctx, channel, cursor); err != nil {
			return Recovery{}, err
		}
		answer, err := c.readAnswer(ctx)
		if err != nil {
			return Recovery{}, err
		}
		switch {
		case answer.Op == opSubscribed:
			recovery.Resubscribed = true
			recovery.Cursor = cursor
			return recovery, nil
		case answer.Op == opRejected && answer.Code == codeCursorExpired:
			bars *= 2
			if bars > c.config.MaxBackfillBars {
				return Recovery{}, fmt.Errorf("streamclient: the retained window cannot be covered by a backfill of %d bars", bars)
			}
			start = now.Add(-time.Duration(bars) * duration).Truncate(duration)
			recovery.Widened = true
			state = c.State(channel)
			continue
		case answer.Op == opRejected:
			return Recovery{}, fmt.Errorf("streamclient: the subscription was refused with %s", answer.Code)
		case answer.Op == opError && answer.Code == codeSlowConsumer:
			// The server closed the connection because the consumer did
			// not keep up with the replay. The channel is restored
			// again: the connection is rebuilt, the window is read again
			// and the consumer subscribes without a cursor, so the
			// events that were not delivered are covered by the REST
			// backfill instead of by a replay.
			recovery.SlowConsumer = true
			withoutCursor = true
			if err := c.Close(); err != nil {
				return Recovery{}, err
			}
			if err := c.EnsureConnected(ctx); err != nil {
				return Recovery{}, err
			}
			state = c.State(channel)
			continue
		case answer.Op == opError:
			return Recovery{}, fmt.Errorf("streamclient: the connection ended with %s", answer.Code)
		default:
			return Recovery{}, fmt.Errorf("streamclient: the subscription was answered with %q", answer.Op)
		}
	}
	return Recovery{}, fmt.Errorf("streamclient: the subscription was not accepted after widening the window")
}

// unresolvedGaps returns the gaps of a backfill window that are real holes
// of the closed history.
//
// The contract asks the consumer to read the window [last confirmed
// open_time, now) and to refuse the recovery while coverage.gaps is not
// empty. A window that ends inside a bar that has not closed yet always
// carries one gap: the interval between the close of the newest closed
// candle and now. That interval is not a hole of the data, it is the bar
// that is still forming, so it is not counted as unresolved. Every gap
// that starts before the close of the newest closed candle is a real hole
// and keeps the channel from being declared recovered.
func unresolvedGaps(result BackfillResult, bar time.Duration) []Gap {
	if result.LastClosedOpenTime == "" {
		return result.Gaps
	}
	newest, err := time.Parse(timeLayout, result.LastClosedOpenTime)
	if err != nil {
		return result.Gaps
	}
	tail := newest.Add(bar)
	unresolved := make([]Gap, 0, len(result.Gaps))
	for _, gap := range result.Gaps {
		from, err := time.Parse(timeLayout, gap.From)
		if err != nil || from.Before(tail) {
			unresolved = append(unresolved, gap)
		}
	}
	return unresolved
}

// readAnswer reads frames until the server answers the subscription of
// the consumer. The events that arrive before the answer are merged into
// the store by Next.
func (c *Client) readAnswer(ctx context.Context) (Frame, error) {
	for {
		frame, err := c.Next(ctx)
		if err != nil {
			return Frame{}, err
		}
		switch frame.Op {
		case opSubscribed, opUnsubscribed, opRejected, opError:
			return frame, nil
		default:
			continue
		}
	}
}

// barDuration returns the duration of one bar literal.
func barDuration(bar string) (time.Duration, bool) {
	switch bar {
	case "5m":
		return 5 * time.Minute, true
	case "1h":
		return time.Hour, true
	case "4h":
		return 4 * time.Hour, true
	case "1d":
		return 24 * time.Hour, true
	default:
		return 0, false
	}
}

// categoryOf returns the product category of one instrument. The rule is
// the frozen one: a -SWAP suffix means SWAP and everything else means
// SPOT.
func categoryOf(instID string) string {
	if strings.HasSuffix(instID, "-SWAP") {
		return "SWAP"
	}
	return "SPOT"
}
