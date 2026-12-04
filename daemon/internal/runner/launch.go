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
		// Verified against real claude 2.1.x: --output-format stream-json requires --print (-p) + --verbose.
		args := []string{"claude", "-p", "--output-format", "stream-json", "--verbose"}
		if p.Prompt == "" {
			args = append(args, "--input-format", "stream-json")
		}
		if p.Model != "" {
			args = append(args, "--model", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "--effort", p.ReasoningEffort)
		}
		if p.NativeSessionID != "" {
			args = append(args, "--resume", p.NativeSessionID)
		}
		if p.Prompt != "" {
			args = append(args, p.Prompt)
		}
		return args

	case proto.BackendCodex:
		// Verified against real codex-cli 0.173.x: non-interactive turns use `codex exec [--json]`, interactive uses `codex app-server`.
		if p.Prompt == "" {
			return []string{"codex", "app-server"}
		}
		args := []string{"codex", "exec"}
		if p.NativeSessionID != "" {
			args = append(args, "resume", p.NativeSessionID)
		} else {
			args = append(args, "--skip-git-repo-check")
		}
		args = append(args, "--json")
		if p.Model != "" {
			args = append(args, "-m", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "-c", "model_reasoning_effort="+p.ReasoningEffort)
		}
		args = append(args, p.Prompt)
		return args

	case proto.BackendAgy:
		// Verified against real agy 1.5.x: print mode takes --output-format stream-json / --model / --effort / --conversation; ACP mode is `agy acp`.
		if p.Prompt == "" {
			return []string{"agy", "acp"}
		}
		args := []string{"agy", "--print", "--output-format", "stream-json"}
		if p.Model != "" {
			args = append(args, "--model", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "--effort", p.ReasoningEffort)
		}
		if p.NativeSessionID != "" {
			args = append(args, "--conversation", p.NativeSessionID)
		}
		args = append(args, p.Prompt)
		return args

	case proto.BackendOpencode:
		// Verified against real opencode 1.18.x / 2.0: non-interactive uses `opencode run --format json [-m] [--variant] [-s]`, stdio ACP uses `opencode acp`.
		if p.Prompt == "" {
			return []string{"opencode", "acp"}
		}
		args := []string{"opencode", "run", "--format", "json"}
		if p.Model != "" {
			args = append(args, "-m", p.Model)
		}
		if p.ReasoningEffort != "" {
			args = append(args, "--variant", p.ReasoningEffort)
		}
		if p.NativeSessionID != "" {
			args = append(args, "-s", p.NativeSessionID)
		}
		args = append(args, p.Prompt)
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
			// Capture native session / thread / conversation IDs emitted by Claude Code, Codex, Agy, and OpenCode.
			for _, key := range []string{"session_id", "sessionID", "thread_id", "conversation_id"} {
				if sid, ok := obj[key].(string); ok && sid != "" {
					r.mu.Lock()
					if r.nativeSessionID == "" {
						r.nativeSessionID = sid
					}
					r.mu.Unlock()
					break
				}
			}
			if kind, ok := obj["event"].(string); ok && kind != "" {
				if kind == "approval_request" {
					if aid, ok := obj["approval_id"].(string); ok && aid != "" {
						r.mu.Lock()
						r.approvals[aid] = "pending"
						r.pendingApprovalID = aid
						r.mu.Unlock()
					}
				}
				r.buf.Append(kind, obj)
				return
			}
			if typ, ok := obj["type"].(string); ok && typ != "" {
				r.buf.Append("assistant_delta", obj)
				return
			}
		}
	}
	r.buf.Append(stream, map[string]any{"text": line})
}
