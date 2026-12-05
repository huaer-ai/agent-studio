// Package ringbuf implements a bounded, thread-safe monotonic seq event buffer for I11 reconnect replay.
package ringbuf

import (
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type subscriber struct {
	mu     sync.Mutex // serializes callback invocation per subscriber
	qmu    sync.Mutex // leaf lock protecting queue and closed
	queue  []proto.AgentEvent
	closed bool
	fn     func(proto.AgentEvent)
}

func (s *subscriber) enqueue(ev proto.AgentEvent) {
	s.qmu.Lock()
	if !s.closed {
		s.queue = append(s.queue, ev)
	}
	s.qmu.Unlock()
}

func (s *subscriber) drain() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for {
		s.qmu.Lock()
		if s.closed || len(s.queue) == 0 {
			s.qmu.Unlock()
			return
		}
		ev := s.queue[0]
		s.queue = s.queue[1:]
		s.qmu.Unlock()
		s.fn(ev)
	}
}

// Buffer stores up to capacity recent events with strictly monotonic seq numbers starting at 1.
type Buffer struct {
	mu       sync.RWMutex
	runID    string
	capacity int
	items    []proto.AgentEvent
	nextSeq  uint64
	subs     map[uint64]*subscriber
	nextSub  uint64
}

// New creates a ring buffer for one AgentRun.
func New(runID string, capacity int) *Buffer {
	if capacity <= 0 {
		capacity = 1024
	}
	return &Buffer{
		runID:    runID,
		capacity: capacity,
		items:    make([]proto.AgentEvent, 0, min(capacity, 64)),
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
	if len(b.items) >= b.capacity {
		copy(b.items, b.items[1:])
		b.items[len(b.items)-1] = ev
	} else {
		b.items = append(b.items, ev)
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
	oldest := b.items[0].Seq
	if lastSeq > 0 && lastSeq+1 < oldest {
		truncated = true
	} else if lastSeq == 0 && oldest > 1 {
		truncated = true
	}
	out := make([]proto.AgentEvent, 0, len(b.items))
	for _, ev := range b.items {
		if ev.Seq > lastSeq {
			out = append(out, ev)
		}
	}
	return out, currentLast, truncated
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
		sub.queue = nil
		sub.qmu.Unlock()
	}
}
