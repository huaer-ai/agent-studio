package rpc

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type subHandle struct {
	unsub  func()
	closed bool
}

type connSubs struct {
	mu     sync.Mutex
	closed bool
	runs   map[string]*subHandle
	execs  map[string]*subHandle
}

func newConnSubs() *connSubs {
	return &connSubs{runs: make(map[string]*subHandle), execs: make(map[string]*subHandle)}
}

func (c *connSubs) hasRun(id string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	h, ok := c.runs[id]
	return ok && h != nil && !h.closed
}

func (c *connSubs) reserve(m *map[string]*subHandle, id string) *subHandle {
	h := &subHandle{}
	c.mu.Lock()
	if c.closed || *m == nil {
		h.closed = true
		c.mu.Unlock()
		return h
	}
	prev := (*m)[id]
	(*m)[id] = h
	var prevUnsub func()
	if prev != nil {
		prev.closed = true
		prevUnsub, prev.unsub = prev.unsub, nil
	}
	c.mu.Unlock()
	if prevUnsub != nil {
		prevUnsub()
	}
	return h
}

func (c *connSubs) bind(m *map[string]*subHandle, id string, h *subHandle, fn func()) {
	if h == nil {
		if fn != nil {
			fn()
		}
		return
	}
	c.mu.Lock()
	if c.closed || h.closed || *m == nil || (*m)[id] != h {
		h.closed = true
		c.mu.Unlock()
		if fn != nil {
			fn()
		}
		return
	}
	if fn == nil {
		delete(*m, id)
		h.closed = true
		c.mu.Unlock()
		return
	}
	h.unsub = fn
	c.mu.Unlock()
}

func (c *connSubs) finish(m *map[string]*subHandle, id string, target *subHandle) {
	c.mu.Lock()
	var fn func()
	if *m != nil {
		cur := (*m)[id]
		if cur != nil && (target == nil || cur == target) {
			cur.closed = true
			fn, cur.unsub = cur.unsub, nil
			delete(*m, id)
		}
	}
	c.mu.Unlock()
	if fn != nil {
		fn()
	}
}

func (c *connSubs) reserveRun(id string) *subHandle             { return c.reserve(&c.runs, id) }
func (c *connSubs) bindRun(id string, h *subHandle, fn func())  { c.bind(&c.runs, id, h, fn) }
func (c *connSubs) delRun(id string, h *subHandle)              { c.finish(&c.runs, id, h) }
func (c *connSubs) reserveExec(id string) *subHandle            { return c.reserve(&c.execs, id) }
func (c *connSubs) bindExec(id string, h *subHandle, fn func()) { c.bind(&c.execs, id, h, fn) }
func (c *connSubs) delExec(id string, h *subHandle)             { c.finish(&c.execs, id, h) }

func (c *connSubs) cleanup() {
	c.mu.Lock()
	c.closed = true
	runs, execs := c.runs, c.execs
	c.runs, c.execs = nil, nil
	var fns []func()
	for _, h := range runs {
		if h != nil {
			h.closed = true
			if h.unsub != nil {
				fns = append(fns, h.unsub)
				h.unsub = nil
			}
		}
	}
	for _, h := range execs {
		if h != nil {
			h.closed = true
			if h.unsub != nil {
				fns = append(fns, h.unsub)
				h.unsub = nil
			}
		}
	}
	c.mu.Unlock()
	for _, fn := range fns {
		fn()
	}
}

func waitGroupBounded(wg *sync.WaitGroup, timeout time.Duration) bool {
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func (s *Server) acquireProfileSync(ctx context.Context) (func(), error) {
	s.profileSyncOnce.Do(func() {
		s.profileSyncSem = make(chan struct{}, 1)
	})
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case s.profileSyncSem <- struct{}{}:
		if err := ctx.Err(); err != nil {
			<-s.profileSyncSem
			return nil, err
		}
		return func() { <-s.profileSyncSem }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// startExecAsync synchronously reserves p.ID on the RPC read loop before spawning in dataPlaneSem
// so a back-to-back exec.stdin or exec.kill NEVER races ahead of process registration (B1, B2).
func (s *Server) startExecAsync(
	ctx context.Context,
	req proto.Request,
	dataPlaneSem chan struct{},
	wg *sync.WaitGroup,
	emitExec func(hostexec.Event),
	subs *connSubs,
	sendResp func(json.RawMessage, any, *proto.RPCError),
	sendBusy func(json.RawMessage, string),
) {
	var p hostexec.StartParams
	if err := decodeParams(req.Params, &p); err != nil {
		sendResp(req.ID, nil, invalidParams(err))
		return
	}
	select {
	case dataPlaneSem <- struct{}{}:
	default:
		sendBusy(req.ID, req.Method)
		return
	}
	res, err := s.execManager().ReserveStart(p)
	if err != nil {
		<-dataPlaneSem
		sendResp(req.ID, nil, internalErr(err))
		return
	}
	var h *subHandle
	if p.PTY && subs != nil {
		h = subs.reserveExec(p.ID)
	}
	emitForHandle := func(ev hostexec.Event) {
		emitExec(ev)
		if ev.Kind == "exit" && ev.ID != "" && h != nil && subs != nil {
			subs.delExec(ev.ID, h)
		}
	}
	wg.Add(1)
	go func(id json.RawMessage, r *hostexec.StartReservation, execID string, handle *subHandle) {
		defer func() {
			<-dataPlaneSem
			wg.Done()
		}()
		defer recoverAsyncRPC(id, "exec.start", sendResp)
		pid, unsub, runErr := s.execManager().RunReservedContext(ctx, r, emitForHandle)
		if runErr != nil {
			if handle != nil && subs != nil {
				subs.delExec(execID, handle)
			}
			sendResp(id, nil, internalErr(runErr))
			return
		}
		if handle != nil && subs != nil {
			subs.bindExec(execID, handle, unsub)
		} else if unsub != nil {
			unsub()
		}
		sendResp(id, map[string]any{"pid": pid}, nil)
	}(req.ID, res, p.ID, h)
}

func (s *Server) dispatchExecPlane(ctx context.Context, req proto.Request, emitExec func(hostexec.Event), subs *connSubs) (bool, any, *proto.RPCError) {
	switch req.Method {
	case "exec.start":
		var p hostexec.StartParams
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var h *subHandle
		if p.PTY && subs != nil {
			h = subs.reserveExec(p.ID)
		}
		emitH := func(ev hostexec.Event) {
			emitExec(ev)
			if ev.Kind == "exit" && ev.ID != "" && h != nil && subs != nil {
				subs.delExec(ev.ID, h)
			}
		}
		pid, unsub, err := s.execManager().StartWithUnsubContext(ctx, p, emitH)
		if err != nil {
			if h != nil && subs != nil {
				subs.delExec(p.ID, h)
			}
			return true, nil, internalErr(err)
		}
		if h != nil && subs != nil {
			subs.bindExec(p.ID, h, unsub)
		} else if unsub != nil {
			unsub()
		}
		return true, map[string]any{"pid": pid}, nil

	case "exec.attach":
		var p struct {
			ID      string `json:"id"`
			LastSeq uint64 `json:"last_seq"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var h *subHandle
		if subs != nil {
			h = subs.reserveExec(p.ID)
		}
		emitH := func(ev hostexec.Event) {
			emitExec(ev)
			if ev.Kind == "exit" && ev.ID != "" && h != nil && subs != nil {
				subs.delExec(ev.ID, h)
			}
		}
		res, unsub, err := s.execManager().AttachPTY(p.ID, p.LastSeq, emitH)
		if err != nil {
			if h != nil && subs != nil {
				subs.delExec(p.ID, h)
			}
			return true, nil, internalErr(err)
		}
		if h != nil && subs != nil {
			subs.bindExec(p.ID, h, unsub)
		} else if unsub != nil {
			unsub()
		}
		return true, res, nil

	case "exec.list":
		return true, map[string]any{"sessions": s.execManager().ListPTY()}, nil

	case "exec.stdin":
		var p struct {
			ID      string `json:"id"`
			DataB64 string `json:"data_b64"`
			EOF     bool   `json:"eof"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if err := s.execManager().WriteStdin(p.ID, p.DataB64, p.EOF); err != nil {
			return true, nil, internalErr(err)
		}
		return true, map[string]any{"ok": true}, nil

	case "exec.kill":
		var p struct {
			ID      string `json:"id"`
			GraceMs int    `json:"grace_ms"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if err := s.execManager().Kill(p.ID, p.GraceMs); err != nil {
			return true, nil, internalErr(err)
		}
		return true, map[string]any{"ok": true}, nil

	case "exec.resize":
		var p struct {
			ID   string `json:"id"`
			Cols int    `json:"cols"`
			Rows int    `json:"rows"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if err := s.execManager().Resize(p.ID, p.Cols, p.Rows); err != nil {
			return true, nil, internalErr(err)
		}
		return true, map[string]any{"ok": true, "cols": p.Cols, "rows": p.Rows}, nil

	case "exec.signal":
		var p struct {
			ID     string `json:"id"`
			Signal string `json:"signal"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		pgid, sig, err := s.execManager().SignalForeground(p.ID, p.Signal)
		if err != nil {
			return true, nil, internalErr(err)
		}
		return true, map[string]any{"ok": true, "pid": pgid, "signal": sig}, nil

	case "exec.foreground":
		var p struct {
			ID string `json:"id"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		info, err := s.execManager().InspectForeground(p.ID)
		if err != nil {
			return true, nil, internalErr(err)
		}
		return true, info, nil

	case "exec.which":
		var p struct {
			Command string             `json:"command"`
			Env     map[string]*string `json:"env"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		found, err := hostexec.Which(p.Command, p.Env)
		if err != nil {
			return true, map[string]any{"path": nil}, nil
		}
		return true, map[string]any{"path": found}, nil

	default:
		return false, nil, nil
	}
}
