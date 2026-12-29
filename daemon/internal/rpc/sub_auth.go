package rpc

import (
	"encoding/json"
	"fmt"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func (s *Server) installSyncedPolicy(p proto.ProfileSyncParams) (*egress.Policy, error) {
	pol := egress.BuildPolicy(p.Content, p.ResolvedSecrets)
	if s.Gateway != nil {
		// D-REL-07: Atomically update policy + subscription tokens under a single Gateway lock (K7).
		s.Gateway.UpdatePolicyAndTokens(pol, p.SubscriptionTokens)
	}
	if s.Supervisor != nil {
		s.Supervisor.SetWhitelistedSecrets(extractWhitelistedBusinessSecrets(p.Content, p.ResolvedSecrets))
	}
	if s.Syncer != nil {
		if err := s.Syncer.SyncSubscriptionTokens(p.SubscriptionTokens); err != nil {
			return pol, err
		}
	}
	return pol, nil
}

// marshalRPCEnvelope marshals v, falling back to a guaranteed JSON-RPC -32603 error envelope if v is a Response whose Result cannot be marshaled (D-REL-11).
func marshalRPCEnvelope(v any) ([]byte, error) {
	raw, err := json.Marshal(v)
	if err == nil {
		return raw, nil
	}
	if resp, ok := v.(proto.Response); ok && len(resp.ID) > 0 {
		return json.Marshal(proto.Response{
			JSONRPC: "2.0",
			ID:      resp.ID,
			Error:   &proto.RPCError{Code: -32603, Message: fmt.Sprintf("response-marshal-failed: %v", err)},
		})
	}
	return nil, err
}

func recoverAsyncRPC(id json.RawMessage, method string, sendResp func(json.RawMessage, any, *proto.RPCError)) {
	if r := recover(); r != nil {
		sendResp(id, nil, &proto.RPCError{Code: -32603, Message: fmt.Sprintf("rpc-panic (%s): %v", method, r)})
	}
}
