package rpc

import (
	"context"

	"github.com/deepseek-ai/agent-studio-daemon/internal/hostfs"
	"github.com/deepseek-ai/agent-studio-daemon/internal/proto"
)

func (s *Server) dispatchFSWritePlane(ctx context.Context, connID string, req proto.Request) (bool, any, *proto.RPCError) {
	switch req.Method {
	case "fs.write":
		var p struct {
			Target   hostfs.Target       `json:"target"`
			Content  string              `json:"content"`
			Expected *hostfs.WriteIntent `json:"expected"`
			Root     string              `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var (
			res hostfs.WriteResult
			err error
		)
		if p.Root != "" {
			res, err = hostfs.WriteTextConfined(p.Root, p.Target, p.Content, p.Expected)
		} else {
			res, err = hostfs.WriteText(p.Target, p.Content, p.Expected)
		}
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
			ExpectedVersion string        `json:"expectedVersion"`
			Root            string        `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var (
			info *hostfs.Info
			err  error
		)
		if p.Root != "" {
			info, err = hostfs.WriteBytesConfined(p.Root, p.Target, p.DataB64, p.Overwrite, p.ExpectedMtimeMs, p.ExpectedVersion)
		} else {
			info, err = hostfs.WriteBytesBase64(p.Target, p.DataB64, p.Overwrite, p.ExpectedMtimeMs, p.ExpectedVersion)
		}
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, info, nil

	case "fs.edit":
		var p struct {
			Target          hostfs.Target   `json:"target"`
			Edit            hostfs.EditSpec `json:"edit"`
			ExpectedVersion string          `json:"expectedVersion"`
			Root            string          `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var (
			res hostfs.EditResult
			err error
		)
		if p.Root != "" {
			res, err = hostfs.EditTextConfined(p.Root, p.Target, p.Edit, p.ExpectedVersion)
		} else {
			res, err = hostfs.EditText(p.Target, p.Edit, p.ExpectedVersion)
		}
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "fs.delete":
		var p struct {
			Target          hostfs.Target `json:"target"`
			ExpectedVersion string        `json:"expectedVersion"`
			Root            string        `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var (
			res hostfs.DeleteResult
			err error
		)
		if p.Root != "" {
			res, err = hostfs.DeleteFileConfined(p.Root, p.Target, p.ExpectedVersion)
		} else {
			res, err = hostfs.DeleteFile(p.Target, p.ExpectedVersion)
		}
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
			Root                  string              `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var (
			res hostfs.MoveResult
			err error
		)
		if p.Root != "" {
			res, err = hostfs.MoveFileConfined(p.Root, p.Source, p.Destination, p.ExpectedSourceVersion, p.ExpectedDestination)
		} else {
			res, err = hostfs.MoveFile(p.Source, p.Destination, p.ExpectedSourceVersion, p.ExpectedDestination)
		}
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "fs.mkdir":
		var p struct {
			Path      string `json:"path"`
			Exclusive bool   `json:"exclusive"`
			Root      string `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var err error
		if p.Root != "" {
			err = hostfs.MkdirConfined(p.Root, p.Path, p.Exclusive)
		} else {
			err = hostfs.Mkdir(p.Path, p.Exclusive)
		}
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"ok": true}, nil

	case "fs.rename":
		var p struct {
			From      string `json:"from"`
			To        string `json:"to"`
			NoClobber bool   `json:"noClobber"`
			Root      string `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var err error
		if p.Root != "" {
			err = hostfs.RenameConfined(p.Root, p.From, p.To, p.NoClobber)
		} else {
			err = hostfs.RenamePath(p.From, p.To, p.NoClobber)
		}
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, map[string]any{"ok": true}, nil

	case "fs.remove":
		var p struct {
			Path      string `json:"path"`
			Recursive bool   `json:"recursive"`
			Root      string `json:"root"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var err error
		if p.Root != "" {
			err = hostfs.RemoveConfined(p.Root, p.Path, p.Recursive)
		} else {
			err = hostfs.RemovePath(p.Path, p.Recursive)
		}
		if err != nil {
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
			StrictRoot   bool     `json:"strictRoot"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		var (
			res hostfs.SearchResult
			err error
		)
		if p.StrictRoot {
			res, err = hostfs.SearchNamesConfined(p.Root, p.Query, p.ExcludeNames, p.ExcludePaths, p.MaxMatches, p.MaxVisited)
		} else {
			res, err = hostfs.SearchNames(p.Root, p.Query, p.ExcludeNames, p.ExcludePaths, p.MaxMatches, p.MaxVisited)
		}
		if err != nil {
			return true, nil, fsRPCError(err)
		}
		return true, res, nil

	case "fs.uploadBegin":
		var p struct {
			Root       string `json:"root"`
			Dir        string `json:"dir"`
			Name       string `json:"name"`
			Size       int64  `json:"size"`
			MaxBytes   int64  `json:"maxBytes"`
			Overwrite  bool   `json:"overwrite"`
			StrictRoot bool   `json:"strictRoot"`
		}
		if err := decodeParams(req.Params, &p); err != nil {
			return true, nil, invalidParams(err)
		}
		id, err := s.uploadManager().BeginStrictContext(ctx, connID, p.Root, p.Dir, p.Name, p.Size, p.MaxBytes, p.Overwrite, p.StrictRoot)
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

	default:
		return false, nil, nil
	}
}
