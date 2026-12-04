package runner

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func resolveArgv(p proto.AgentStartParams, backend proto.BackendName) []string {
	if len(p.Argv) > 0 {
		return p.Argv
	}
	switch backend {
	case proto.BackendClaudeCode:
		args := []string{"claude", "--output-format", "stream-json", "--input-format", "stream-json"}
		if p.Model != "" {
			args = append(args, "--model", p.Model)
		}
		if p.NativeSessionID != "" {
			args = append(args, "--resume", p.NativeSessionID)
		}
		return args
	case proto.BackendCodex:
		return []string{"codex", "app-server"}
	case proto.BackendAgy:
		args := []string{"agy", "acp"}
		if p.Model != "" {
			args = append(args, "--model", p.Model)
		}
		return args
	case proto.BackendOpencode:
		args := []string{"opencode", "serve", "--stdio"}
		if p.Model != "" {
			args = append(args, "--model", p.Model)
		}
		return args
	default:
		return []string{"dsh"}
	}
}

func buildCommand(ctx context.Context, p proto.AgentStartParams, argv []string) *exec.Cmd {
	if p.ContainerID != "" {
		args := []string{"exec", "-i"}
		if p.Workdir != "" {
			args = append(args, "-w", p.Workdir)
		}
		for k, v := range p.Env {
			args = append(args, "-e", k+"="+v)
		}
		args = append(args, p.ContainerID)
		args = append(args, argv...)
		return exec.CommandContext(ctx, "docker", args...)
	}
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	if p.Workdir != "" {
		cmd.Dir = p.Workdir
	}
	if len(p.Env) > 0 {
		env := append([]string{}, os.Environ()...)
		for k, v := range p.Env {
			env = append(env, k+"="+v)
		}
		cmd.Env = env
	}
	return cmd
}

func (s *Supervisor) monitor(run *ManagedProcess, stdout, stderr io.ReadCloser) {
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
		for sc.Scan() {
			run.ingestLine("stdout", sc.Text())
		}
	}()
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(stderr)
		sc.Buffer(make([]byte, 0, 16*1024), 1024*1024)
		for sc.Scan() {
			run.buf.Append("stderr", map[string]any{"text": sc.Text()})
		}
	}()

	wg.Wait()
	err := run.cmd.Wait()

	run.mu.Lock()
	code := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		} else {
			code = -1
		}
		run.errMsg = err.Error()
	}
	run.exitCode = &code
	run.pendingApprovalID = ""
	if run.status != proto.RunStatusAt(2) {
		if code == 0 {
			run.status = proto.RunStatusAt(1)
		} else {
			run.status = proto.RunStatusAt(3)
		}
	}
	finalStatus := run.status
	run.mu.Unlock()

	run.buf.Append("exited", map[string]any{"exit_code": code, "state": string(finalStatus)})
}

func (r *ManagedProcess) ingestLine(stream, line string) {
	if strings.HasPrefix(strings.TrimSpace(line), "{") {
		var obj map[string]any
		if err := json.Unmarshal([]byte(line), &obj); err == nil {
			if kind, ok := obj["event"].(string); ok && kind != "" {
				if kind == "approval_request" {
					if aid, ok := obj["approval_id"].(string); ok && aid != "" {
						r.mu.Lock()
						r.approvals[aid] = "pending"
						r.pendingApprovalID = aid
						r.mu.Unlock()
					}
				}
				if kind == "native_session" {
					if sid, ok := obj["session_id"].(string); ok && sid != "" {
						r.mu.Lock()
						r.nativeSessionID = sid
						r.mu.Unlock()
					}
				}
				r.buf.Append(kind, obj)
				return
			}
		}
	}
	r.buf.Append(stream, map[string]any{"text": line})
}
