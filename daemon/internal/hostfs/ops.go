package hostfs

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
)

// BrowseResult matches Agent Studio host.browse response.
type BrowseResult struct {
	Path      string   `json:"path"`
	Home      string   `json:"home"`
	Parent    *string  `json:"parent"`
	Entries   []string `json:"entries"`
	Truncated bool     `json:"truncated"`
}

// ResourcesResult matches Agent Studio host.resources headroom probe.
type ResourcesResult struct {
	Cores             *int     `json:"cores"`
	Load1             *float64 `json:"load1"`
	MemoryTotalKB     *int64   `json:"memory_total_kb"`
	MemoryAvailableKB *int64   `json:"memory_available_kb"`
	DiskFreeKB        *int64   `json:"disk_free_kb"`
}

// SearchResult matches Sidebar fs.search output shape.
type SearchResult struct {
	Matches   []string `json:"matches"`
	Dirs      []string `json:"dirs"`
	Truncated bool     `json:"truncated"`
}

func Mkdir(path string, exclusive bool) error {
	if exclusive {
		return mapOS(os.Mkdir(path, 0o755))
	}
	return mapOS(os.MkdirAll(path, 0o755))
}

func RemovePath(path string, recursive bool) error {
	if recursive {
		return mapOS(os.RemoveAll(path))
	}
	return mapOS(os.Remove(path))
}

func RenamePath(from, to string, noClobber bool) error {
	if noClobber {
		if _, err := os.Lstat(to); err == nil {
			return fsErr("FS_ALREADY_EXISTS", "destination already exists")
		}
	}
	return mapOS(os.Rename(from, to))
}

// Browse lists immediate sub-directories of path (defaulting to $HOME), matching host.browse.
func Browse(path string, hidden bool) (BrowseResult, error) {
	home, _ := os.UserHomeDir()
	target := path
	if target == "" {
		target = home
	}
	if target == "" {
		target = "/"
	}
	real, err := filepath.EvalSymlinks(target)
	if err != nil {
		return BrowseResult{}, mapOS(err)
	}
	fi, err := os.Stat(real)
	if err != nil {
		return BrowseResult{}, mapOS(err)
	}
	if !fi.IsDir() {
		return BrowseResult{}, fsErr("not-a-directory", real)
	}
	items, err := os.ReadDir(real)
	if err != nil {
		return BrowseResult{}, mapOS(err)
	}
	dirs := make([]string, 0, len(items))
	for _, item := range items {
		name := item.Name()
		if !hidden && strings.HasPrefix(name, ".") {
			continue
		}
		if st, serr := os.Stat(filepath.Join(real, name)); serr == nil && st.IsDir() {
			dirs = append(dirs, name)
		}
	}
	sort.Strings(dirs)
	truncated := len(dirs) > MaxBrowseEntries
	if truncated {
		dirs = dirs[:MaxBrowseEntries]
	}
	var parent *string
	if real != "/" {
		p := filepath.Dir(real)
		parent = &p
	}
	return BrowseResult{Path: real, Home: home, Parent: parent, Entries: dirs, Truncated: truncated}, nil
}

// Resources reads Linux host CPU, load, memory, and disk headroom for host.select ranking.
func Resources() ResourcesResult {
	cores := runtime.NumCPU()
	res := ResourcesResult{Cores: &cores}
	if raw, err := os.ReadFile("/proc/loadavg"); err == nil {
		if fields := strings.Fields(string(raw)); len(fields) > 0 {
			if v, perr := strconv.ParseFloat(fields[0], 64); perr == nil {
				res.Load1 = &v
			}
		}
	}
	if raw, err := os.ReadFile("/proc/meminfo"); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 2 {
				continue
			}
			v, perr := strconv.ParseInt(fields[1], 10, 64)
			if perr != nil {
				continue
			}
			switch fields[0] {
			case "MemTotal:":
				res.MemoryTotalKB = &v
			case "MemAvailable:":
				res.MemoryAvailableKB = &v
			}
		}
	}
	home, _ := os.UserHomeDir()
	if home == "" {
		home = "/"
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(home, &st); err == nil {
		freeKB := int64(st.Bavail) * int64(st.Bsize) / 1024
		res.DiskFreeKB = &freeKB
	}
	return res
}

// SearchNames walks root breadth-first matching names (or paths when query contains '/') with regex excludes.
func SearchNames(root, query string, excludeNames, excludePaths []string, maxMatches, maxVisited int) (SearchResult, error) {
	if maxMatches <= 0 || maxMatches > 500 {
		maxMatches = 200
	}
	if maxVisited <= 0 || maxVisited > 200000 {
		maxVisited = 100000
	}
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		return SearchResult{}, mapOS(err)
	}
	q := strings.ToLower(query)
	byPath := strings.Contains(q, "/")
	nameRes := compileRegexes(excludeNames)
	pathRes := compileRegexes(excludePaths)

	matches := make([]string, 0, 32)
	dirs := make([]string, 0, 16)
	visited := 0
	truncated := false
	queue := []string{""}

	for len(queue) > 0 {
		dir := queue[0]
		queue = queue[1:]
		fullDir := rootReal
		if dir != "" {
			fullDir = filepath.Join(rootReal, dir)
		}
		entries, rerr := os.ReadDir(fullDir)
		if rerr != nil {
			continue
		}
		for _, item := range entries {
			visited++
			if visited > maxVisited {
				truncated = true
				return SearchResult{Matches: matches, Dirs: dirs, Truncated: truncated}, nil
			}
			name := item.Name()
			rel := name
			if dir != "" {
				rel = dir + "/" + name
			}
			if matchesAny(nameRes, name) || matchesAny(pathRes, rel) {
				continue
			}
			hay := name
			if byPath {
				hay = rel
			}
			if q == "" || strings.Contains(strings.ToLower(hay), q) {
				matches = append(matches, rel)
				if item.IsDir() {
					dirs = append(dirs, rel)
				}
				if len(matches) >= maxMatches {
					truncated = true
					return SearchResult{Matches: matches, Dirs: dirs, Truncated: truncated}, nil
				}
			}
			if item.IsDir() {
				queue = append(queue, rel)
			}
		}
	}
	return SearchResult{Matches: matches, Dirs: dirs, Truncated: truncated}, nil
}

func compileRegexes(sources []string) []*regexp.Regexp {
	out := make([]*regexp.Regexp, 0, len(sources))
	for _, s := range sources {
		if re, err := regexp.Compile(s); err == nil {
			out = append(out, re)
		}
	}
	return out
}

func matchesAny(res []*regexp.Regexp, s string) bool {
	for _, re := range res {
		if re.MatchString(s) {
			return true
		}
	}
	return false
}

// UploadManager manages zero-Node streaming atomic uploads to the host filesystem (Q4=B).
type UploadManager struct {
	mu      sync.Mutex
	uploads map[string]*activeUpload
}

type activeUpload struct {
	file      *os.File
	tmpPath   string
	dstPath   string
	size      int64
	written   int64
	overwrite bool
}

func NewUploadManager() *UploadManager {
	return &UploadManager{uploads: make(map[string]*activeUpload)}
}

func isInside(rootReal, p string) bool {
	return p == rootReal || strings.HasPrefix(p, rootReal+string(filepath.Separator))
}

// Begin validates destination containment & overwrite rules and opens a private temp file.
func (u *UploadManager) Begin(root, dir, name string, size, maxBytes int64, overwrite bool) (string, error) {
	if size < 0 || (maxBytes > 0 && size > maxBytes) {
		return "", fsErr("file-too-large", "upload exceeds size limit")
	}
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, "/\x00\r\n") {
		return "", fsErr("invalid-name", "invalid file name")
	}
	rootReal, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", mapOS(err)
	}
	parentJoin := rootReal
	if dir != "" {
		parentJoin = filepath.Join(rootReal, dir)
	}
	parentReal, err := filepath.EvalSymlinks(parentJoin)
	if err != nil {
		return "", mapOS(err)
	}
	if !isInside(rootReal, parentReal) {
		return "", fsErr("outside-workspace", "upload target leaves workspace")
	}
	dst := filepath.Join(parentReal, name)
	if fi, serr := os.Lstat(dst); serr == nil {
		if !overwrite {
			return "", fsErr("already-exists", "file already exists")
		}
		if fi.IsDir() {
			return "", fsErr("is-directory", "destination is a directory")
		}
	}
	tmp, err := os.CreateTemp(parentReal, ".as-upload-*")
	if err != nil {
		return "", mapOS(err)
	}
	var idBytes [12]byte
	_, _ = rand.Read(idBytes[:])
	id := hex.EncodeToString(idBytes[:])
	u.mu.Lock()
	u.uploads[id] = &activeUpload{file: tmp, tmpPath: tmp.Name(), dstPath: dst, size: size, overwrite: overwrite}
	u.mu.Unlock()
	return id, nil
}

// WriteChunk appends base64 bytes at the expected sequential offset.
func (u *UploadManager) WriteChunk(id string, offset int64, b64 string) (int64, error) {
	u.mu.Lock()
	up := u.uploads[id]
	u.mu.Unlock()
	if up == nil {
		return 0, fsErr("upload-not-found", "upload session not found")
	}
	if offset != up.written {
		return 0, fsErr("upload-out-of-order", "chunk offset mismatch")
	}
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return 0, fsErr("invalid-chunk", "invalid base64 chunk")
	}
	if up.written+int64(len(raw)) > up.size {
		return 0, fsErr("size-mismatch", "more data than announced")
	}
	if _, err := up.file.Write(raw); err != nil {
		return 0, mapOS(err)
	}
	up.written += int64(len(raw))
	return up.written, nil
}

// Commit verifies byte count, fsyncs, and atomically renames the uploaded file into place.
func (u *UploadManager) Commit(id string) (int64, error) {
	u.mu.Lock()
	up := u.uploads[id]
	delete(u.uploads, id)
	u.mu.Unlock()
	if up == nil {
		return 0, fsErr("upload-not-found", "upload session not found")
	}
	cleanup := func() {
		_ = up.file.Close()
		_ = os.Remove(up.tmpPath)
	}
	if up.written != up.size {
		cleanup()
		return 0, fsErr("size-mismatch", "incomplete upload")
	}
	if !up.overwrite {
		if _, err := os.Lstat(up.dstPath); err == nil {
			cleanup()
			return 0, fsErr("already-exists", "file already exists")
		}
	}
	if err := up.file.Chmod(0o644); err != nil {
		cleanup()
		return 0, mapOS(err)
	}
	if err := up.file.Sync(); err != nil {
		cleanup()
		return 0, mapOS(err)
	}
	if err := up.file.Close(); err != nil {
		_ = os.Remove(up.tmpPath)
		return 0, mapOS(err)
	}
	if err := os.Rename(up.tmpPath, up.dstPath); err != nil {
		_ = os.Remove(up.tmpPath)
		return 0, mapOS(err)
	}
	return up.written, nil
}

// Abort closes and deletes an in-flight upload's temporary file.
func (u *UploadManager) Abort(id string) {
	u.mu.Lock()
	up := u.uploads[id]
	delete(u.uploads, id)
	u.mu.Unlock()
	if up != nil {
		_ = up.file.Close()
		_ = os.Remove(up.tmpPath)
	}
}

var _ = errors.New
