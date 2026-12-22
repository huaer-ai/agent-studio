// Package rpc implements the JSON-RPC 2.0 over NDJSON server for contract.daemon_rpc.
package rpc

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"runtime"
	"sync"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostfs"
	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
	"github.com/deepseek-ai/agent-studio-daemon/internal/worktree"
)

const defaultConnWriteTimeout = 15 * time.Second

// Server wires daemon_rpc methods onto Egress Gateway, Profile Syncer, Docker Sandbox Manager, Worktree Engine, AgentRun Supervisor, and Zero-Node Data Plane.
type Server struct {
	Gateway       *egress.Gateway
	Syncer        *syncer.Syncer
	Sandbox       *sandbox.Manager
	Worktree      *worktree.Manager
	Preview       *preview.Manager
	Supervisor    *runner.Supervisor
	Exec          *hostexec.Manager
	Uploads       *hostfs.UploadManager
	WriteTimeout  time.Duration
	initMu        sync.Mutex
	profileSyncMu sync.Mutex
}

// ServeConn serves one NDJSON RPC stream; closing the stream cleans up event subscriptions & unfinished uploads without killing AgentRuns (I11).
func (s *Server) ServeConn(ctx context.Context, r io.Reader, w io.Writer) error {
	var idBytes [8]byte
	_, _ = rand.Read(idBytes[:])
	connID := hex.EncodeToString(idBytes[:])
	defer s.uploadManager().AbortOwner(connID)

	// #196: per-connection ctx cancels immediately on reader/writer I/O error (or parent ctx cancel)
	// while still letting clean EOF batch/stdio callers drain queued requests before returning.
	connCtx, connCancel := context.WithCancel(ctx)
	defer connCancel()

	var writeMu sync.Mutex
	send := func(v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			return
		}
		writeMu.Lock()
		if dw, ok := w.(interface{ SetWriteDeadline(time.Time) error }); ok {
			wt := s.WriteTimeout
			if wt <= 0 {
				wt = defaultConnWriteTimeout
			}
			_ = dw.SetWriteDeadline(time.Now().Add(wt))
		}
		_, werr := w.Write(append(raw, '\n'))
		writeMu.Unlock()
		if werr != nil {
			if wc, ok := w.(io.Closer); ok {
				_ = wc.Close()
			}
			connCancel()
		}
	}

	var subMu sync.Mutex
	runUnsubs := make(map[string]func())
	execUnsubs := make(map[string]func())
	cleanupSubs := func() {
		subMu.Lock()
		for _, fn := range runUnsubs {
			fn()
		}
		for _, fn := range execUnsubs {
			fn()
		}
		runUnsubs, execUnsubs = nil, nil
		subMu.Unlock()
	}
	hasRunSub := func(runID string) bool {
		subMu.Lock()
		defer subMu.Unlock()
		_, ok := runUnsubs[runID]
		return ok
	}
	setSub := func(m *map[string]func(), id string, fn func()) {
		if fn == nil {
			return
		}
		subMu.Lock()
		if *m == nil {
			subMu.Unlock()
			fn()
			return
		}
		prev := (*m)[id]
		(*m)[id] = fn
		subMu.Unlock()
		if prev != nil {
			prev()
		}
	}
	setRunSub := func(runID string, fn func()) { setSub(&runUnsubs, runID, fn) }
	setExecSub := func(execID string, fn func()) { setSub(&execUnsubs, execID, fn) }

	sendResp := func(id json.RawMessage, result any, rpcErr *proto.RPCError) {
		if len(id) == 0 {
			return
		}
		resp := proto.Response{JSONRPC: "2.0", ID: id}
		if rpcErr != nil {
			resp.Error = rpcErr
		} else {
			resp.Result = result
		}
		send(resp)
	}
	sendBusy := func(id json.RawMessage, method string) {
		sendResp(id, nil, &proto.RPCError{Code: -32001, Message: "daemon-busy: too many concurrent " + method + " requests"})
	}
	emitAgent := func(ev proto.AgentEvent) {
		send(proto.Notification{JSONRPC: "2.0", Method: "agent.event", Params: ev})
	}
	emitExec := func(ev hostexec.Event) {
		send(proto.Notification{JSONRPC: "2.0", Method: "exec.event", Params: ev})
	}
	handleReq := func(req proto.Request) {
		result, rpcErr := s.dispatch(connCtx, connID, req, emitAgent, emitExec, hasRunSub, setRunSub, setExecSub)
		sendResp(req.ID, result, rpcErr)
	}

	var wg sync.WaitGroup
	defer wg.Wait()
	asyncSem := make(chan struct{}, 32)
	dataPlaneSem := make(chan struct{}, 64)
	profileSyncCh := make(chan proto.Request, 16)
	wg.Add(1)
	go func() {
		defer wg.Done()
		for r := range profileSyncCh {
			if connCtx.Err() != nil {
				break
			}
			handleReq(r)
		}
	}()
	defer close(profileSyncCh)
	defer cleanupSubs()

	stopClose := context.AfterFunc(connCtx, func() {
		if rc, ok := r.(io.Closer); ok {
			_ = rc.Close()
		}
	})
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 16*1024*1024+64)
	for sc.Scan() {
		line := bytes.Clone(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		var req proto.Request
		if err := json.Unmarshal(line, &req); err != nil {
			send(proto.Response{JSONRPC: "2.0", ID: json.RawMessage("null"), Error: &proto.RPCError{Code: -32700, Message: "parse error"}})
			continue
		}
		if req.Method == "profile.sync" {
			select {
			case profileSyncCh <- req:
			default:
				sendBusy(req.ID, req.Method)
			}
			continue
		}
		if req.Method == "agent.start" {
			var p proto.AgentStartParams
			if err := decodeParams(req.Params, &p); err != nil {
				sendResp(req.ID, nil, invalidParams(err))
				continue
			}
			select {
			case asyncSem <- struct{}{}:
			default:
				sendBusy(req.ID, req.Method)
				continue
			}
			// Claim run_id synchronously BEFORE reading the next frame so a back-to-back
			// agent.cancel / agent.list / agent.attach NEVER races ahead of startup registration!
			res, err := s.Supervisor.ReserveStart(p)
			if err != nil {
				<-asyncSem
				sendResp(req.ID, nil, internalErr(err))
				continue
			}
			wg.Add(1)
			go func(id json.RawMessage, r *runner.StartReservation) {
				defer func() {
					<-asyncSem
					wg.Done()
				}()
				out, runErr := s.Supervisor.RunReserved(r)
				if runErr != nil {
					sendResp(id, nil, internalErr(runErr))
					return
				}
				sendResp(id, out, nil)
			}(req.ID, res)
			continue
		}
		if req.Method == "exec.start" {
			s.startExecAsync(req, dataPlaneSem, &wg, emitExec, setExecSub, sendResp, sendBusy)
			continue
		}
		if isAsyncRPCMethod(req.Method) {
			select {
			case asyncSem <- struct{}{}:
			default:
				sendBusy(req.ID, req.Method)
				continue
			}
			wg.Add(1)
			go func(r proto.Request) {
				defer func() {
					<-asyncSem
					wg.Done()
				}()
				handleReq(r)
			}(req)
			continue
		}
		if isDataPlaneAsyncMethod(req.Method) {
			select {
			case dataPlaneSem <- struct{}{}:
			default:
				sendBusy(req.ID, req.Method)
				continue
			}
			wg.Add(1)
			go func(r proto.Request) {
				defer func() {
					<-dataPlaneSem
					wg.Done()
				}()
				handleReq(r)
			}(req)
			continue
		}
		handleReq(req)
	}
	stopClose()
	if err := sc.Err(); err != nil {
		connCancel()
		return err
	}
	return nil
}

func (s *Server) handleProfileSync(ctx context.Context, rawParams json.RawMessage) (any, *proto.RPCError) {
	var p proto.ProfileSyncParams
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, invalidParams(err)
	}
	// Serialize disk commit and Gateway policy installation across all concurrent connections
	// so an older profile.sync can never overwrite a newer Gateway policy after releasing syncer lock.
	s.profileSyncMu.Lock()
	defer s.profileSyncMu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, internalErr(err)
	}
	syncOut, err := s.Syncer.SyncDetailed(ctx, p.ProfileID, p.Digest, p.Content, func(ref string) string {
		return p.ResolvedSecrets[ref]
	})
	if err != nil {
		// If the new Profile already committed to disk and only post-commit plugin revocation cleanup
		// failed, immediately tighten the Egress Gateway policy so disk and gateway never drift on v1/v2.
		if errors.Is(err, syncer.ErrRevocationIncomplete) {
			pol := egress.BuildPolicy(p.Content, p.ResolvedSecrets)
			s.Gateway.UpdatePolicy(pol)
			s.Supervisor.SetWhitelistedSecrets(extractWhitelistedBusinessSecrets(p.Content, p.ResolvedSecrets))
		}
		return nil, internalErr(err)
	}
	pol := egress.BuildPolicy(p.Content, p.ResolvedSecrets)
	s.Gateway.UpdatePolicy(pol)
	s.Supervisor.SetWhitelistedSecrets(extractWhitelistedBusinessSecrets(p.Content, p.ResolvedSecrets))
	return proto.ProfileSyncResult{
		Digest:           p.Digest,
		ManagedDir:       s.Syncer.ManagedDir(),
		EgressRulesCount: len(pol.Rules),
		PluginsSynced:    syncOut.PluginsSynced,
		PluginsProjected: syncOut.PluginsProjected,
		Warnings:         syncOut.Warnings,
		PluginFailures:   syncOut.PluginFailures,
	}, nil
}

func (s *Server) dispatch(ctx context.Context, connID string, req proto.Request, emit func(proto.AgentEvent), emitExec func(hostexec.Event), hasRunSub func(string) bool, setRunSub func(string, func()), setExecSub func(string, func())) (any, *proto.RPCError) {
	if handled, res, rpcErr := s.dispatchDataPlane(connID, req, emitExec, setExecSub); handled {
		return res, rpcErr
	}
	if handled, res, rpcErr := s.dispatchWorktree(ctx, req); handled {
		return res, rpcErr
	}
	if handled, res, rpcErr := s.dispatchForge(ctx, req); handled { return res, rpcErr }
	if handled, res, rpcErr := s.dispatchPreview(ctx, req); handled { return res, rpcErr }
	switch req.Method {
	case "daemon.info":
		arch := runtime.GOOS + "/" + runtime.GOARCH
		identity, shortHost := hostfs.MachineIdentity()
		return proto.DaemonInfoResult{
			Version:          proto.DaemonVersion,
			ProtocolVersion:  proto.ProtocolVersion,
			OS:               runtime.GOOS,
			Arch:             arch,
			PID:              os.Getpid(),
			Identity:         identity,
			Hostname:         shortHost,
			Tools:            hostfs.ProbeTools(),
			Docker:           s.Sandbox.Probe(ctx),
			ManagedConfigDir:       s.Syncer.ManagedDir(),
			SandboxRootGuard:       true, SandboxReadOnlySupport: true, HarnessSupport: true, SubscriptionProxySupport: true, PermissionModeSupport: true,
			EgressSocket:           s.Gateway.Status().SocketPath,
		}, nil

	case "profile.sync":
		return s.handleProfileSync(ctx, req.Params)

	case "egress.status":
		return s.Gateway.Status(), nil

	case "sandbox.create":
		var p proto.SandboxCreateParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		res, err := s.Sandbox.Create(ctx, p)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

	case "sandbox.inspect":
		var p proto.SandboxInspectParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		return wrapRPC(s.Sandbox.InspectWithGuard(ctx, p))

	case "sandbox.start":
		var p proto.SandboxInspectParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		return wrapRPC(s.Sandbox.StartWithGuard(ctx, p))

	case "sandbox.list":
		return wrapRPC(s.Sandbox.List(ctx))

	case "sandbox.remove":
		var p proto.SandboxRemoveParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		return wrapRPC(s.Sandbox.Remove(ctx, p.ContainerID, p.Force))

	case "agent.start":
		var p proto.AgentStartParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		return wrapRPC(s.Supervisor.Start(p))

	case "agent.attach":
		var p proto.AgentAttachParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		subFn := emit
		if hasRunSub(p.RunID) {
			subFn = nil
		}
		maxBytes := p.MaxBytes
		if maxBytes <= 0 {
			maxBytes = ringbuf.DefaultAttachMaxBytes
		}
		res, unsub, err := s.Supervisor.AttachPaged(p.RunID, p.LastSeq, maxBytes, subFn)
		if err != nil {
			return nil, internalErr(err)
		}
		setRunSub(p.RunID, unsub)
		return res, nil

	case "agent.input":
		var p proto.AgentInputParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		return wrapRPC(s.Supervisor.SendInput(p))

	case "agent.approve":
		var p proto.AgentApproveParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		return wrapRPC(s.Supervisor.Approve(p))

	case "agent.switch_model":
		var p proto.AgentSwitchModelParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		return wrapRPC(s.Supervisor.SwitchModel(p))

	case "agent.cancel":
		var p proto.AgentCancelParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		return wrapRPC(s.Supervisor.Cancel(p))

	case "agent.list":
		var p proto.AgentListParams
		if len(req.Params) > 0 {
			if err := decodeParams(req.Params, &p); err != nil {
				return nil, invalidParams(err)
			}
		}
		return s.Supervisor.List(p.EnvID), nil

	default:
		return nil, &proto.RPCError{Code: -32601, Message: "method not found: " + req.Method}
	}
}
