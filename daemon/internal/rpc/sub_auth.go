package rpc

import (
	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func (s *Server) installSyncedPolicy(p proto.ProfileSyncParams) (*egress.Policy, error) {
	pol := egress.BuildPolicy(p.Content, p.ResolvedSecrets)
	if s.Gateway != nil {
		s.Gateway.UpdatePolicy(pol)
		s.Gateway.SetSubscriptionTokens(p.SubscriptionTokens)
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
