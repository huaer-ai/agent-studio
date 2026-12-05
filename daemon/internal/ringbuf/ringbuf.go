// Package ringbuf implements a bounded, thread-safe monotonic seq event buffer for I11 reconnect replay.
package ringbuf

import (
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// Buffer stores up to capacity recent events with strictly monotonic seq numbers starting at 1.
type Buffer struct {
	mu       sync.RWMutex
	runID    string
	capacity int
	items    []proto.AgentEvent
	nextSeq  uint64
	subs     map[uint64]func(proto.AgentEvent)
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
		subs:     make(map[uint64]func(proto.AgentEvent)),
	}
}

// AppendOnly records one event and assigns the next monotonic seq without invoking subscriber callbacks.
// Callers holding another mutex can call AppendOnly inside their lock and Notify outside to keep state
// mutations strictly ordered with ring seq numbers without risking subscriber callback lock inversion.
func (b *Buffer) AppendOnly(kind string, data map[string]any) (proto.AgentEvent, []func(proto.AgentEvent)) {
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
	callbacks := make([]func(proto.AgentEvent), 0, len(b.subs))
	for _, fn := range b.subs {
		callbacks = append(callbacks, fn)
	}
	b.mu.Unlock()
	return ev, callbacks
}

// Notify invokes subscriber callbacks snapshotted by AppendOnly.
func Notify(ev proto.AgentEvent, callbacks []func(proto.AgentEvent)) {
	for _, fn := range callbacks {
		fn(ev)
	}
}

// Append records one event, assigns the next monotonic seq, and notifies subscribers.
func (b *Buffer) Append(kind string, data map[string]any) proto.AgentEvent {
	ev, callbacks := b.AppendOnly(kind, data)
	Notify(ev, callbacks)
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

// Subscribe registers a callback for future events and returns an unsubscribe function.
func (b *Buffer) Subscribe(fn func(proto.AgentEvent)) func() {
	b.mu.Lock()
	b.nextSub++
	id := b.nextSub
	b.subs[id] = fn
	b.mu.Unlock()
	return func() {
		b.mu.Lock()
		delete(b.subs, id)
		b.mu.Unlock()
	}
}
