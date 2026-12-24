package main

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

type stubSandboxLister struct {
	res proto.SandboxListResult
	err error
}

func (s stubSandboxLister) List(ctx context.Context) (proto.SandboxListResult, error) {
	return s.res, s.err
}

type stubPreviewEnsurer struct {
	called []string
	failID string
}

func (s *stubPreviewEnsurer) EnsureEnvListener(envID string) (string, error) {
	s.called = append(s.called, envID)
	if envID == s.failID {
		return "", errors.New("invalid env_id")
	}
	return "/tmp/as-pv-" + envID, nil
}

func TestRestoreRunningSandboxPreviewListeners(t *testing.T) {
	lister := stubSandboxLister{
		res: proto.SandboxListResult{
			Containers: []proto.SandboxListEntry{
				{ContainerID: "c1", EnvID: "env-running-1", Running: true},
				{ContainerID: "c2", EnvID: "env-stopped", Running: false},
				{ContainerID: "c3", EnvID: " ", Running: true},
				{ContainerID: "c4", EnvID: "env-running-1", Running: true}, // duplicate env_id
				{ContainerID: "c5", EnvID: "bad/env", Running: true},       // Ensure fails, must continue
				{ContainerID: "c6", EnvID: "env-running-2", Running: true},
			},
		},
	}
	ensurer := &stubPreviewEnsurer{failID: "bad/env"}

	restored := restoreRunningSandboxPreviewListeners(context.Background(), lister, ensurer)
	if restored != 2 {
		t.Fatalf("expected 2 restored listeners, got %d", restored)
	}
	wantCalled := []string{"env-running-1", "bad/env", "env-running-2"}
	if !reflect.DeepEqual(ensurer.called, wantCalled) {
		t.Fatalf("EnsureEnvListener calls = %v, want %v", ensurer.called, wantCalled)
	}
}

func TestRestoreRunningSandboxPreviewListenersHandlesDockerUnavailable(t *testing.T) {
	lister := stubSandboxLister{err: errors.New("docker unavailable")}
	ensurer := &stubPreviewEnsurer{}
	if got := restoreRunningSandboxPreviewListeners(context.Background(), lister, ensurer); got != 0 {
		t.Fatalf("expected 0 restored on docker error, got %d", got)
	}
	if len(ensurer.called) != 0 {
		t.Fatalf("expected no EnsureEnvListener calls, got %v", ensurer.called)
	}
}
