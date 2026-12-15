package sandbox

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func TestPrivateRootsOnCreateAndReconnect169(t *testing.T) {
	base := t.TempDir()
	t.Setenv("HOME", base)
	t.Setenv("DOCKER_HOST", "unix:///run/docker.sock")
	central := filepath.Join(base, "studio-private")
	alias := filepath.Join(base, "link")
	if err := os.Mkdir(central, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(central, alias); err != nil {
		t.Fatal(err)
	}
	var mounts string
	fake := &fakeRunner{fn: func(args []string) (string, string, error) {
		_, _, command := parseGlobalFlags(args)
		if command != "inspect" || !strings.Contains(strings.Join(args, " "), ".Mounts") {
			t.Fatalf("unexpected Docker call: %v", args)
		}
		return "false|exited|true|" + mounts, "", nil
	}}
	manager := NewManager(base+"/managed", base+"/egress", base+"/state", fake)
	protected := []string{central}
	for _, key := range []string{"XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"} {
		private := filepath.Join(base, key, "private")
		t.Setenv(key, private)
		for _, path := range []string{private, private + "/config", filepath.Dir(private)} {
			if _, err := manager.ValidateWorkspaceRoot(path, ""); !errors.Is(err, ErrUnsafeSandboxRoot) {
				t.Fatalf("%s: %v", path, err)
			}
		}
	}
	for _, root := range []string{alias, central, alias + "/sub", base + "/.pki", base + "/.password-store", base + "/.cargo"} {
		create := proto.SandboxCreateParams{EnvID: "ws", WorkspaceRoot: root, ProtectedRoots: protected, Image: "test"}
		if _, err := manager.BuildCreateArgs(create, base+"/state/agent", "1000:1000", false); !errors.Is(err, ErrUnsafeSandboxRoot) {
			t.Fatalf("create %s: %v", root, err)
		}
	}
	params := proto.SandboxInspectParams{ContainerID: "cid", WorkspaceRoot: base + "/project", ProtectedRoots: protected}
	for _, source := range []string{alias, central, base + "/XDG_DATA_HOME", base + "/another-project", ""} {
		mounts = fmt.Sprintf(`[{"Type":"bind","Source":%q,"Destination":"/workspace"}]`, source)
		if _, err := manager.InspectWithGuard(context.Background(), params); !errors.Is(err, ErrUnsafeSandboxRoot) {
			t.Fatalf("inspect %s: %v", source, err)
		}
		if _, err := manager.StartWithGuard(context.Background(), params); !errors.Is(err, ErrUnsafeSandboxRoot) {
			t.Fatalf("start %s: %v", source, err)
		}
	}
	mounts = fmt.Sprintf(`[{"Type":"bind","Source":%q,"Destination":"/workspace"}]`, params.WorkspaceRoot)
	if result, err := manager.InspectWithGuard(context.Background(), params); err != nil || !result.Exists || result.Running {
		t.Fatalf("safe project: %+v %v", result, err)
	}
}
