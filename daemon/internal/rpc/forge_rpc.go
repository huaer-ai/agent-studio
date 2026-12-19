package rpc

import (
	"context"
	"errors"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func forgeRPCError(err error) *proto.RPCError {
	code := ""
	switch {
	case errors.Is(err, egress.ErrForgeMethodForbidden):
		code = "forge-method-not-allowed"
	case errors.Is(err, egress.ErrForgeHostForbidden):
		code = "forge-host-not-allowed"
	case errors.Is(err, egress.ErrForgePathForbidden):
		code = "forge-path-not-allowed"
	case errors.Is(err, egress.ErrForgeCredentialMissing):
		code = "credential-missing"
	case errors.Is(err, egress.ErrForgeEgressDenied):
		code = "forge-egress-denied"
	case errors.Is(err, egress.ErrForgeRedirectBlocked):
		code = "forge-redirect-blocked"
	case errors.Is(err, egress.ErrForgeInvalidParam):
		code = "invalid-forge-param"
	}
	if code != "" {
		return &proto.RPCError{
			Code:    -32025,
			Message: err.Error(),
			Data:    map[string]any{"forge_code": code},
		}
	}
	return internalErr(err)
}

func (s *Server) dispatchForge(ctx context.Context, req proto.Request) (bool, any, *proto.RPCError) {
	if req.Method != "forge.request" {
		return false, nil, nil
	}
	if s.Gateway == nil {
		return true, nil, &proto.RPCError{Code: -32000, Message: "egress gateway unavailable"}
	}
	var p proto.ForgeRequestParams
	if err := decodeParams(req.Params, &p); err != nil {
		return true, nil, invalidParams(err)
	}
	res, err := s.Gateway.ForgeRequest(ctx, p)
	if err != nil {
		return true, nil, forgeRPCError(err)
	}
	return true, res, nil
}
