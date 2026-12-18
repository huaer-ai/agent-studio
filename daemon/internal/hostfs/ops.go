package hostfs

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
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

// SearchResult matches Sidebar fs.search output shape, including incomplete/skippedDirs on partial errors (#10).
type SearchResult struct {
	Matches     []string `json:"matches"`
	Dirs        []string `json:"dirs"`
	Truncated   bool     `json:"truncated"`
	Incomplete  bool     `json:"incomplete,omitempty"`
	SkippedDirs int      `json:"skippedDirs,omitempty"`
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
	if !noClobber {
		return mapOS(os.Rename(from, to))
	}
	fromClean := filepath.Clean(from)
	toClean := filepath.Clean(to)
	if toClean == "/" {
		return fsErr("FS_ALREADY_EXISTS", "destination already exists")
	}
	oldParent, err := os.OpenFile(filepath.Dir(fromClean), os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return mapOS(err)
	}
	defer func() { _ = oldParent.Close() }()
	newParent, err := os.OpenFile(filepath.Dir(toClean), os.O_RDONLY|syscall.O_DIRECTORY, 0)
	if err != nil {
		return mapOS(err)
	}
	defer func() { _ = newParent.Close() }()
	err = renameatNoReplace(int(oldParent.Fd()), filepath.Base(fromClean), int(newParent.Fd()), filepath.Base(toClean))
	if errors.Is(err, syscall.EEXIST) {
		return fsErr("FS_ALREADY_EXISTS", "destination already exists")
	}
	return mapOS(err)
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
	incomplete := false
	skippedDirs := 0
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
			if dir == "" {
				return SearchResult{}, mapOS(rerr)
			}
			incomplete = true
			skippedDirs++
			continue
		}
		for _, item := range entries {
			visited++
			if visited > maxVisited {
				truncated = true
				return SearchResult{Matches: matches, Dirs: dirs, Truncated: truncated, Incomplete: incomplete, SkippedDirs: skippedDirs}, nil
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
					return SearchResult{Matches: matches, Dirs: dirs, Truncated: truncated, Incomplete: incomplete, SkippedDirs: skippedDirs}, nil
				}
			}
			if item.IsDir() {
				queue = append(queue, rel)
			}
		}
	}
	return SearchResult{Matches: matches, Dirs: dirs, Truncated: truncated, Incomplete: incomplete, SkippedDirs: skippedDirs}, nil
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
