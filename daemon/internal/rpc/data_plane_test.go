package rpc

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/deepseek-ai/agent-studio-daemon/internal/egress"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostfs"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
	"github.com/deepseek-ai/agent-studio-daemon/internal/runner"
	"github.com/deepseek-ai/agent-studio-daemon/internal/sandbox"
	"github.com/deepseek-ai/agent-studio-daemon/internal/syncer"
	"github.com/deepseek-ai/agent-studio-daemon/internal/testutil"
)

func TestDataPlaneFSUploadAndExecStreaming(t *testing.T) {
	root := testutil.SocketDir(t)
	gw := egress.NewGateway(filepath.Join(root, "egress", "egress.sock"))
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = gw.Close(context.Background()) }()

	srv := &Server{
		Gateway:    gw,
		Syncer:     syncer.New(filepath.Join(root, "managed")),
		Sandbox:    sandbox.NewManager(filepath.Join(root, "managed"), filepath.Join(root, "egress"), root, nil),
		Supervisor: runner.NewSupervisor(),
		Exec:       hostexec.NewManager(),
		Uploads:    hostfs.NewUploadManager(),
	}

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- srv.ServeConn(ctx, inR, outW)
		_ = outW.Close()
	}()

	msgs := make(chan map[string]any, 64)
	go func() {
		sc := bufio.NewScanner(outR)
		sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
		for sc.Scan() {
			var m map[string]any
			if json.Unmarshal(sc.Bytes(), &m) == nil {
				msgs <- m
			}
		}
		close(msgs)
	}()

	sendReq := func(id int, method string, params any) map[string]any {
		raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		_, _ = inW.Write(append(raw, '\n'))
		for {
			select {
			case m := <-msgs:
				if m == nil {
					t.Fatalf("stream closed waiting for id %d", id)
				}
				if got, ok := m["id"].(float64); ok && int(got) == id {
					return m
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("timeout waiting for id %d (%s)", id, method)
			}
		}
	}

	// 1. fs.resolve + fs.write + fs.readText + CAS conflict
	r1 := sendReq(1, "fs.resolve", map[string]any{"path": "hello.txt", "cwd": root})
	target := r1["result"].(map[string]any)
	r2 := sendReq(2, "fs.write", map[string]any{"root": root, "target": target, "content": "hello zero-ssh\n", "expected": map[string]any{"kind": "createIfAbsent"}})
	if r2["error"] != nil {
		t.Fatalf("fs.write failed: %+v", r2["error"])
	}
	r3 := sendReq(3, "fs.write", map[string]any{"root": root, "target": target, "content": "dup", "expected": map[string]any{"kind": "createIfAbsent"}})
	errObj, ok := r3["error"].(map[string]any)
	if !ok || errObj["data"].(map[string]any)["fs_code"] != "FS_ALREADY_EXISTS" {
		t.Fatalf("expected FS_ALREADY_EXISTS, got: %+v", r3)
	}

	// 1b. fs.move with stale expectedSourceVersion must NOT create destination parent dirs (#20),
	//     while a valid fs.move with current version succeeds into the brand-new nested directory.
	currentVer := r2["result"].(map[string]any)["version"].(string)
	moveDst := sendReq(11, "fs.resolve", map[string]any{"path": "new-move-tree/sub/moved.txt", "cwd": root})["result"].(map[string]any)
	mvConflict := sendReq(12, "fs.move", map[string]any{
		"root":                  root,
		"source":                target,
		"destination":           moveDst,
		"expectedSourceVersion": "0:0:0:0",
	})
	mvErr, ok := mvConflict["error"].(map[string]any)
	if !ok || mvErr["data"].(map[string]any)["fs_code"] != "FS_CONFLICT" {
		t.Fatalf("expected FS_CONFLICT on stale fs.move, got: %+v", mvConflict)
	}
	if _, serr := os.Stat(filepath.Join(root, "new-move-tree")); !os.IsNotExist(serr) {
		t.Fatalf("stale fs.move must not create destination tree, stat err=%v", serr)
	}
	if srcBytes, rerr := os.ReadFile(filepath.Join(root, "hello.txt")); rerr != nil || string(srcBytes) != "hello zero-ssh\n" {
		t.Fatalf("source file must stay intact on stale fs.move: %q err=%v", string(srcBytes), rerr)
	}
	mvOk := sendReq(13, "fs.move", map[string]any{
		"root":                  root,
		"source":                target,
		"destination":           moveDst,
		"expectedSourceVersion": currentVer,
	})
	if mvOk["error"] != nil {
		t.Fatalf("valid fs.move to new nested dir failed: %+v", mvOk["error"])
	}
	if movedBytes, rerr := os.ReadFile(filepath.Join(root, "new-move-tree", "sub", "moved.txt")); rerr != nil || string(movedBytes) != "hello zero-ssh\n" {
		t.Fatalf("moved destination mismatch: %q err=%v", string(movedBytes), rerr)
	}
	if _, serr := os.Stat(filepath.Join(root, "hello.txt")); !os.IsNotExist(serr) {
		t.Fatalf("source file must be removed after valid fs.move, stat err=%v", serr)
	}

	// 2. Streaming chunked upload with zero Node
	payload := []byte("chunk-one|chunk-two")
	up1 := sendReq(4, "fs.uploadBegin", map[string]any{"root": root, "dir": "", "name": "uploaded.bin", "size": len(payload), "maxBytes": 1024, "overwrite": false})
	upID := up1["result"].(map[string]any)["upload_id"].(string)
	sendReq(5, "fs.uploadChunk", map[string]any{"upload_id": upID, "offset": 0, "data_b64": base64.StdEncoding.EncodeToString(payload[:9])})
	sendReq(6, "fs.uploadChunk", map[string]any{"upload_id": upID, "offset": 9, "data_b64": base64.StdEncoding.EncodeToString(payload[9:])})
	upCommit := sendReq(7, "fs.uploadCommit", map[string]any{"upload_id": upID})
	if upCommit["error"] != nil {
		t.Fatalf("uploadCommit failed: %+v", upCommit["error"])
	}
	got, err := os.ReadFile(filepath.Join(root, "uploaded.bin"))
	if err != nil || string(got) != string(payload) {
		t.Fatalf("uploaded file mismatch: %q err=%v", string(got), err)
	}

	// 3. host.browse & host.resources
	br := sendReq(8, "host.browse", map[string]any{"path": root})
	if br["error"] != nil {
		t.Fatalf("host.browse failed: %+v", br["error"])
	}
	res := sendReq(9, "host.resources", map[string]any{})
	if res["error"] != nil || res["result"].(map[string]any)["cores"] == nil {
		t.Fatalf("host.resources failed: %+v", res)
	}

	// 4. exec.start streaming stdout & exit notification
	rawStart, _ := json.Marshal(proto.Request{
		JSONRPC: "2.0",
		ID:      json.RawMessage("10"),
		Method:  "exec.start",
		Params:  json.RawMessage(`{"id":"ex-1","argv":["/bin/sh","-c","printf 'from-exec'"],"cwd":"` + root + `"}`),
	})
	_, _ = inW.Write(append(rawStart, '\n'))

	var gotOut strings.Builder
	gotExit := false
	deadline := time.After(5 * time.Second)
	for !gotExit {
		select {
		case m := <-msgs:
			if m["method"] == "exec.event" {
				ev := m["params"].(map[string]any)
				if ev["kind"] == "stdout" {
					b, _ := base64.StdEncoding.DecodeString(ev["data_b64"].(string))
					gotOut.Write(b)
				} else if ev["kind"] == "exit" {
					gotExit = true
				}
			}
		case <-deadline:
			t.Fatalf("timed out waiting for exec.event exit; stdout=%q", gotOut.String())
		}
	}
	if gotOut.String() != "from-exec" {
		t.Fatalf("expected stdout 'from-exec', got %q", gotOut.String())
	}

	_ = inW.Close()
	<-done
}
