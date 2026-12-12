package hostfs

import (
	"container/heap"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"unicode/utf16"
)

// Hard limits on one sidebar RPC, independent of limits supplied by the caller.
const (
	workspaceMaxEditable = 5 << 20
	workspaceMaxHead     = 4096
	workspaceMaxEntries  = 2000
)

type workspaceDir struct {
	*os.Root
	canonical string
}

func openWorkspace(root, path string, strictRoot bool) (*workspaceDir, string, error) {
	if !filepath.IsAbs(root) || len(path) > 4096 || strings.ContainsAny(path, "\x00\n\r") {
		return nil, "", fsErr("invalid-path", "expected an absolute workspace root and relative path")
	}
	path = filepath.Clean(path)
	if !filepath.IsLocal(path) {
		return nil, "", fsErr("outside-workspace", "the path leaves the workspace")
	}
	// Pin the trusted root first. EvalSymlinks is for translating absolute internal
	// links, not an authority to open its result by absolute path.
	r, err := os.OpenRoot(root)
	if err != nil {
		return nil, "", mapOS(err)
	}
	// Linux daemon: the proc-fd link describes the *opened directory*, not a
	// second lookup of the root pathname (which could now name a different inode).
	dot, err := r.Open(".")
	if err != nil {
		_ = r.Close()
		return nil, "", mapOS(err)
	}
	canon, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", dot.Fd()))
	_ = dot.Close()
	if err != nil {
		_ = r.Close()
		return nil, "", mapOS(err)
	}
	if strictRoot && canon != filepath.Clean(root) {
		_ = r.Close()
		return nil, "", fsErr("outside-workspace", "the sandbox root is not canonical")
	}
	return &workspaceDir{r, canon}, path, nil
}

// Root.Stat/OpenFile do not follow absolute links, even internal ones. Translate
// such links relative to the canonical root; even if a component is swapped after
// this translation, the actual operations still traverse via the pinned root.
func (w *workspaceDir) stat(path string) (string, os.FileInfo, error) {
	fi, err := w.Stat(path)
	if err == nil {
		return path, fi, nil
	}
	// Resolve the existing prefix so a missing leaf below an external directory
	// is still classified as outside. Only the pinned root can serve metadata.
	canon, evalErr := evalExistingPrefix(filepath.Join(w.canonical, path))
	if evalErr != nil {
		return "", nil, mapOS(evalErr)
	}
	rel, relErr := filepath.Rel(w.canonical, canon)
	if relErr != nil || !filepath.IsLocal(rel) {
		return "", nil, fsErr("outside-workspace", "the path resolves outside the workspace")
	}
	fi, err = w.Stat(rel)
	return rel, fi, mapOS(err)
}

func checkFileKind(fi os.FileInfo, directory bool) error {
	switch {
	case directory && !fi.IsDir():
		return fsErr("not-a-directory", "expected a directory")
	case !directory && fi.IsDir():
		return fsErr("FS_IS_DIRECTORY", "the path is a directory")
	case !directory && !fi.Mode().IsRegular():
		return fsErr("not-a-file", "expected a regular file")
	}
	return nil
}

func (w *workspaceDir) open(path string, directory bool) (*os.File, os.FileInfo, string, error) {
	rel, fi, err := w.stat(path)
	if err == nil {
		err = checkFileKind(fi, directory)
	}
	if err != nil {
		return nil, nil, "", err
	}
	// O_NONBLOCK avoids hanging if a regular file is replaced by a FIFO before open.
	f, err := w.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, "", mapOS(err)
	}
	fi, err = f.Stat()
	if err == nil {
		err = checkFileKind(fi, directory)
	}
	if err != nil {
		_ = f.Close()
		return nil, nil, "", mapOS(err)
	}
	return f, fi, rel, nil
}

type WorkspaceReadResult struct {
	Info *Info  `json:"info"`
	Data []byte `json:"data_b64"` // encoding/json encodes []byte as base64
}

func WorkspaceRead(root, path string, maxEditable, head int64, strictRoot bool) (*WorkspaceReadResult, error) {
	if maxEditable < 0 || maxEditable > workspaceMaxEditable || head < 0 || head > workspaceMaxHead {
		return nil, fsErr("invalid-limit", "editor byte limits are out of range")
	}
	w, path, err := openWorkspace(root, path, strictRoot)
	if err != nil {
		return nil, err
	}
	defer w.Close()
	f, fi, _, err := w.open(path, false)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info := infoOf(fi, true)
	n := fi.Size()
	fullRead := n <= maxEditable
	if !fullRead {
		n = min(n, head)
	}
	// Metadata and bytes belong to the same descriptor. Never read beyond the
	// eligible size (or preview head), even if the file grows concurrently.
	data, err := io.ReadAll(io.LimitReader(f, n))
	if err != nil {
		return nil, mapOS(err)
	}
	after, err := f.Stat()
	if err != nil {
		return nil, mapOS(err)
	}
	if int64(len(data)) != n || versionOf(after) != info.Version {
		return nil, fsErr("FS_CONFLICT", "file changed while reading")
	}
	if fullRead {
		info.Version = versionOfBytes(after, data)
	} else {
		info.Version = versionOfOpenFile(f, after)
	}
	return &WorkspaceReadResult{info, data}, nil
}

type WorkspaceEntry struct {
	Name    string `json:"name"`
	Type    string `json:"type"`
	Size    *int64 `json:"size,omitempty"`
	Version string `json:"version,omitempty"`
}
type WorkspaceListResult struct {
	Entries   []WorkspaceEntry `json:"entries"`
	Truncated bool             `json:"truncated"`
}

// Largest retained entry first, so a bounded heap preserves exactly the legacy
// directories-first and JS string ordering, regardless of filesystem iteration order.
type workspaceHeap []WorkspaceEntry

func entryBefore(a, b WorkspaceEntry) bool {
	if (a.Type == "directory") != (b.Type == "directory") {
		return a.Type == "directory"
	}
	// UTF-8 byte order and UTF-16 code-unit order differ only for names
	// containing a supplementary character. Fast path for ordinary filenames.
	if strings.IndexFunc(a.Name, func(r rune) bool { return r > 0xffff }) < 0 && strings.IndexFunc(b.Name, func(r rune) bool { return r > 0xffff }) < 0 {
		return a.Name < b.Name
	}
	return slices.Compare(utf16.Encode([]rune(a.Name)), utf16.Encode([]rune(b.Name))) < 0
}
func (h workspaceHeap) Len() int           { return len(h) }
func (h workspaceHeap) Less(i, j int) bool { return entryBefore(h[j], h[i]) }
func (h workspaceHeap) Swap(i, j int)      { h[i], h[j] = h[j], h[i] }
func (h *workspaceHeap) Push(x any)        { *h = append(*h, x.(WorkspaceEntry)) }
func (h *workspaceHeap) Pop() any          { old := *h; n := len(old); v := old[n-1]; *h = old[:n-1]; return v }

func WorkspaceList(root, path string, limit int, strictRoot bool) (*WorkspaceListResult, error) {
	if limit < 0 || limit > workspaceMaxEntries {
		return nil, fsErr("invalid-limit", "directory limit is out of range")
	}
	w, path, err := openWorkspace(root, path, strictRoot)
	if err != nil {
		return nil, err
	}
	defer w.Close()
	d, _, path, err := w.open(path, true)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	const batchSize = 128
	top := workspaceHeap{}
	truncated := false
	for {
		dirEntries, readErr := d.ReadDir(batchSize)
		if cap(top) == 0 && len(dirEntries) > 0 {
			if limit == 0 {
				return &WorkspaceListResult{top, true}, nil
			}
			// Avoid reserving the whole limit for a small directory; a full
			// batch may have more to follow, so keep the single large allocation.
			capacity := limit
			if len(dirEntries) < batchSize {
				capacity = min(len(dirEntries), limit)
			}
			top = make(workspaceHeap, 0, capacity)
		}
		for _, de := range dirEntries {
			name := de.Name()
			e := WorkspaceEntry{Name: name, Type: "other"}
			// Real directory entries cannot be symlinks (IsDir() is false for ModeSymlink)
			// and never carry Size/Version, so skip redundant fstatat syscalls (#31).
			if de.Type().IsDir() {
				e.Type = "directory"
			} else {
				_, fi, err := w.stat(filepath.Join(path, name))
				if err == nil {
					e.Type = kindOf(fi, true)
					if e.Type == "file" {
						sz := fi.Size()
						e.Size = &sz
						e.Version = versionOf(fi)
					}
				}
			}
			if len(top) < limit {
				heap.Push(&top, e)
			} else {
				truncated = true
				if entryBefore(e, top[0]) {
					top[0] = e
					heap.Fix(&top, 0)
				}
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return nil, mapOS(readErr)
		}
	}
	out := make([]WorkspaceEntry, len(top))
	for i := len(out) - 1; i >= 0; i-- {
		out[i] = heap.Pop(&top).(WorkspaceEntry)
	}
	return &WorkspaceListResult{out, truncated}, nil
}
