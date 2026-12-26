package runner

import (
	"errors"
	"io"
	"sync"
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
				r.stdinWriteMu.Lock()
				_, err := io.WriteString(w, msg.text)
				r.stdinWriteMu.Unlock()
				if err != nil {
					r.mu.Lock()
					r.stdinClosed = true
					r.mu.Unlock()
					r.inputQ.close()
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

// writeStdinBounded writes a control frame to process stdin without blocking the RPC worker forever (P0-4).
func writeStdinBounded(mu *sync.Mutex, w io.Writer, data []byte, timeout time.Duration) error {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	errCh := make(chan error, 1)
	go func() {
		mu.Lock()
		defer mu.Unlock()
		_, err := w.Write(data)
		errCh <- err
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case err := <-errCh:
		return err
	case <-timer.C:
		return errors.New("stdin-write-timeout")
	}
}
