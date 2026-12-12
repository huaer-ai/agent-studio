package hostexec

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"strings"
	"time"
)

// Which resolves an executable on the host PATH (or explicit override PATH in env).
func Which(command string, env map[string]*string) (string, error) {
	if strings.Contains(command, "/") {
		if fi, err := os.Stat(command); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
			return command, nil
		}
		return "", os.ErrNotExist
	}
	if env != nil {
		if p, ok := env["PATH"]; ok && p != nil {
			for _, dir := range strings.Split(*p, ":") {
				if dir == "" {
					continue
				}
				cand := dir + "/" + command
				if fi, err := os.Stat(cand); err == nil && !fi.IsDir() && fi.Mode()&0o111 != 0 {
					return cand, nil
				}
			}
			return "", os.ErrNotExist
		}
	}
	return exec.LookPath(command)
}

func buildEnv(overrides map[string]*string) []string {
	merged := make(map[string]string)
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			merged[k] = v
		}
	}
	for k, v := range overrides {
		if v == nil {
			delete(merged, k)
		} else {
			merged[k] = *v
		}
	}
	out := make([]string, 0, len(merged))
	for k, v := range merged {
		out = append(out, k+"="+v)
	}
	return out
}

func execContainerPGIDFile(id string) string {
	sum := sha256.Sum256([]byte(id))
	return "/tmp/.as-exec-" + hex.EncodeToString(sum[:12]) + ".pgid"
}

func wrapExecContainerPGID(pgidFile string, argv []string) []string {
	out := make([]string, 0, len(argv)+5)
	out = append(out, "sh", "-c", `echo "$$" > "$1" 2>/dev/null; shift; exec "$@"`, "--", pgidFile)
	out = append(out, argv...)
	return out
}

func signalExecContainerTree(dockerHost, containerID, pgidFile, sigName string, cleanup bool) {
	if containerID == "" || pgidFile == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	args := make([]string, 0, 10)
	if dockerHost != "" {
		args = append(args, "-H", dockerHost)
	}
	script := `p=$(cat "$1" 2>/dev/null); [ -n "$p" ] || exit 0
targets=" $p "
for _pass in 1 2 3; do
  for d in /proc/[0-9]*; do
    pid=${d#/proc/}
    [ "$pid" = "$$" ] && continue
    s=$(cat "$d/stat" 2>/dev/null) || continue
    rest=${s##*) }
    set -- $rest
    ppid=$2; pgrp=$3
    case "$targets" in
      *" $ppid "*|*" $pgrp "*)
        case "$targets" in *" $pid "*) ;; *) targets="$targets$pid " ;; esac ;;
    esac
  done
done
kill -"$2" -"$p" 2>/dev/null || true
for pid in $targets; do kill -"$2" "$pid" 2>/dev/null || true; done`
	if cleanup {
		script += "\nrm -f \"$1\" 2>/dev/null || true"
	}
	args = append(args, "exec", containerID, "sh", "-c", script, "--", pgidFile, sigName)
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Stdin = nil
	_ = cmd.Run()
}
