package runner

import (
	"errors"
	"time"
)

const (
	defaultMaxTerminalRuns = 256
	defaultTerminalTTL     = 30 * time.Minute
	maxEvictedRunIDs       = 4096
)

// ErrRunReplayExpired indicates a run existed previously, reached a terminal state,
// and has since been evicted from the bounded terminal replay cache (#8).
var ErrRunReplayExpired = errors.New("run-replay-expired")

type terminalRunEntry struct {
	run        *ManagedProcess
	finishedAt time.Time
}

type terminalReplayCache struct {
	terminalRuns    map[string]*terminalRunEntry
	terminalOrder   []string
	evictedRuns     map[string]struct{}
	evictedOrder    []string
	maxTerminalRuns int
	terminalTTL     time.Duration
	ttlConfigured   bool
}

// WithTerminalRetention configures the bounded terminal replay cache size and TTL (<=0 disables TTL expiry).
func (s *Supervisor) WithTerminalRetention(maxCount int, ttl time.Duration) *Supervisor {
	s.mu.Lock()
	defer s.mu.Unlock()
	if maxCount > 0 {
		s.maxTerminalRuns = maxCount
	}
	s.terminalTTL = ttl
	s.ttlConfigured = true
	s.pruneTerminalLocked(time.Now())
	return s
}

func (s *Supervisor) terminalLimitLocked() int {
	if s.maxTerminalRuns > 0 {
		return s.maxTerminalRuns
	}
	return defaultMaxTerminalRuns
}

func (s *Supervisor) terminalTTLLocked() time.Duration {
	if s.ttlConfigured {
		return s.terminalTTL
	}
	return defaultTerminalTTL
}

func (s *Supervisor) recordEvictedLocked(runID string) {
	if runID == "" {
		return
	}
	if s.evictedRuns == nil {
		s.evictedRuns = make(map[string]struct{})
	}
	if _, exists := s.evictedRuns[runID]; exists {
		return
	}
	if len(s.evictedOrder) >= maxEvictedRunIDs {
		drop := s.evictedOrder[0]
		s.evictedOrder = s.evictedOrder[1:]
		delete(s.evictedRuns, drop)
	}
	s.evictedOrder = append(s.evictedOrder, runID)
	s.evictedRuns[runID] = struct{}{}
}

func (s *Supervisor) pruneTerminalLocked(now time.Time) {
	ttl := s.terminalTTLLocked()
	if ttl > 0 && len(s.terminalOrder) > 0 {
		keep := s.terminalOrder[:0]
		for _, id := range s.terminalOrder {
			entry := s.terminalRuns[id]
			if entry == nil {
				continue
			}
			if now.Sub(entry.finishedAt) > ttl {
				delete(s.terminalRuns, id)
				s.recordEvictedLocked(id)
				continue
			}
			keep = append(keep, id)
		}
		s.terminalOrder = keep
	}
	limit := s.terminalLimitLocked()
	for len(s.terminalOrder) > limit {
		evict := s.terminalOrder[0]
		s.terminalOrder = s.terminalOrder[1:]
		if _, ok := s.terminalRuns[evict]; ok {
			delete(s.terminalRuns, evict)
			s.recordEvictedLocked(evict)
		}
	}
}

// archiveTerminalRun moves a normally finished run out of active s.runs into the bounded
// terminal replay cache (never called while holding run.mu; preserves s.mu -> run.mu order).
func (s *Supervisor) archiveTerminalRun(run *ManagedProcess) {
	if run == nil {
		return
	}
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.runs[run.id] != run {
		return
	}
	delete(s.runs, run.id)
	if s.terminalRuns == nil {
		s.terminalRuns = make(map[string]*terminalRunEntry)
	}
	if _, exists := s.terminalRuns[run.id]; !exists {
		s.terminalOrder = append(s.terminalOrder, run.id)
	}
	s.terminalRuns[run.id] = &terminalRunEntry{run: run, finishedAt: now}
	s.pruneTerminalLocked(now)
}

func (s *Supervisor) lookupRunLocked(runID string) (run *ManagedProcess, replayOnly bool, evicted bool) {
	s.pruneTerminalLocked(time.Now())
	if r := s.runs[runID]; r != nil {
		return r, false, false
	}
	if entry := s.terminalRuns[runID]; entry != nil {
		return entry.run, true, false
	}
	if r := s.abortedRuns[runID]; r != nil {
		return r, true, false
	}
	if _, wasEvicted := s.evictedRuns[runID]; wasEvicted {
		return nil, false, true
	}
	return nil, false, false
}

// RetainedCounts reports current active, bounded terminal, and aborted run counts (for tests/metrics).
func (s *Supervisor) RetainedCounts() (active int, terminal int, aborted int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneTerminalLocked(time.Now())
	return len(s.runs), len(s.terminalRuns), len(s.abortedRuns)
}
