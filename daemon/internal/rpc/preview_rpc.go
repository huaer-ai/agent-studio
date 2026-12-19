// JSON-RPC 2.0 handlers for Phase B · M5 zero-hole preview tunnel (`preview.*`).
package rpc

import (
	"context"
	"strings"

	"github.com/deepseek-ai/agent-studio-daemon/internal/preview"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func previewErr(err error) *proto.RPCError {
	code := preview.ErrorCode(err)
	return &proto.RPCError{
		Code:    -32040,
		Message: err.Error(),
		Data:    map[string]any{"preview_code": code},
	}
}

func (s *Server) dispatchPreview(ctx context.Context, req proto.Request) (bool, any, *proto.RPCError) {
	if !strings.HasPrefix(req.Method, "preview.") {
		return false, nil, nil
	}
	if s.Preview == nil {
		return true, nil, &proto.RPCError{
			Code:    -32040,
			Message: "preview manager unavailable",
			Data:    map[string]any{"preview_code": "preview-unavailable"},
		}
	}
	switch req.Method {
	case "preview.channel_open":
		var p proto.PreviewChannelOpenParams
		if len(req.Params) > 0 {
			if err := decodeParams(req.Params, &p); err != nil {
				return true, nil, invalidParams(err)
			}
		}
		st, err := s.Preview.ChannelOpen(ctx, p.URL, p.IdleTimeoutSec)
		if err != nil {
			return true, nil, previewErr(err)
		}
		return true, proto.PreviewStatusResult{
			Connected:     st.Connected,
			ActiveStreams: st.ActiveStreams,
			EnvBridges:    st.EnvBridges,
		}, nil

	case "preview.status":
		st := s.Preview.Status()
		return true, proto.PreviewStatusResult{
			Connected:     st.Connected,
			ActiveStreams: st.ActiveStreams,
			EnvBridges:    st.EnvBridges,
		}, nil

	case "preview.close_env":
		var p proto.PreviewCloseEnvParams
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if strings.TrimSpace(p.EnvID) == "" {
			return true, nil, &proto.RPCError{Code: -32602, Message: "env_id is required"}
		}
		s.Preview.CloseEnv(p.EnvID)
		return true, proto.PreviewCloseEnvResult{EnvID: p.EnvID, Closed: true}, nil

	default:
		return false, nil, nil
	}
}
