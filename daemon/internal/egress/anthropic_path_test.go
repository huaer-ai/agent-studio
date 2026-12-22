package egress

import (
	"net/url"
	"testing"
)

func TestFinalizeReverseTargetAnthropicPathNormalization(t *testing.T) {
	cases := []struct {
		name string
		base string
		rest string
		want string
	}{
		{"opencode_messages_on_root_base", "https://cli.hroze.org", "/messages", "/v1/messages"},
		{"opencode_count_tokens_on_root_base", "https://cli.hroze.org", "/messages/count_tokens", "/v1/messages/count_tokens"},
		{"claude_v1_messages_on_root_base", "https://cli.hroze.org", "/v1/messages", "/v1/messages"},
		{"claude_v1_messages_on_v1_base", "https://cli.hroze.org/v1", "/v1/messages", "/v1/messages"},
		{"opencode_messages_on_v1_base", "https://cli.hroze.org/v1", "/messages", "/v1/messages"},
		{"opencode_messages_on_subpath_base", "https://api.deepseek.com/anthropic", "/messages", "/anthropic/v1/messages"},
		{"claude_v1_messages_on_subpath_base", "https://api.deepseek.com/anthropic", "/v1/messages", "/anthropic/v1/messages"},
	}
	for _, tc := range cases {
		u, err := url.Parse(tc.base)
		if err != nil {
			t.Fatalf("%s: parse base: %v", tc.name, err)
		}
		route := GatewayRoute{TargetBase: u, API: "anthropic-messages"}
		snap := finalizeReverseTarget(reverseSnapshot{routeKind: "llm", routeName: "anth"}, route, tc.rest, "")
		if snap.unsafePath {
			t.Fatalf("%s: unexpected unsafePath", tc.name)
		}
		if snap.target.Path != tc.want {
			t.Fatalf("%s: got path %q, want %q", tc.name, snap.target.Path, tc.want)
		}
	}
	u, _ := url.Parse("https://cli.hroze.org")
	route := GatewayRoute{TargetBase: u, API: "openai-responses"}
	snap := finalizeReverseTarget(reverseSnapshot{routeKind: "llm", routeName: "oa"}, route, "/messages", "")
	if snap.target.Path != "/messages" {
		t.Fatalf("non-anthropic route must not rewrite /messages, got %q", snap.target.Path)
	}
}
