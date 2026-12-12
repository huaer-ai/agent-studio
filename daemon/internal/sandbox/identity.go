package sandbox

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

const UnprivilegedStudioGID = 10001

var containerUserRe = regexp.MustCompile(`^[0-9]+:[0-9]+$`)

// bindIdentity chooses the container process identity and daemon-owned mount modes without
// importing host supplementary groups or ever granting host GID 0 to a rootful container (#58).
func bindIdentity(rootless bool, uid, gid int) (user string, stateMode, sharedDirMode os.FileMode) {
	if rootless {
		return "0:0", 0o700, 0o700
	}
	if uid == 0 {
		return "10001:10001", 0o770, 0o750
	}
	if gid == 0 {
		return strconv.Itoa(uid) + ":10001", 0o770, 0o750
	}
	return strconv.Itoa(uid) + ":" + strconv.Itoa(gid), 0o700, 0o700
}

// bindIdentityForWorkspace aligns rootful root-daemon sandboxes with a non-root WorkspaceRoot owner
// when available, falling back to unprivileged 10001:10001 (never UID 0 or GID 0, #58).
func bindIdentityForWorkspace(rootless bool, uid, gid int, workspaceRoot string) (user string, stateMode, sharedDirMode os.FileMode) {
	if !rootless && uid == 0 && workspaceRoot != "" {
		if fi, err := os.Stat(workspaceRoot); err == nil {
			if st, ok := fi.Sys().(*syscall.Stat_t); ok && st != nil && st.Uid > 0 && st.Gid > 0 {
				return fmt.Sprintf("%d:%d", st.Uid, st.Gid), 0o770, 0o750
			}
		}
	}
	return bindIdentity(rootless, uid, gid)
}

func parseContainerUser(user string, rootless bool) (int, int, error) {
	if !containerUserRe.MatchString(user) {
		return 0, 0, errors.New("container user must be numeric uid:gid")
	}
	parts := strings.SplitN(user, ":", 2)
	uid, err1 := strconv.ParseUint(parts[0], 10, 32)
	gid, err2 := strconv.ParseUint(parts[1], 10, 32)
	if err1 != nil || err2 != nil {
		return 0, 0, errors.New("container user uid/gid out of range")
	}
	if !rootless && (uid == 0 || gid == 0) {
		return 0, 0, errors.New("rootful sandbox user must be non-root (uid > 0 and gid > 0)")
	}
	if rootless && uid == 0 && gid != 0 {
		return 0, 0, errors.New("rootless uid 0 must pair with gid 0")
	}
	return int(uid), int(gid), nil
}

// writeContainerIdentityFiles synthesizes minimal read-only /etc/passwd and /etc/group files
// so arbitrary mapped host UIDs resolve cleanly in getpwuid_r / Node os.userInfo() / Python getpass / git.
func writeContainerIdentityFiles(identityDir string, uid, gid int) error {
	if err := os.MkdirAll(identityDir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(identityDir, 0o700); err != nil {
		return err
	}

	var passwd strings.Builder
	var group strings.Builder
	if uid == 0 {
		passwd.WriteString("root:x:0:0:root:/var/lib/agent-studio/state:/bin/bash\n")
		passwd.WriteString("agent:x:10001:10001:Agent Studio:/var/lib/agent-studio/state:/bin/bash\n")
		passwd.WriteString("nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n")
		group.WriteString("root:x:0:\n")
		group.WriteString("agent:x:10001:\n")
		group.WriteString("nogroup:x:65534:\n")
	} else {
		passwd.WriteString("root:x:0:0:root:/root:/bin/bash\n")
		fmt.Fprintf(&passwd, "agent:x:%d:%d:Agent Studio:/var/lib/agent-studio/state:/bin/bash\n", uid, gid)
		if uid != 65534 {
			passwd.WriteString("nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n")
		}
		group.WriteString("root:x:0:\n")
		if gid != 0 {
			fmt.Fprintf(&group, "agent:x:%d:\n", gid)
		}
		if gid != UnprivilegedStudioGID {
			fmt.Fprintf(&group, "studio:x:%d:agent\n", UnprivilegedStudioGID)
		}
		if gid != 65534 {
			group.WriteString("nogroup:x:65534:\n")
		}
	}

	for name, body := range map[string]string{"passwd": passwd.String(), "group": group.String()} {
		if err := writeIdentityFile(identityDir, name, body); err != nil {
			return err
		}
	}
	return nil
}

func writeIdentityFile(dir, name, body string) error {
	// Stage beside the target for an atomic rename. A file left by an
	// interrupted writer may already be read-only; never reopen its path.
	tmp, err := os.CreateTemp(dir, name+".tmp-*")
	if err != nil {
		return err
	}
	if _, err = tmp.WriteString(body); err == nil {
		err = tmp.Chmod(0o444)
	}
	err = errors.Join(err, tmp.Close())
	if err == nil {
		err = os.Rename(tmp.Name(), filepath.Join(dir, name))
	}
	if err != nil {
		return errors.Join(err, os.Remove(tmp.Name()))
	}
	return nil
}

// writeEphemeralDockerConfig writes a single-use 0600 Docker config.json (no credsStore/credHelpers)
// in a 0700 temp directory so private image pulls never mutate host ~/.docker/config.json or OS credential helpers.
func writeEphemeralDockerConfig(auth *proto.RegistryAuth) (string, func(), error) {
	server := strings.TrimSpace(auth.Server)
	if server == "" || auth.Password == "" {
		return "", nil, errors.New("invalid registry auth")
	}
	tmpDir, err := os.MkdirTemp("", "as-docker-auth-")
	if err != nil {
		return "", nil, fmt.Errorf("create ephemeral docker config dir: %w", err)
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }
	if err := os.Chmod(tmpDir, 0o700); err != nil {
		cleanup()
		return "", nil, err
	}
	encoded := base64.StdEncoding.EncodeToString([]byte(auth.Username + ":" + auth.Password))
	auths := map[string]map[string]string{
		server: {"auth": encoded},
	}
	if server == "registry-1.docker.io" || server == "docker.io" || server == "index.docker.io" {
		auths["https://index.docker.io/v1/"] = map[string]string{"auth": encoded}
	}
	raw, err := json.Marshal(map[string]any{"auths": auths})
	if err != nil {
		cleanup()
		return "", nil, err
	}
	if err := os.WriteFile(filepath.Join(tmpDir, "config.json"), append(raw, '\n'), 0o600); err != nil {
		cleanup()
		return "", nil, err
	}
	return tmpDir, cleanup, nil
}
