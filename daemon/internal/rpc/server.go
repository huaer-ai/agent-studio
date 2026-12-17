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
	"strings"
	"sync"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostfs"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/ringbuf"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
)

// Server wires daemon_rpc methods onto Egress Gateway, Profile Syncer, Docker Sandbox Manager, AgentRun Supervisor, and Zero-Node Data Plane.
type Server struct {
	Gateway    *egress.Gateway
	Syncer     *syncer.Syncer
	Sandbox    *sandbox.Manager
	Supervisor *runner.Supervisor
	Exec       *hostexec.Manager
	Uploads       *hostfs.UploadManager
	initMu        sync.Mutex
	profileSyncMu sync.Mutex
}

// ServeConn serves one NDJSON RPC stream; closing the stream cleans up event subscriptions & unfinished uploads without killing AgentRuns (I11).
func (s *Server) ServeConn(ctx context.Context, r io.Reader, w io.Writer) error {
	var idBytes [8]byte
	_, _ = rand.Read(idBytes[:])
	connID := hex.EncodeToString(idBytes[:])
	defer s.uploadManager().AbortOwner(connID)

	var writeMu sync.Mutex
	send := func(v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			return
		}
		writeMu.Lock()
		_, _ = w.Write(append(raw, '\n'))
		writeMu.Unlock()
	}

	var subMu sync.Mutex
	runUnsubs := make(map[string]func())
	execUnsubs := make(map[string]func())
	defer func() {
		subMu.Lock()
		for _, fn := range runUnsubs {
			fn()
		}
		for _, fn := range execUnsubs {
			fn()
		}
		runUnsubs = nil
		execUnsubs = nil
		subMu.Unlock()
	}()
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
		result, rpcErr := s.dispatch(ctx, connID, req, emitAgent, emitExec, hasRunSub, setRunSub, setExecSub)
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
			handleReq(r)
		}
	}()
	defer close(profileSyncCh)

	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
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
	return sc.Err()
}

// isAsyncRPCMethod identifies slow/external-I/O control RPCs (excluding agent.start and profile.sync,
// which have dedicated non-blocking reservation/FIFO paths above) that must not block fast queries/cancels.
func isAsyncRPCMethod(method string) bool {
	switch method {
	case "agent.switch_model", "agent.approve",
		"sandbox.create", "sandbox.inspect", "sandbox.start", "sandbox.list", "sandbox.remove",
		"daemon.info":
		return true
	default:
		return false
	}
}

// isDataPlaneAsyncMethod isolates blocking fs.*/host.*/exec.* RPCs into a bounded worker pool so blocking
// syscalls never freeze the host connection (#65), while preserving strict wire order for non-blocking
// FIFO-queued exec.stdin and agent.input as well as fast-lane exec.kill/exec.signal (B1, B2).
func isDataPlaneAsyncMethod(method string) bool {
	if method == "exec.kill" || method == "exec.signal" || method == "exec.stdin" || method == "exec.start" {
		return false
	}
	return strings.HasPrefix(method, "fs.") ||
		strings.HasPrefix(method, "host.") ||
		strings.HasPrefix(method, "exec.")
}

func (s *Server) dispatch(ctx context.Context, connID string, req proto.Request, emit func(proto.AgentEvent), emitExec func(hostexec.Event), hasRunSub func(string) bool, setRunSub func(string, func()), setExecSub func(string, func())) (any, *proto.RPCError) {
	if handled, res, rpcErr := s.dispatchDataPlane(connID, req, emitExec, setExecSub); handled {
		return res, rpcErr
	}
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
			ManagedConfigDir: s.Syncer.ManagedDir(),
			SandboxRootGuard: true,
			EgressSocket:     s.Gateway.Status().SocketPath,
		}, nil

	case "profile.sync":
		var p proto.ProfileSyncParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		// Serialize disk commit and Gateway policy installation across all concurrent connections
		// so an older profile.sync can never overwrite a newer Gateway policy after releasing syncer lock.
		s.profileSyncMu.Lock()
		defer s.profileSyncMu.Unlock()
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
		res, err := s.Sandbox.InspectWithGuard(ctx, p)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

	case "sandbox.start":
		var p proto.SandboxInspectParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		res, err := s.Sandbox.StartWithGuard(ctx, p)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

	case "sandbox.list":
		res, err := s.Sandbox.List(ctx)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

	case "sandbox.remove":
		var p proto.SandboxRemoveParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		res, err := s.Sandbox.Remove(ctx, p.ContainerID, p.Force)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

	case "agent.start":
		var p proto.AgentStartParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		res, err := s.Supervisor.Start(p)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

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
		res, err := s.Supervisor.SendInput(p)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

	case "agent.approve":
		var p proto.AgentApproveParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		res, err := s.Supervisor.Approve(p)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

	case "agent.switch_model":
		var p proto.AgentSwitchModelParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		res, err := s.Supervisor.SwitchModel(p)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

	case "agent.cancel":
		var p proto.AgentCancelParams
		if err := decodeParams(req.Params, &p); err != nil {
			return nil, invalidParams(err)
		}
		res, err := s.Supervisor.Cancel(p)
		if err != nil {
			return nil, internalErr(err)
		}
		return res, nil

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

func decodeParams(raw json.RawMessage, dst any) error {
	if len(raw) == 0 {
		return errors.New("missing params")
	}
	return json.Unmarshal(raw, dst)
}

func invalidParams(err error) *proto.RPCError {
	return &proto.RPCError{Code: -32602, Message: err.Error()}
}

func internalErr(err error) *proto.RPCError {
	return &proto.RPCError{Code: -32000, Message: err.Error()}
}
