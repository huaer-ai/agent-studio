package rpc

import (
	"encoding/json"
	"sync"

	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// startExecAsync synchronously reserves p.ID on the RPC read loop before spawning in dataPlaneSem
// so a back-to-back exec.stdin or exec.kill NEVER races ahead of process registration (B1, B2).
func (s *Server) startExecAsync(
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
		pid, unsub, runErr := s.execManager().RunReserved(r, emitExec)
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

func (s *Server) dispatchExecPlane(req proto.Request, emitExec func(hostexec.Event), setExecSub func(string, func())) (bool, any, *proto.RPCError) {
	switch req.Method {
	case "exec.start":
		var p hostexec.StartParams
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		pid, unsub, err := s.execManager().StartWithUnsub(p, emitExec)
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
