// Zero-dependency binary stream multiplexer with per-stream flow control (M5-D1, N2).
// Wire format: fixed 9-byte big-endian header [type:1][stream_id:4][len:4] + payload (max 64 KiB).
package preview

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"time"
)

const (
	FrameOpen         byte = 1
	FrameOpenOK       byte = 2
	FrameOpenErr      byte = 3
	FrameData         byte = 4
	FrameWindowUpdate byte = 5
	FrameHalfClose    byte = 6
	FrameReset        byte = 7
	FramePing         byte = 8
	FramePong         byte = 9

	muxHeaderSize          = 9
	MaxFramePayload        = 64 * 1024
	DefaultInitialWindow   = 256 * 1024
	windowUpdateThreshold  = 64 * 1024
	DefaultMaxStreams      = 32
	defaultOpenWaitTimeout = 10 * time.Second
)

// OpenHandler handles incoming remote FrameOpen requests. Returning nil sends FrameOpenOK and binds the stream;
// returning an error sends FrameOpenErr with errCodeFor(err) and tears down the stream.
type OpenHandler func(ctx context.Context, stream *Stream, meta []byte) error

// MuxSession multiplexes full-duplex flow-controlled byte streams over a single ordered byte transport.
type muxCtrlFrame struct {
	typ      byte
	streamID uint32
	payload  []byte
}

type MuxSession struct {
	rw          io.ReadWriteCloser
	isClient    bool
	maxStreams  int
	onOpen      OpenHandler
	onIdleDelta func(active int)

	writeMu sync.Mutex
	ctrlCh  chan muxCtrlFrame
	mu      sync.Mutex
	streams map[uint32]*Stream
	nextID  uint32
	closed  bool
	closeCh chan struct{}
	ctx     context.Context
	cancel  context.CancelFunc
	lastAct atomic.Int64
}

// NewMuxSession starts the background frame reader loop on rw.
// Use isClient=true on the initiator side (odd stream IDs) and isClient=false on the acceptor side (even stream IDs).
func NewMuxSession(parent context.Context, rw io.ReadWriteCloser, isClient bool, maxStreams int, onOpen OpenHandler) *MuxSession {
	if maxStreams <= 0 {
		maxStreams = DefaultMaxStreams
	}
	ctx, cancel := context.WithCancel(parent)
	startID := uint32(1)
	if !isClient {
		startID = 2
	}
	s := &MuxSession{
		rw:         rw,
		isClient:   isClient,
		maxStreams: maxStreams,
		onOpen:     onOpen,
		streams:    make(map[uint32]*Stream),
		nextID:     startID,
		ctrlCh:     make(chan muxCtrlFrame, 64),
		closeCh:    make(chan struct{}),
		ctx:        ctx,
		cancel:     cancel,
	}
	s.touch()
	go s.ctrlWriteLoop()
	go s.readLoop()
	return s
}

func (s *MuxSession) touch() { s.lastAct.Store(time.Now().UnixNano()) }

// LastActivity returns the timestamp of the last sent or received frame.
func (s *MuxSession) LastActivity() time.Time { return time.Unix(0, s.lastAct.Load()) }

// ActiveStreams returns the current number of open multiplexed streams.
func (s *MuxSession) ActiveStreams() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.streams)
}

// Done is closed when the underlying transport closes or fails.
func (s *MuxSession) Done() <-chan struct{} { return s.closeCh }

// IsClosed reports whether the mux session has terminated.
func (s *MuxSession) IsClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

// Close closes the underlying transport and resets all active streams.
func (s *MuxSession) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	active := make([]*Stream, 0, len(s.streams))
	for _, st := range s.streams {
		active = append(active, st)
	}
	s.streams = make(map[uint32]*Stream)
	s.mu.Unlock()

	s.cancel()
	for _, st := range active {
		st.forceClose(io.ErrClosedPipe)
	}
	err := s.rw.Close()
	select {
	case <-s.closeCh:
	default:
		close(s.closeCh)
	}
	return err
}

func (s *MuxSession) writeFrame(typ byte, streamID uint32, payload []byte) error {
	if len(payload) > MaxFramePayload {
		return fmt.Errorf("mux frame too large: %d", len(payload))
	}
	var hdr [muxHeaderSize]byte
	hdr[0] = typ
	binary.BigEndian.PutUint32(hdr[1:5], streamID)
	binary.BigEndian.PutUint32(hdr[5:9], uint32(len(payload)))
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	s.touch()
	if _, err := s.rw.Write(hdr[:]); err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err := s.rw.Write(payload); err != nil {
			return err
		}
	}
	return nil
}

// Open opens a new outbound stream with arbitrary metadata payload and waits for peer OPEN_OK or OPEN_ERR.
func (s *MuxSession) Open(ctx context.Context, meta []byte) (*Stream, error) {
	if len(meta) > MaxFramePayload {
		return nil, errors.New("preview-open-meta-too-large")
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, io.ErrClosedPipe
	}
	if len(s.streams) >= s.maxStreams {
		s.mu.Unlock()
		return nil, ErrQuotaExceeded
	}
	id := s.nextID
	s.nextID += 2
	st := newStream(s, id)
	s.streams[id] = st
	count := len(s.streams)
	cb := s.onIdleDelta
	s.mu.Unlock()
	if cb != nil {
		cb(count)
	}

	if err := s.writeFrame(FrameOpen, id, meta); err != nil {
		s.removeStream(id)
		st.forceClose(err)
		return nil, err
	}
	waitCtx, cancel := context.WithTimeout(ctx, defaultOpenWaitTimeout)
	defer cancel()
	select {
	case err := <-st.openCh:
		if err != nil {
			s.removeStream(id)
			st.forceClose(err)
			return nil, err
		}
		return st, nil
	case <-waitCtx.Done():
		_ = s.writeFrame(FrameReset, id, []byte("open-timeout"))
		s.removeStream(id)
		st.forceClose(waitCtx.Err())
		return nil, waitCtx.Err()
	case <-s.closeCh:
		s.removeStream(id)
		st.forceClose(io.ErrClosedPipe)
		return nil, io.ErrClosedPipe
	}
}

// Ping sends a keepalive FramePing.
func (s *MuxSession) Ping() error { return s.writeFrame(FramePing, 0, nil) }

func (s *MuxSession) ctrlWriteLoop() {
	for {
		select {
		case <-s.closeCh:
			return
		case f := <-s.ctrlCh:
			if err := s.writeFrame(f.typ, f.streamID, f.payload); err != nil {
				_ = s.Close()
				return
			}
		}
	}
}

func (s *MuxSession) enqueueControl(typ byte, streamID uint32, payload []byte) {
	select {
	case s.ctrlCh <- muxCtrlFrame{typ: typ, streamID: streamID, payload: payload}:
	case <-s.closeCh:
	default:
		_ = s.Close()
	}
}

func (s *MuxSession) removeStream(id uint32) {
	s.mu.Lock()
	_, existed := s.streams[id]
	delete(s.streams, id)
	count := len(s.streams)
	cb := s.onIdleDelta
	s.mu.Unlock()
	if existed && cb != nil {
		cb(count)
	}
}

func (s *MuxSession) readLoop() {
	defer func() { _ = s.Close() }()
	var hdr [muxHeaderSize]byte
	for {
		if _, err := io.ReadFull(s.rw, hdr[:]); err != nil {
			return
		}
		s.touch()
		typ := hdr[0]
		id := binary.BigEndian.Uint32(hdr[1:5])
		n := binary.BigEndian.Uint32(hdr[5:9])
		if n > MaxFramePayload {
			return
		}
		var payload []byte
		if n > 0 {
			payload = make([]byte, n)
			if _, err := io.ReadFull(s.rw, payload); err != nil {
				return
			}
		}
		switch typ {
		case FramePing:
			s.enqueueControl(FramePong, 0, payload)
		case FramePong:
		case FrameOpen:
			s.handleIncomingOpen(id, payload)
		case FrameOpenOK:
			if st := s.lookup(id); st != nil {
				st.resolveOpen(nil)
			}
		case FrameOpenErr:
			if st := s.lookup(id); st != nil {
				msg := string(payload)
				if msg == "" {
					msg = "preview-open-failed"
				}
				st.resolveOpen(errors.New(msg))
			}
		case FrameData:
			if st := s.lookup(id); st != nil {
				if err := st.pushRecv(payload); err != nil {
					s.enqueueControl(FrameReset, id, []byte("flow-control-violation"))
					s.removeStream(id)
					st.forceClose(err)
				}
			}
		case FrameWindowUpdate:
			if len(payload) == 4 {
				delta := binary.BigEndian.Uint32(payload)
				if st := s.lookup(id); st != nil && delta > 0 {
					st.addSendWindow(int64(delta))
				}
			}
		case FrameHalfClose:
			if st := s.lookup(id); st != nil {
				st.markRemoteEOF()
			}
		case FrameReset:
			if st := s.lookup(id); st != nil {
				s.removeStream(id)
				st.forceClose(fmt.Errorf("stream reset: %s", string(payload)))
			}
		default:
			return
		}
	}
}

func (s *MuxSession) lookup(id uint32) *Stream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[id]
}

func (s *MuxSession) handleIncomingOpen(id uint32, meta []byte) {
	if s.onOpen == nil {
		s.enqueueControl(FrameOpenErr, id, []byte("preview-unsupported"))
		return
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	if _, dup := s.streams[id]; dup {
		s.mu.Unlock()
		s.enqueueControl(FrameOpenErr, id, []byte("duplicate-stream-id"))
		return
	}
	if len(s.streams) >= s.maxStreams {
		s.mu.Unlock()
		s.enqueueControl(FrameOpenErr, id, []byte(ErrQuotaExceeded.Error()))
		return
	}
	st := newStream(s, id)
	s.streams[id] = st
	count := len(s.streams)
	cb := s.onIdleDelta
	s.mu.Unlock()
	if cb != nil {
		cb(count)
	}

	go func() {
		if err := s.onOpen(s.ctx, st, meta); err != nil {
			_ = s.writeFrame(FrameOpenErr, id, []byte(ErrorCode(err)))
			s.removeStream(id)
			st.forceClose(err)
		}
	}()
}
