package rpc

import (
	"encoding/json"
	"errors"

	"github.com/deepseek-ai/agent-studio-daemon/internal/hostexec"
	"github.com/deepseek-ai/agent-studio-daemon/internal/hostfs"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func fsRPCError(err error) *proto.RPCError {
	var fe *hostfs.FSError
	if errors.As(err, &fe) {
		return &proto.RPCError{
			Code:    -32010,
			Message: fe.Message,
			Data:    map[string]any{"fs_code": fe.Code},
		}
	}
	return internalErr(err)
}

func (s *Server) execManager() *hostexec.Manager {
	s.initMu.Lock()
	defer s.initMu.Unlock()
	if s.Exec == nil {
		mgr := hostexec.NewManager()
		if s.Sandbox != nil {
			mgr.WithDockerHost(s.Sandbox.DockerHost)
		}
		s.Exec = mgr
	}
	return s.Exec
}

func (s *Server) uploadManager() *hostfs.UploadManager {
	s.initMu.Lock()
	defer s.initMu.Unlock()
	if s.Uploads == nil {
		s.Uploads = hostfs.NewUploadManager()
	}
	return s.Uploads
}

// dispatchDataPlane handles zero-SSH/zero-Node fs.*, host.*, and exec.* RPC methods.
// Returns (handled, result, rpcErr).
func (s *Server) dispatchDataPlane(connID string, req proto.Request, emitExec func(hostexec.Event)) (bool, any, *proto.RPCError) {
	switch req.Method {
	case "fs.resolve":
		var p struct {
			Path string `json:"path"`
			Cwd  string `json:"cwd"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		t, err := hostfs.Resolve(p.Path, p.Cwd)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, t, nil

	case "fs.stat":
		var p struct {
			Target hostfs.Target `json:"target"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		info, err := hostfs.Stat(p.Target)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"info": info}, nil

	case "fs.lstat":
		var p struct {
			Path string `json:"path"`
			Cwd  string `json:"cwd"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		info, err := hostfs.Lstat(p.Path, p.Cwd)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"info": info}, nil

	case "fs.readText":
		var p struct {
			Target hostfs.Target `json:"target"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		text, err := hostfs.ReadText(p.Target)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"text": text}, nil

	case "fs.readBytes":
		var p struct {
			Target   hostfs.Target `json:"target"`
			MaxBytes int64         `json:"maxBytes"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		b64, err := hostfs.ReadBytes(p.Target, p.MaxBytes)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"data_b64": b64}, nil

	case "fs.readRange":
		var p struct {
			Target hostfs.Target `json:"target"`
			Offset int64         `json:"offset"`
			Length int64         `json:"length"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		b64, err := hostfs.ReadRange(p.Target, p.Offset, p.Length)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"data_b64": b64}, nil

	case "fs.list":
		var p struct {
			Target hostfs.Target `json:"target"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		entries, err := hostfs.ListDir(p.Target)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"entries": entries}, nil

	case "fs.write":
		var p struct {
			Target   hostfs.Target       `json:"target"`
			Content  string              `json:"content"`
			Expected *hostfs.WriteIntent `json:"expected"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		res, err := hostfs.WriteText(p.Target, p.Content, p.Expected)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "fs.writeBytes":
		var p struct {
			Target          hostfs.Target `json:"target"`
			DataB64         string        `json:"data_b64"`
			Overwrite       bool          `json:"overwrite"`
			ExpectedMtimeMs *float64      `json:"expectedMtimeMs"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		info, err := hostfs.WriteBytesBase64(p.Target, p.DataB64, p.Overwrite, p.ExpectedMtimeMs)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, info, nil

	case "fs.edit":
		var p struct {
			Target          hostfs.Target   `json:"target"`
			Edit            hostfs.EditSpec `json:"edit"`
			ExpectedVersion string          `json:"expectedVersion"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		res, err := hostfs.EditText(p.Target, p.Edit, p.ExpectedVersion)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "fs.delete":
		var p struct {
			Target          hostfs.Target `json:"target"`
			ExpectedVersion string        `json:"expectedVersion"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		res, err := hostfs.DeleteFile(p.Target, p.ExpectedVersion)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "fs.move":
		var p struct {
			Source                hostfs.Target       `json:"source"`
			Destination           hostfs.Target       `json:"destination"`
			ExpectedSourceVersion string              `json:"expectedSourceVersion"`
			ExpectedDestination   *hostfs.WriteIntent `json:"expectedDestination"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		res, err := hostfs.MoveFile(p.Source, p.Destination, p.ExpectedSourceVersion, p.ExpectedDestination)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "fs.mkdir":
		var p struct {
			Path      string `json:"path"`
			Exclusive bool   `json:"exclusive"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if err := hostfs.Mkdir(p.Path, p.Exclusive); err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"ok": true}, nil

	case "fs.rename":
		var p struct {
			From      string `json:"from"`
			To        string `json:"to"`
			NoClobber bool   `json:"noClobber"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if err := hostfs.RenamePath(p.From, p.To, p.NoClobber); err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"ok": true}, nil

	case "fs.remove":
		var p struct {
			Path      string `json:"path"`
			Recursive bool   `json:"recursive"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if err := hostfs.RemovePath(p.Path, p.Recursive); err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"ok": true}, nil

	case "fs.search":
		var p struct {
			Root         string   `json:"root"`
			Query        string   `json:"query"`
			ExcludeNames []string `json:"excludeNames"`
			ExcludePaths []string `json:"excludePaths"`
			MaxMatches   int      `json:"maxMatches"`
			MaxVisited   int      `json:"maxVisited"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		res, err := hostfs.SearchNames(p.Root, p.Query, p.ExcludeNames, p.ExcludePaths, p.MaxMatches, p.MaxVisited)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "fs.uploadBegin":
		var p struct {
			Root      string `json:"root"`
			Dir       string `json:"dir"`
			Name      string `json:"name"`
			Size      int64  `json:"size"`
			MaxBytes  int64  `json:"maxBytes"`
			Overwrite bool   `json:"overwrite"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		id, err := s.uploadManager().Begin(connID, p.Root, p.Dir, p.Name, p.Size, p.MaxBytes, p.Overwrite)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"upload_id": id}, nil

	case "fs.uploadChunk":
		var p struct {
			UploadID string `json:"upload_id"`
			Offset   int64  `json:"offset"`
			DataB64  string `json:"data_b64"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		written, err := s.uploadManager().WriteChunk(p.UploadID, p.Offset, p.DataB64)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"written": written}, nil

	case "fs.uploadCommit":
		var p struct {
			UploadID string `json:"upload_id"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		size, err := s.uploadManager().Commit(p.UploadID)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"size": size}, nil

	case "fs.uploadAbort":
		var p struct {
			UploadID string `json:"upload_id"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		s.uploadManager().Abort(p.UploadID)
		return true, map[string]any{"ok": true}, nil

	case "host.browse":
		var p struct {
			Path   string `json:"path"`
			Hidden bool   `json:"hidden"`
		}
		if len(req.Params) > 0 {
			if err := json.Unmarshal(req.Params, &p); err != nil {
				return true, nil, invalidParams(err)
			}
		}
		res, err := hostfs.Browse(p.Path, p.Hidden)
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "host.resources":
		return true, hostfs.Resources(), nil

	case "exec.start":
		var p hostexec.StartParams
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		pid, err := s.execManager().Start(p, emitExec)
		if err != nil {
			return true, nil, internalErr(err)
		}
		return true, map[string]any{"pid": pid}, nil

	case "exec.stdin":
		var p struct {
			ID      string `json:"id"`
			DataB64 string `json:"data_b64"`
			EOF     bool   `json:"eof"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if err := s.execManager().WriteStdin(p.ID, p.DataB64, p.EOF); err != nil {
			return true, nil, internalErr(err)
		}
		return true, map[string]any{"ok": true}, nil

	case "exec.kill":
		var p struct {
			ID      string `json:"id"`
			GraceMs int    `json:"grace_ms"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		if err := s.execManager().Kill(p.ID, p.GraceMs); err != nil {
			return true, nil, internalErr(err)
		}
		return true, map[string]any{"ok": true}, nil

	case "exec.which":
		var p struct {
			Command string             `json:"command"`
			Env     map[string]*string `json:"env"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		found, err := hostexec.Which(p.Command, p.Env)
		if err != nil {
			return true, map[string]any{"path": nil}, nil
		}
		return true, map[string]any{"path": found}, nil

	default:
		return false, nil, nil
	}
}
