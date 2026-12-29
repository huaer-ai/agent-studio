package hostexec

import (
	"errors"
	"io"
	"sync"
)

const (
	maxStdinQueueBytes  = 16 * 1024 * 1024
	ptySubQueueMaxEvents = 256
)

// ptySubscriber decouples PTY master reads from slow RPC/WS event consumers via a bounded FIFO queue (D-REL-08).
type ptySubscriber struct {
	mu     sync.Mutex
	cond   *sync.Cond
	events []Event
	closed bool
}

func newPTYSubscriber(fn func(Event)) *ptySubscriber {
	sub := &ptySubscriber{}
	sub.cond = sync.NewCond(&sub.mu)
	go sub.drain(fn)
	return sub
}

func (s *ptySubscriber) enqueue(ev Event) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	if len(s.events) >= ptySubQueueMaxEvents {
		dropIdx := -1
		for i, cur := range s.events {
			if cur.Kind != "exit" {
				dropIdx = i
				break
			}
		}
		if dropIdx >= 0 {
			copy(s.events[dropIdx:], s.events[dropIdx+1:])
			s.events[len(s.events)-1] = Event{}
			s.events = s.events[:len(s.events)-1]
		} else if ev.Kind != "exit" {
			s.mu.Unlock()
			return
		}
	}
	s.events = append(s.events, ev)
	if ev.Kind == "exit" {
		s.closed = true
	}
	s.cond.Signal()
	s.mu.Unlock()
}

func (s *ptySubscriber) close() {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		s.events = nil
		s.cond.Broadcast()
	}
	s.mu.Unlock()
}

func (s *ptySubscriber) drain(fn func(Event)) {
	for {
		s.mu.Lock()
		for len(s.events) == 0 && !s.closed {
			s.cond.Wait()
		}
		if len(s.events) == 0 && s.closed {
			s.mu.Unlock()
			return
		}
		ev := s.events[0]
		s.events[0] = Event{}
		s.events = s.events[1:]
		if len(s.events) == 0 {
			s.events = nil
		}
		s.mu.Unlock()
		fn(ev)
		if ev.Kind == "exit" {
			return
		}
	}
}

type stdinQueue struct {
	mu            sync.Mutex
	cond          *sync.Cond
	items         []stdinMsg
	queuedBytes   int
	closed        bool
	writerStarted bool
}

func newStdinQueue() *stdinQueue {
	q := &stdinQueue{}
	q.cond = sync.NewCond(&q.mu)
	return q
}

// enqueue appends one stdin chunk (or EOF) in strict FIFO order without blocking the RPC read loop (#65, B1).
func (q *stdinQueue) enqueue(data []byte, eof bool) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return errors.New("stdin-closed")
	}
	if len(data) > 0 && q.queuedBytes+len(data) > maxStdinQueueBytes {
		return errors.New("stdin-full: process is not reading stdin")
	}
	cp := data
	if len(data) > 0 {
		cp = append([]byte(nil), data...)
		q.queuedBytes += len(cp)
	}
	q.items = append(q.items, stdinMsg{data: cp, eof: eof})
	if eof {
		q.closed = true
	}
	q.cond.Signal()
	return nil
}

// startWriter launches the single per-process writer goroutine that drains items in strict FIFO order.
func (q *stdinQueue) startWriter(w io.WriteCloser, closeOnEOF bool) {
	q.mu.Lock()
	if q.writerStarted {
		q.mu.Unlock()
		return
	}
	q.writerStarted = true
	q.mu.Unlock()
	go func() {
		defer func() {
			if closeOnEOF {
				_ = w.Close()
			}
		}()
		for {
			q.mu.Lock()
			for len(q.items) == 0 && !q.closed {
				q.cond.Wait()
			}
			if len(q.items) == 0 && q.closed {
				q.mu.Unlock()
				return
			}
			msg := q.items[0]
			q.items[0] = stdinMsg{}
			q.items = q.items[1:]
			q.queuedBytes -= len(msg.data)
			if len(q.items) == 0 {
				q.items = nil
			}
			q.mu.Unlock()

			if len(msg.data) > 0 {
				if _, err := w.Write(msg.data); err != nil {
					q.close()
					return
				}
			}
			if msg.eof {
				q.close()
				return
			}
		}
	}()
}

func (q *stdinQueue) close() {
	q.mu.Lock()
	if !q.closed {
		q.closed = true
	}
	q.cond.Broadcast()
	q.mu.Unlock()
}

// StartReservation holds an exec ID synchronously claimed on the RPC read loop so a back-to-back
// exec.stdin or exec.kill NEVER races ahead of process registration (B1, B2).
type StartReservation struct {
	params StartParams
	entry  *procEntry
}

// ReserveStart validates params and atomically claims p.ID in Manager.procs before slow exec setup.
func (m *Manager) ReserveStart(p StartParams) (*StartReservation, error) {
	if p.ID == "" || len(p.Argv) == 0 {
		return nil, errors.New("id and argv are required")
	}
	entry := &procEntry{
		id:           p.ID,
		starting:     true,
		stdinAllowed: p.StdinPipe || p.PTY || p.StdinData != "",
		isPTY:        p.PTY,
		stdinQ:       newStdinQueue(),
		reapedCh:     make(chan struct{}),
	}
	if p.StdinData != "" {
		_ = entry.stdinQ.enqueue([]byte(p.StdinData), !p.StdinPipe && !p.PTY)
	}
	m.mu.Lock()
	if _, exists := m.procs[p.ID]; exists {
		m.mu.Unlock()
		return nil, errors.New("exec-already-exists")
	}
	m.procs[p.ID] = entry
	m.mu.Unlock()
	return &StartReservation{params: p, entry: entry}, nil
}
