// Package ringbuf implements a bounded, thread-safe monotonic seq event buffer for I11 reconnect replay.
package ringbuf

import (
	"encoding/json"
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// DefaultAttachMaxBytes caps a single agent.attach JSON payload well below the 16 MiB transport frame limit (#67).
const (
	DefaultAttachMaxBytes      = 4 * 1024 * 1024
	defaultMaxRingBytes        = 32 * 1024 * 1024
	maxSubscriberQueue         = 512
	maxCriticalSubscriberQueue = 1024
	maxEstimateDepth           = 16
	eventOverheadBytes         = 128
)

type ringItem struct {
	ev    proto.AgentEvent
	bytes int
}

func estimateEventBytes(ev proto.AgentEvent) int {
	n := eventOverheadBytes + len(ev.RunID) + len(ev.Timestamp) + len(ev.Kind)
	if len(ev.Data) > 0 {
		n += estimateAnyBytes(ev.Data, 0)
	}
	return n
}

func estimateAnyBytes(v any, depth int) int {
	if v == nil || depth >= maxEstimateDepth {
		return 16
	}
	switch x := v.(type) {
	case string:
		return 16 + len(x)
	case []byte:
		return 24 + len(x)
	case json.RawMessage:
		return 24 + len(x)
	case json.Number:
		return 16 + len(x)
	case map[string]any:
		n := 48
		for k, val := range x {
			n += 16 + len(k) + estimateAnyBytes(val, depth+1)
		}
		return n
	case map[string]string:
		n := 48
		for k, val := range x {
			n += 32 + len(k) + len(val)
		}
		return n
	case []any:
		n := 24
		for _, elem := range x {
			n += estimateAnyBytes(elem, depth+1)
		}
		return n
	case []string:
		n := 24
		for _, s := range x {
			n += 16 + len(s)
		}
		return n
	case []map[string]any:
		n := 24
		for _, elem := range x {
			n += estimateAnyBytes(elem, depth+1)
		}
		return n
	default:
		return 16
	}
}

type subscriber struct {
	mu         sync.Mutex // serializes callback invocation per subscriber
	qmu        sync.Mutex // leaf lock protecting queue, head, overflowed, and closed
	queue      []proto.AgentEvent
	head       int
	overflowed bool
	closed     bool
	fn         func(proto.AgentEvent)
}

func isCriticalLiveEvent(kind string) bool {
	switch kind {
	case "exited", "approval_request", "approval_resolved", "error", "model_switched", "resync_required":
		return true
	default:
		return false
	}
}

func (s *subscriber) compactLocked() {
	active := len(s.queue) - s.head
	if active <= 0 {
		clear(s.queue)
		s.queue = nil
		s.head = 0
		return
	}
	if s.head >= 64 && s.head*2 >= len(s.queue) {
		copy(s.queue, s.queue[s.head:])
		clear(s.queue[active:])
		s.queue = s.queue[:active]
		s.head = 0
	}
}

func (s *subscriber) enqueue(ev proto.AgentEvent) {
	s.qmu.Lock()
	defer s.qmu.Unlock()
	if s.closed {
		return
	}
	if s.overflowed {
		// Once overflowed, stop queueing non-terminal noise; still deliver terminal exited state.
		if ev.Kind == "exited" {
			s.queue = append(s.queue, ev)
		}
		return
	}
	active := len(s.queue) - s.head
	if active >= maxSubscriberQueue {
		dropped := false
		for i := s.head; i < len(s.queue); i++ {
			if !isCriticalLiveEvent(s.queue[i].Kind) {
				copy(s.queue[i:], s.queue[i+1:])
				s.queue[len(s.queue)-1] = proto.AgentEvent{}
				s.queue = s.queue[:len(s.queue)-1]
				dropped = true
				break
			}
		}
		if !dropped {
			if !isCriticalLiveEvent(ev.Kind) {
				return
			}
			// Hard cap on critical event backlog (D-REL-04): prevent OOM on slow subscriber + error storm.
			if len(s.queue)-s.head >= maxCriticalSubscriberQueue {
				clear(s.queue)
				s.queue = s.queue[:0]
				s.head = 0
				s.overflowed = true
				s.queue = append(s.queue, proto.AgentEvent{
					RunID:     ev.RunID,
					Seq:       ev.Seq,
					Timestamp: ev.Timestamp,
					Kind:      "resync_required",
					Data: map[string]any{
						"reason":              "subscriber_queue_overflow",
						"dropped_through_seq": ev.Seq,
					},
				})
				if ev.Kind == "exited" {
					s.queue = append(s.queue, ev)
				}
				return
			}
		}
	}
	s.queue = append(s.queue, ev)
}

func (s *subscriber) drain() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for {
		s.qmu.Lock()
		if s.closed || s.head >= len(s.queue) {
			s.compactLocked()
			s.qmu.Unlock()
			return
		}
		ev := s.queue[s.head]
		s.queue[s.head] = proto.AgentEvent{}
		s.head++
		s.compactLocked()
		s.qmu.Unlock()
		s.fn(ev)
	}
}

// Buffer stores up to capacity recent events (and maxBytes estimated RAM) with strictly monotonic seq numbers starting at 1.
type Buffer struct {
	mu         sync.RWMutex
	runID      string
	capacity   int
	maxBytes   int
	totalBytes int
	items      []ringItem
	nextSeq    uint64
	subs       map[uint64]*subscriber
	nextSub    uint64
}

// New creates a ring buffer for one AgentRun bounded by both event count and defaultMaxRingBytes.
func New(runID string, capacity int) *Buffer {
	return NewWithMaxBytes(runID, capacity, defaultMaxRingBytes)
}

// NewWithMaxBytes creates a ring buffer bounded by both event count and an explicit byte budget.
func NewWithMaxBytes(runID string, capacity, maxBytes int) *Buffer {
	if capacity <= 0 {
		capacity = 1024
	}
	if maxBytes <= 0 {
		maxBytes = defaultMaxRingBytes
	}
	return &Buffer{
		runID:    runID,
		capacity: capacity,
		maxBytes: maxBytes,
		items:    make([]ringItem, 0, min(capacity, 64)),
		nextSeq:  1,
		subs:     make(map[uint64]*subscriber),
	}
}

// AppendOnly records one event, assigns the next monotonic seq, and enqueues it in seq order for each
// subscriber without invoking callbacks. Call Notify outside any outer mutex to drain subscribers in strict seq order.
func (b *Buffer) AppendOnly(kind string, data map[string]any) (proto.AgentEvent, []*subscriber) {
	b.mu.Lock()
	ev := proto.AgentEvent{
		RunID:     b.runID,
		Seq:       b.nextSeq,
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		Kind:      kind,
		Data:      data,
	}
	b.nextSeq++
	sz := estimateEventBytes(ev)
	entry := ringItem{ev: ev, bytes: sz}
	if len(b.items) >= b.capacity {
		b.totalBytes -= b.items[0].bytes
		copy(b.items, b.items[1:])
		b.items[len(b.items)-1] = entry
	} else {
		b.items = append(b.items, entry)
	}
	b.totalBytes += sz
	if b.maxBytes > 0 && b.totalBytes > b.maxBytes && len(b.items) > 1 {
		drop := 0
		for len(b.items)-drop > 1 && b.totalBytes > b.maxBytes {
			b.totalBytes -= b.items[drop].bytes
			drop++
		}
		if drop > 0 {
			remain := len(b.items) - drop
			copy(b.items, b.items[drop:])
			clear(b.items[remain:])
			b.items = b.items[:remain]
		}
	}
	subs := make([]*subscriber, 0, len(b.subs))
	for _, sub := range b.subs {
		sub.enqueue(ev)
		subs = append(subs, sub)
	}
	b.mu.Unlock()
	return ev, subs
}

// Notify drains pending queued events for each subscriber in strict monotonic seq order.
func Notify(_ proto.AgentEvent, subs []*subscriber) {
	for _, sub := range subs {
		sub.drain()
	}
}

// Append records one event, assigns the next monotonic seq, and notifies subscribers in strict seq order.
func (b *Buffer) Append(kind string, data map[string]any) proto.AgentEvent {
	ev, subs := b.AppendOnly(kind, data)
	Notify(ev, subs)
	return ev
}

// LastSeq returns the highest emitted sequence number (0 if none emitted yet).
func (b *Buffer) LastSeq() uint64 {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.nextSeq - 1
}

// Replay returns all retained events with seq > lastSeq, and whether any events were dropped before the buffer tail.
func (b *Buffer) Replay(lastSeq uint64) (events []proto.AgentEvent, currentLast uint64, truncated bool) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	currentLast = b.nextSeq - 1
	if len(b.items) == 0 {
		return []proto.AgentEvent{}, currentLast, false
	}
	oldest := b.items[0].ev.Seq
	if oldest > 1 && lastSeq < oldest-1 {
		truncated = true
	}
	out := make([]proto.AgentEvent, 0, len(b.items))
	for _, item := range b.items {
		if item.ev.Seq > lastSeq {
			out = append(out, item.ev)
		}
	}
	return out, currentLast, truncated
}

// ReplayBounded returns events with seq > lastSeq up to maxBytes of JSON-encoded payload (#67).
// When remaining events exceed maxBytes, hasMore is true and nextSeq points to the last event returned
// so callers can page forward without tripping the 16 MiB WebSocket frame limit.
func (b *Buffer) ReplayBounded(lastSeq uint64, maxBytes int) (events []proto.AgentEvent, currentLast uint64, truncated bool, hasMore bool, nextSeq uint64) {
	if maxBytes <= 0 {
		events, currentLast, truncated = b.Replay(lastSeq)
		nextSeq = currentLast
		return events, currentLast, truncated, false, nextSeq
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	currentLast = b.nextSeq - 1
	if len(b.items) == 0 {
		return []proto.AgentEvent{}, currentLast, false, false, currentLast
	}
	oldest := b.items[0].ev.Seq
	if oldest > 1 && lastSeq < oldest-1 {
		truncated = true
	}
	out := make([]proto.AgentEvent, 0, min(len(b.items), 64))
	used := 2 // JSON array brackets
	for i, item := range b.items {
		ev := item.ev
		if ev.Seq <= lastSeq {
			continue
		}
		raw, err := json.Marshal(ev)
		evBytes := len(raw) + 1
		if err != nil {
			evBytes = 256
		}
		if len(out) > 0 && used+evBytes > maxBytes {
			return out, currentLast, truncated, true, out[len(out)-1].Seq
		}
		if len(out) == 0 && evBytes > maxBytes {
			clipped := proto.AgentEvent{
				RunID:     ev.RunID,
				Seq:       ev.Seq,
				Timestamp: ev.Timestamp,
				Kind:      ev.Kind,
				Data: map[string]any{
					"truncated":      true,
					"original_bytes": len(raw),
					"limit":          maxBytes,
				},
			}
			out = append(out, clipped)
			more := i+1 < len(b.items)
			return out, currentLast, truncated, more, ev.Seq
		}
		out = append(out, ev)
		used += evBytes
	}
	if len(out) > 0 {
		nextSeq = out[len(out)-1].Seq
	} else {
		nextSeq = currentLast
	}
	return out, currentLast, truncated, false, nextSeq
}

// Subscribe registers a callback for future events (delivered in strict seq order) and returns an unsubscribe function.
func (b *Buffer) Subscribe(fn func(proto.AgentEvent)) func() {
	sub := &subscriber{fn: fn}
	b.mu.Lock()
	b.nextSub++
	id := b.nextSub
	b.subs[id] = sub
	b.mu.Unlock()
	return func() {
		b.mu.Lock()
		delete(b.subs, id)
		b.mu.Unlock()
		sub.qmu.Lock()
		sub.closed = true
		clear(sub.queue)
		sub.queue = nil
		sub.head = 0
		sub.qmu.Unlock()
	}
}
