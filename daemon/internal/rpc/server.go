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
	BinarySHA256  string
	WriteTimeout  time.Duration
	initMu          sync.Mutex
	profileSyncOnce sync.Once
	profileSyncSem  chan struct{}
}

// ServeConn serves one NDJSON RPC stream; closing the stream cleans up event subscriptions & unfinished uploads without killing AgentRuns (I11).
func (s *Server) ServeConn(ctx context.Context, r io.Reader, w io.Writer) error {
	var idBytes [8]byte
	_, _ = rand.Read(idBytes[:])
	connID := hex.EncodeToString(idBytes[:])

	// #196: per-connection ctx cancels immediately on reader/writer I/O error (or parent ctx cancel)
	// while still letting clean EOF batch/stdio callers drain queued requests before returning.
	connCtx, connCancel := context.WithCancel(ctx)
	defer connCancel()

	var writeMu sync.Mutex
	var connClosed bool
	send := func(v any) {
		raw, err := marshalRPCEnvelope(v)
		if err != nil {
			return
		}
		writeMu.Lock()
		if connClosed {
			writeMu.Unlock()
			return
		}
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

	subs := newConnSubs()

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
		defer recoverAsyncRPC(req.ID, req.Method, sendResp)
		result, rpcErr := s.dispatch(connCtx, connID, req, emitAgent, emitExec, subs)
		sendResp(req.ID, result, rpcErr)
	}

	var wg sync.WaitGroup
	defer func() {
		subs.cleanup()
		if !waitGroupBounded(&wg, 2*time.Second) {
			connCancel()
			waitGroupBounded(&wg, 3*time.Second)
		}
		connCancel()
		subs.cleanup()
		writeMu.Lock()
		connClosed = true
		writeMu.Unlock()
		s.uploadManager().AbortOwner(connID)
	}()
	agentSem := make(chan struct{}, 128)
	heavySem := make(chan struct{}, 32)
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
			case agentSem <- struct{}{}:
			default:
				sendBusy(req.ID, req.Method)
				continue
			}
			// Claim run_id synchronously BEFORE reading the next frame so a back-to-back
			// agent.cancel / agent.list / agent.attach NEVER races ahead of startup registration!
			res, err := s.Supervisor.ReserveStart(p)
			if err != nil {
				<-agentSem
				sendResp(req.ID, nil, internalErr(err))
				continue
			}
			wg.Add(1)
			go func(id json.RawMessage, r *runner.StartReservation) {
				defer func() {
					<-agentSem
					wg.Done()
				}()
				defer recoverAsyncRPC(id, "agent.start", sendResp)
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
			s.startExecAsync(connCtx, req, dataPlaneSem, &wg, emitExec, subs, sendResp, sendBusy)
			continue
		}
		if isAsyncRPCMethod(req.Method) {
			sem := heavySem
			if req.Method == "agent.switch_model" || req.Method == "agent.approve" {
				sem = agentSem
			}
			select {
			case sem <- struct{}{}:
			default:
				sendBusy(req.ID, req.Method)
				continue
			}
			wg.Add(1)
			go func(r proto.Request, sCh chan struct{}) {
				defer func() {
					<-sCh
					wg.Done()
				}()
				handleReq(r)
			}(req, sem)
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
	syncCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	// Serialize profile commits + Gateway policy installation with a context-cancelable semaphore
	// (while Syncer.SyncDetailed runs remote plugin git fetches outside Syncer.mu so auth.sync is never blocked, DistSys-P1-8).
	release, lockErr := s.acquireProfileSync(syncCtx)
	if lockErr != nil {
		return nil, internalErr(lockErr)
	}
	defer release()
	syncOut, err := s.Syncer.SyncDetailed(syncCtx, p.ProfileID, p.Digest, p.Content, func(ref string) string {
		return p.ResolvedSecrets[ref]
	})
	if err != nil {
		// If the new Profile already committed to disk and only post-commit plugin revocation cleanup
		// failed, immediately tighten the Egress Gateway policy so disk and gateway never drift on v1/v2.
		if errors.Is(err, syncer.ErrRevocationIncomplete) {
			_, _ = s.installSyncedPolicy(p)
		}
		return nil, internalErr(err)
	}
	pol, subErr := s.installSyncedPolicy(p)
	if subErr != nil {
		return nil, internalErr(subErr)
	}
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

func (s *Server) dispatch(ctx context.Context, connID string, req proto.Request, emit func(proto.AgentEvent), emitExec func(hostexec.Event), subs *connSubs) (any, *proto.RPCError) {
	if handled, res, rpcErr := s.dispatchDataPlane(ctx, connID, req, emitExec, subs); handled {
		return res, rpcErr
	}
	if handled, res, rpcErr := s.dispatchWorktree(ctx, req); handled {
		return res, rpcErr
	}
	if handled, res, rpcErr := s.dispatchForge(ctx, req); handled {
		return res, rpcErr
	}
	if handled, res, rpcErr := s.dispatchPreview(ctx, req); handled {
		return res, rpcErr
	}
	switch req.Method {
	case "daemon.info":
		arch := runtime.GOOS + "/" + runtime.GOARCH
		identity, shortHost := hostfs.MachineIdentity()
		dk := s.Sandbox.Probe(ctx)
		return proto.DaemonInfoResult{
			Version:          proto.DaemonVersion,
			ProtocolVersion:  proto.ProtocolVersion,
			SHA256:           s.BinarySHA256,
			OS:               runtime.GOOS,
			Arch:             arch,
			PID:              os.Getpid(),
			Identity:         identity,
			Hostname:         shortHost,
			Tools:            hostfs.ProbeTools(),
			Docker:           dk,
			DockerReady:      dk.Available,
			DockerRootless:   dk.Rootless,
			ManagedConfigDir: s.Syncer.ManagedDir(),
			SandboxRootGuard: true, SandboxReadOnlySupport: true, HarnessSupport: true, SubscriptionProxySupport: true, AgySandboxTokenSupport: true, PermissionModeSupport: true,
			EgressSocket: s.Gateway.Status().SocketPath,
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
		return wrapRPC(s.Sandbox.RemoveEnv(ctx, p.ContainerID, p.EnvID, p.Force))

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
		var h *subHandle
		var subFn func(proto.AgentEvent)
		// Always atomically replace any existing subscription for this run on the connection:
		// 1) keeps at most one live subscriber per (conn, run) (no duplicate wire frames);
		// 2) clears any permanently overflowed subscriber during resync_required gap recovery (R1).
		if subs != nil {
			h = subs.reserveRun(p.RunID)
			subFn = func(ev proto.AgentEvent) {
				emit(ev)
				if ev.Kind == "exited" && ev.RunID != "" {
					subs.delRun(ev.RunID, h)
				}
			}
		}
		maxBytes := p.MaxBytes
		if maxBytes <= 0 {
			maxBytes = ringbuf.DefaultAttachMaxBytes
		}
		res, unsub, err := s.Supervisor.AttachPaged(p.RunID, p.LastSeq, maxBytes, subFn)
		if err != nil {
			if h != nil && subs != nil {
				subs.delRun(p.RunID, h)
			}
			return nil, internalErr(err)
		}
		if h != nil && subs != nil {
			subs.bindRun(p.RunID, h, unsub)
		} else if unsub != nil {
			unsub()
		}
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
