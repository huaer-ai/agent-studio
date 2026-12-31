package rpc

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostfs"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

// isAsyncRPCMethod identifies slow/external-I/O control RPCs (excluding agent.start and profile.sync,
// which have dedicated non-blocking reservation/FIFO paths) that must not block fast queries/cancels.
func isAsyncRPCMethod(method string) bool {
	switch method {
	case "agent.switch_model", "agent.approve",
		"sandbox.create", "sandbox.inspect", "sandbox.start", "sandbox.list", "sandbox.remove",
		"worktree.create", "worktree.status", "worktree.remove", "worktree.list",
		"forge.request",
		"preview.channel_open", "preview.close_env",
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

func fsRPCError(err error) *proto.RPCError {
	var fe *hostfs.FSError
	if errors.As(err, &fe) {
		return &proto.RPCError{
			Code:    -32010,
			Message: fe.Message,
			Data:    map[string]any{"fs_code": fe.Code},
		}
	}
	return internalErr(err)
}

func (s *Server) execManager() *hostexec.Manager {
	s.initMu.Lock()
	defer s.initMu.Unlock()
	if s.Exec == nil {
		mgr := hostexec.NewManager()
		if s.Sandbox != nil {
			sb := s.Sandbox
			mgr.WithDockerHost(sb.DockerHost).WithContainerGuard(func(gCtx context.Context, containerID string) error {
				_, gErr := sb.VerifyContainerForExec(gCtx, containerID, "")
				return gErr
			})
		}
		s.Exec = mgr
	}
	return s.Exec
}

func (s *Server) uploadManager() *hostfs.UploadManager {
	s.initMu.Lock()
	defer s.initMu.Unlock()
	if s.Uploads == nil {
		s.Uploads = hostfs.NewUploadManager()
	}
	return s.Uploads
}

// dispatchDataPlane handles zero-SSH/zero-Node fs.*, host.*, and exec.* RPC methods.
// Returns (handled, result, rpcErr).
func (s *Server) dispatchDataPlane(ctx context.Context, connID string, req proto.Request, emitExec func(hostexec.Event), subs *connSubs) (bool, any, *proto.RPCError) {
	switch req.Method {
	case "fs.workspaceRead":
		var p struct {
			Root, Path        string
			MaxEditable, Head int64
			StrictRoot        bool
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		result, err := hostfs.WorkspaceRead(p.Root, p.Path, p.MaxEditable, p.Head, p.StrictRoot)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, result, nil

	case "fs.workspaceList":
		var p struct {
			Root, Path string
			Limit      int
			StrictRoot bool
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		result, err := hostfs.WorkspaceList(p.Root, p.Path, p.Limit, p.StrictRoot)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, result, nil

	case "fs.workspaceWrite":
		var p struct {
			Root            string   `json:"root"`
			Path            string   `json:"path"`
			DataB64         string   `json:"data_b64"`
			MaxBytes        int64    `json:"maxBytes"`
			ExpectedMtimeMs *float64 `json:"expectedMtimeMs"`
			ExpectedVersion string   `json:"expectedVersion"`
			StrictRoot      bool     `json:"strictRoot"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		info, err := hostfs.WorkspaceWrite(p.Root, p.Path, p.DataB64, p.MaxBytes, p.ExpectedMtimeMs, p.ExpectedVersion, p.StrictRoot)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, info, nil

	case "fs.resolve":
		var p struct {
			Path string `json:"path"`
			Cwd  string `json:"cwd"`
			Root string `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		effectiveRoot := p.Root
		if effectiveRoot == "" {
			effectiveRoot = p.Cwd
		}
		if effectiveRoot == "" {
			return true, nil, invalidParams(errors.New("root is required"))
		}
		t, err := hostfs.ResolveConfined(effectiveRoot, p.Path, p.Cwd)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, t, nil

	case "fs.stat":
		var p struct {
			Target hostfs.Target `json:"target"`
			Root   string        `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if p.Root == "" {
			return true, nil, invalidParams(errors.New("root is required"))
		}
		info, err := hostfs.StatConfined(p.Root, p.Target)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"info": info}, nil

	case "fs.lstat":
		var p struct {
			Path string `json:"path"`
			Cwd  string `json:"cwd"`
			Root string `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if p.Root == "" {
			return true, nil, invalidParams(errors.New("root is required"))
		}
		info, err := hostfs.LstatConfined(p.Root, p.Path, p.Cwd)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"info": info}, nil

	case "fs.readText":
		var p struct {
			Target hostfs.Target `json:"target"`
			Root   string        `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if p.Root == "" {
			return true, nil, invalidParams(errors.New("root is required"))
		}
		text, err := hostfs.ReadTextConfined(p.Root, p.Target)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"text": text}, nil

	case "fs.readBytes":
		var p struct {
			Target   hostfs.Target `json:"target"`
			MaxBytes int64         `json:"maxBytes"`
			Root     string        `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if p.Root == "" {
			return true, nil, invalidParams(errors.New("root is required"))
		}
		b64, err := hostfs.ReadBytesConfined(p.Root, p.Target, p.MaxBytes)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"data_b64": b64}, nil

	case "fs.readRange":
		var p struct {
			Target hostfs.Target `json:"target"`
			Offset int64         `json:"offset"`
			Length int64         `json:"length"`
			Root   string        `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if p.Root == "" {
			return true, nil, invalidParams(errors.New("root is required"))
		}
		b64, err := hostfs.ReadRangeConfined(p.Root, p.Target, p.Offset, p.Length)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"data_b64": b64}, nil

	case "fs.list":
		var p struct {
			Target hostfs.Target `json:"target"`
			Root   string        `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if p.Root == "" {
			return true, nil, invalidParams(errors.New("root is required"))
		}
		entries, err := hostfs.ListDirConfined(p.Root, p.Target)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"entries": entries}, nil

	case "host.browse":
		var p struct {
			Path   string `json:"path"`
			Hidden bool   `json:"hidden"`
		}
		if len(req.Params) > 0 {
			if err := json.Unmarshal(req.Params, &p); err != nil {
				return true, nil, invalidParams(err)
			}
		}
		res, err := hostfs.Browse(p.Path, p.Hidden)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "host.resources":
		return true, hostfs.Resources(), nil

	default:
		if handled, res, rpcErr := s.dispatchFSWritePlane(ctx, connID, req); handled {
			return true, res, rpcErr
		}
		return s.dispatchExecPlane(ctx, req, emitExec, subs)
	}
}

func wrapRPC(res any, err error) (any, *proto.RPCError) {
	if err != nil {
		return nil, internalErr(err)
	}
	return res, nil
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
