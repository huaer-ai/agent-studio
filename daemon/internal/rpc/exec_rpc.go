package rpc

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type connSubs struct {
	mu    sync.Mutex
	runs  map[string]func()
	execs map[string]func()
}

func newConnSubs() *connSubs {
	return &connSubs{runs: make(map[string]func()), execs: make(map[string]func())}
}

func (c *connSubs) hasRun(id string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.runs[id]
	return ok
}

func (c *connSubs) set(m *map[string]func(), id string, fn func()) {
	if fn == nil {
		return
	}
	c.mu.Lock()
	if *m == nil {
		c.mu.Unlock()
		fn()
		return
	}
	prev := (*m)[id]
	(*m)[id] = fn
	c.mu.Unlock()
	if prev != nil {
		prev()
	}
}

func (c *connSubs) del(m *map[string]func(), id string) {
	c.mu.Lock()
	var fn func()
	if *m != nil {
		fn = (*m)[id]
		delete(*m, id)
	}
	c.mu.Unlock()
	if fn != nil {
		fn()
	}
}

func (c *connSubs) setRun(id string, fn func())  { c.set(&c.runs, id, fn) }
func (c *connSubs) setExec(id string, fn func()) { c.set(&c.execs, id, fn) }
func (c *connSubs) delRun(id string)             { c.del(&c.runs, id) }
func (c *connSubs) delExec(id string)            { c.del(&c.execs, id) }

func (c *connSubs) cleanup() {
	c.mu.Lock()
	runs, execs := c.runs, c.execs
	c.runs, c.execs = nil, nil
	c.mu.Unlock()
	for _, fn := range runs {
		fn()
	}
	for _, fn := range execs {
		fn()
	}
}

func waitGroupBounded(wg *sync.WaitGroup, timeout time.Duration) {
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(timeout):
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
	setExecSub func(string, func()),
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
	wg.Add(1)
	go func(id json.RawMessage, r *hostexec.StartReservation, execID string) {
		defer func() {
			<-dataPlaneSem
			wg.Done()
		}()
		pid, unsub, runErr := s.execManager().RunReservedContext(ctx, r, emitExec)
		if runErr != nil {
			sendResp(id, nil, internalErr(runErr))
			return
		}
		if unsub != nil && setExecSub != nil {
			setExecSub(execID, unsub)
		}
		sendResp(id, map[string]any{"pid": pid}, nil)
	}(req.ID, res, p.ID)
}

func (s *Server) dispatchExecPlane(ctx context.Context, req proto.Request, emitExec func(hostexec.Event), setExecSub func(string, func())) (bool, any, *proto.RPCError) {
	switch req.Method {
	case "exec.start":
		var p hostexec.StartParams
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		pid, unsub, err := s.execManager().StartWithUnsubContext(ctx, p, emitExec)
		if err != nil {
			return true, nil, internalErr(err)
		}
		if unsub != nil && setExecSub != nil {
			setExecSub(p.ID, unsub)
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
		res, unsub, err := s.execManager().AttachPTY(p.ID, p.LastSeq, emitExec)
		if err != nil {
			return true, nil, internalErr(err)
		}
		if unsub != nil && setExecSub != nil {
			setExecSub(p.ID, unsub)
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
