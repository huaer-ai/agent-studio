package runner

import (
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"
)

const maxAgentInputQueueBytes = 16 * 1024 * 1024

type agentInputMsg struct {
	text string
	eof  bool
}

type agentInputQueue struct {
	mu            sync.Mutex
	cond          *sync.Cond
	items         []agentInputMsg
	queuedBytes   int
	closed        bool
	writerStarted bool
}

func newAgentInputQueue() *agentInputQueue {
	q := &agentInputQueue{}
	q.cond = sync.NewCond(&q.mu)
	return q
}

// enqueue appends follow-up stdin input in strict FIFO order without blocking the RPC read loop (B1, #65).
func (q *agentInputQueue) enqueue(text string, eof bool) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return errors.New("stdin-closed")
	}
	if len(text) > 0 && q.queuedBytes+len(text) > maxAgentInputQueueBytes {
		return errors.New("stdin-full: agent is not reading stdin")
	}
	q.queuedBytes += len(text)
	q.items = append(q.items, agentInputMsg{text: text, eof: eof})
	if eof {
		q.closed = true
	}
	q.cond.Signal()
	return nil
}

func (q *agentInputQueue) close() {
	q.mu.Lock()
	q.closed = true
	q.cond.Broadcast()
	q.mu.Unlock()
}

func (q *agentInputQueue) abort() {
	q.mu.Lock()
	q.items = nil
	q.queuedBytes = 0
	q.closed = true
	q.cond.Broadcast()
	q.mu.Unlock()
}

func (r *ManagedProcess) startInputWriter(w io.WriteCloser) {
	if r.inputQ == nil || w == nil {
		return
	}
	r.inputQ.mu.Lock()
	if r.inputQ.writerStarted {
		r.inputQ.mu.Unlock()
		return
	}
	r.inputQ.writerStarted = true
	r.inputQ.mu.Unlock()
	go func() {
		for {
			r.inputQ.mu.Lock()
			for len(r.inputQ.items) == 0 && !r.inputQ.closed {
				r.inputQ.cond.Wait()
			}
			if len(r.inputQ.items) == 0 && r.inputQ.closed {
				r.inputQ.mu.Unlock()
				return
			}
			msg := r.inputQ.items[0]
			r.inputQ.items[0] = agentInputMsg{}
			r.inputQ.items = r.inputQ.items[1:]
			r.inputQ.queuedBytes -= len(msg.text)
			if len(r.inputQ.items) == 0 {
				r.inputQ.items = nil
			}
			r.inputQ.mu.Unlock()

			if msg.text != "" {
				err := writeStdinBounded(&r.stdinWriteMu, w, []byte(msg.text), 15*time.Second)
				if err != nil {
					_ = w.Close()
					r.mu.Lock()
					r.stdinClosed = true
					if r.stdin == w {
						r.stdin = nil
					}
					r.mu.Unlock()
					r.inputQ.abort()
					return
				}
			}
			if msg.eof {
				r.stdinWriteMu.Lock()
				_ = w.Close()
				r.stdinWriteMu.Unlock()
				r.mu.Lock()
				r.stdinClosed = true
				r.mu.Unlock()
				r.inputQ.close()
				return
			}
		}
	}()
}

func (r *ManagedProcess) closeInputQueue() {
	if r.inputQ != nil {
		r.inputQ.close()
	}
}

func (r *ManagedProcess) abortInputQueue() {
	if r.inputQ != nil {
		r.inputQ.abort()
	}
}

// writeStdinBounded writes a control frame to process stdin without blocking the RPC worker forever (P0-4, D2-P0-1).
// On timeout it marks the write aborted and closes w immediately so a late queued goroutine can never emit a ghost frame.
func writeStdinBounded(mu *sync.Mutex, w io.WriteCloser, data []byte, timeout time.Duration) error {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	var aborted atomic.Bool
	errCh := make(chan error, 1)
	go func() {
		mu.Lock()
		defer mu.Unlock()
		if aborted.Load() {
			errCh <- errors.New("stdin-write-timeout")
			return
		}
		if dw, ok := w.(interface{ SetWriteDeadline(time.Time) error }); ok {
			_ = dw.SetWriteDeadline(time.Now().Add(timeout))
			defer func() { _ = dw.SetWriteDeadline(time.Time{}) }()
		}
		_, err := w.Write(data)
		errCh <- err
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-errCh:
		return err
	case <-timer.C:
		aborted.Store(true)
		if w != nil {
			_ = w.Close()
		}
		return errors.New("stdin-write-timeout")
	}
}
