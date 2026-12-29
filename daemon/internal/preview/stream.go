// Flow-controlled full-duplex Stream inside a preview.MuxSession (M5-D1, N2).
package preview

import (
	"encoding/binary"
	"errors"
	"io"
	"os"
	"sync"
	"time"
)

// AcceptOpen sends FrameOpenOK for an inbound stream accepted by OpenHandler.
func (st *Stream) AcceptOpen() error {
	return st.sess.writeFrame(FrameOpenOK, st.id, nil)
}

// Stream is a single flow-controlled full-duplex byte stream inside a MuxSession.
type Stream struct {
	sess   *MuxSession
	id     uint32
	openCh chan error

	recvMu            sync.Mutex
	recvCond          *sync.Cond
	recvBuf           []byte
	recvConsumed      int
	remoteEOF         bool
	closedErr         error
	localClosed       bool
	localWriteEOF     bool
	readTimedOut      bool
	readDeadlineTimer *time.Timer
	readDeadlineGen   uint64

	sendMu   sync.Mutex
	sendCond *sync.Cond
	sendWin  int64
}

func newStream(sess *MuxSession, id uint32) *Stream {
	st := &Stream{
		sess:    sess,
		id:      id,
		openCh:  make(chan error, 1),
		sendWin: DefaultInitialWindow,
	}
	st.recvCond = sync.NewCond(&st.recvMu)
	st.sendCond = sync.NewCond(&st.sendMu)
	return st
}

func (st *Stream) resolveOpen(err error) {
	select {
	case st.openCh <- err:
	default:
	}
}

func (st *Stream) pushRecv(p []byte) error {
	st.recvMu.Lock()
	defer st.recvMu.Unlock()
	if st.closedErr != nil || st.localClosed {
		return nil
	}
	if len(st.recvBuf)+len(p) > DefaultInitialWindow*2 {
		return errors.New("receive window overflow")
	}
	st.recvBuf = append(st.recvBuf, p...)
	st.recvCond.Broadcast()
	return nil
}

func (st *Stream) markRemoteEOF() {
	st.recvMu.Lock()
	st.remoteEOF = true
	bothDone := st.localWriteEOF
	st.recvCond.Broadcast()
	st.recvMu.Unlock()
	if bothDone {
		st.sess.removeStream(st.id)
	}
}

func (st *Stream) addSendWindow(delta int64) {
	st.sendMu.Lock()
	st.sendWin += delta
	st.sendCond.Broadcast()
	st.sendMu.Unlock()
}

func (st *Stream) forceClose(err error) {
	st.resolveOpen(err)
	st.recvMu.Lock()
	if st.closedErr == nil {
		st.closedErr = err
	}
	st.localClosed = true
	if st.readDeadlineTimer != nil {
		st.readDeadlineTimer.Stop()
		st.readDeadlineTimer = nil
	}
	st.recvCond.Broadcast()
	st.recvMu.Unlock()

	st.sendMu.Lock()
	st.sendCond.Broadcast()
	st.sendMu.Unlock()
}

// SetReadDeadline sets a bounded read deadline on the multiplexed stream (D-REL-01).
// Passing zero clears the deadline; expired reads return os.ErrDeadlineExceeded.
func (st *Stream) SetReadDeadline(t time.Time) error {
	st.recvMu.Lock()
	defer st.recvMu.Unlock()
	if st.readDeadlineTimer != nil {
		st.readDeadlineTimer.Stop()
		st.readDeadlineTimer = nil
	}
	st.readDeadlineGen++
	gen := st.readDeadlineGen
	if t.IsZero() {
		st.readTimedOut = false
		return nil
	}
	d := time.Until(t)
	if d <= 0 {
		st.readTimedOut = true
		st.recvCond.Broadcast()
		return nil
	}
	st.readTimedOut = false
	st.readDeadlineTimer = time.AfterFunc(d, func() {
		st.recvMu.Lock()
		if st.readDeadlineGen == gen {
			st.readTimedOut = true
			st.recvCond.Broadcast()
		}
		st.recvMu.Unlock()
	})
	return nil
}

func (st *Stream) Read(p []byte) (int, error) {
	st.recvMu.Lock()
	for len(st.recvBuf) == 0 && !st.remoteEOF && st.closedErr == nil && !st.localClosed && !st.readTimedOut {
		st.recvCond.Wait()
	}
	if len(st.recvBuf) > 0 {
		n := copy(p, st.recvBuf)
		st.recvBuf = st.recvBuf[n:]
		if len(st.recvBuf) == 0 {
			st.recvBuf = nil
		}
		st.recvConsumed += n
		var credit uint32
		if st.recvConsumed >= windowUpdateThreshold {
			credit = uint32(st.recvConsumed)
			st.recvConsumed = 0
		}
		st.recvMu.Unlock()
		if credit > 0 {
			b := make([]byte, 4)
			binary.BigEndian.PutUint32(b, credit)
			st.sess.enqueueControl(FrameWindowUpdate, st.id, b)
		}
		return n, nil
	}
	timedOut := st.readTimedOut
	err := st.closedErr
	remoteEOF := st.remoteEOF
	st.recvMu.Unlock()
	if timedOut {
		return 0, os.ErrDeadlineExceeded
	}
	if remoteEOF {
		return 0, io.EOF
	}
	if err != nil {
		return 0, err
	}
	return 0, io.EOF
}

func (st *Stream) Write(p []byte) (int, error) {
	total := 0
	for len(p) > 0 {
		st.sendMu.Lock()
		for st.sendWin <= 0 {
			st.recvMu.Lock()
			done := st.localClosed || st.localWriteEOF || st.closedErr != nil
			st.recvMu.Unlock()
			if done {
				st.sendMu.Unlock()
				return total, io.ErrClosedPipe
			}
			st.sendCond.Wait()
		}
		st.recvMu.Lock()
		done := st.localClosed || st.localWriteEOF || st.closedErr != nil
		st.recvMu.Unlock()
		if done {
			st.sendMu.Unlock()
			return total, io.ErrClosedPipe
		}
		chunk := len(p)
		if chunk > MaxFramePayload {
			chunk = MaxFramePayload
		}
		if int64(chunk) > st.sendWin {
			chunk = int(st.sendWin)
		}
		st.sendWin -= int64(chunk)
		st.sendMu.Unlock()

		if err := st.sess.writeFrame(FrameData, st.id, p[:chunk]); err != nil {
			st.forceClose(err)
			return total, err
		}
		p = p[chunk:]
		total += chunk
	}
	return total, nil
}

// CloseWrite sends FrameHalfClose without closing the read side.
func (st *Stream) CloseWrite() error {
	st.recvMu.Lock()
	if st.localWriteEOF || st.localClosed {
		st.recvMu.Unlock()
		return nil
	}
	st.localWriteEOF = true
	bothDone := st.remoteEOF
	st.recvCond.Broadcast()
	st.recvMu.Unlock()

	st.sendMu.Lock()
	st.sendCond.Broadcast()
	st.sendMu.Unlock()

	err := st.sess.writeFrame(FrameHalfClose, st.id, nil)
	if bothDone {
		st.sess.removeStream(st.id)
	}
	return err
}

// Close terminates the stream and sends FrameReset if not already gracefully half-closed.
func (st *Stream) Close() error {
	st.recvMu.Lock()
	alreadyClosed := st.localClosed
	clean := st.remoteEOF && st.localWriteEOF
	st.localClosed = true
	if st.closedErr == nil {
		st.closedErr = io.EOF
	}
	if st.readDeadlineTimer != nil {
		st.readDeadlineTimer.Stop()
		st.readDeadlineTimer = nil
	}
	st.recvCond.Broadcast()
	st.recvMu.Unlock()

	st.sendMu.Lock()
	st.sendCond.Broadcast()
	st.sendMu.Unlock()

	st.sess.removeStream(st.id)
	if !alreadyClosed && !clean {
		// D-REL-02: Enqueue FrameReset asynchronously so Stream.Close never blocks on a wedged peer socket.
		st.sess.enqueueControl(FrameReset, st.id, nil)
	}
	return nil
}

// ErrorCode maps typed preview errors onto stable machine-readable error codes.
func ErrorCode(err error) string {
	switch {
	case errors.Is(err, ErrPortForbidden):
		return ErrPortForbidden.Error()
	case errors.Is(err, ErrPortUnreachable):
		return ErrPortUnreachable.Error()
	case errors.Is(err, ErrBridgeUnsupported):
		return ErrBridgeUnsupported.Error()
	case errors.Is(err, ErrQuotaExceeded):
		return ErrQuotaExceeded.Error()
	case errors.Is(err, ErrRequiresReverseWS):
		return ErrRequiresReverseWS.Error()
	default:
		if err == nil {
			return ""
		}
		return err.Error()
	}
}
