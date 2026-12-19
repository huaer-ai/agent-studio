package rpc

import (
	"context"
	"errors"

	"github.com/deepseek-ai/agent-studio-daemon/internal/gitguard"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/worktree"
)

func worktreeRPCError(err error) *proto.RPCError {
	code := ""
	switch {
	case errors.Is(err, worktree.ErrSandboxStillRunning):
		code = "sandbox-still-running"
	case errors.Is(err, worktree.ErrWorktreeDirtyOrUnpushed):
		code = "worktree-dirty-or-unpushed"
	case errors.Is(err, gitguard.ErrUpstreamHostForbidden):
		code = "worktree-upstream-host-not-allowed"
	case errors.Is(err, gitguard.ErrUnsafeGitConfig):
		code = "unsafe-git-config"
	case errors.Is(err, sandbox.ErrUnsafeSandboxRoot):
		code = "unsafe-sandbox-root"
	case errors.Is(err, worktree.ErrWorktreeNotFound):
		code = "worktree-not-found"
	case errors.Is(err, worktree.ErrWorktreeExists):
		code = "worktree-already-exists"
	case errors.Is(err, worktree.ErrUnsafeSourceRepo):
		code = "unsafe-source-repo"
	case errors.Is(err, worktree.ErrInvalidWorktreeParam), errors.Is(err, gitguard.ErrInvalidGitRef), errors.Is(err, gitguard.ErrInvalidUpstreamURL):
		code = "invalid-worktree-param"
	}
	if code != "" {
		return &proto.RPCError{
			Code:    -32020,
			Message: err.Error(),
			Data:    map[string]any{"worktree_code": code},
		}
	}
	return internalErr(err)
}

func (s *Server) dispatchWorktree(ctx context.Context, req proto.Request) (bool, any, *proto.RPCError) {
	switch req.Method {
	case "worktree.create":
		if s.Worktree == nil {
			return true, nil, &proto.RPCError{Code: -32000, Message: "worktree manager unavailable"}
		}
		var p proto.WorktreeCreateParams
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		res, err := s.Worktree.Create(ctx, p)
		if err != nil {
			return true, nil, worktreeRPCError(err)
		}
		return true, res, nil

	case "worktree.status":
		if s.Worktree == nil {
			return true, nil, &proto.RPCError{Code: -32000, Message: "worktree manager unavailable"}
		}
		var p proto.WorktreeStatusParams
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		res, err := s.Worktree.Status(ctx, p)
		if err != nil {
			return true, nil, worktreeRPCError(err)
		}
		return true, res, nil

	case "worktree.remove":
		if s.Worktree == nil {
			return true, nil, &proto.RPCError{Code: -32000, Message: "worktree manager unavailable"}
		}
		var p proto.WorktreeRemoveParams
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		res, err := s.Worktree.Remove(ctx, p)
		if err != nil {
			return true, nil, worktreeRPCError(err)
		}
		return true, res, nil

	case "worktree.list":
		if s.Worktree == nil {
			return true, nil, &proto.RPCError{Code: -32000, Message: "worktree manager unavailable"}
		}
		res, err := s.Worktree.List(ctx)
		if err != nil {
			return true, nil, worktreeRPCError(err)
		}
		return true, res, nil
	default:
		return false, nil, nil
	}
}
