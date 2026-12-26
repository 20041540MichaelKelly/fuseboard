// Package journal keeps the board's memory: one line per event, in order, never edited.
// Each line carries the hash of the one before it, so a changed or missing line shows.
package journal

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Kind says what happened.
type Kind string

// The kinds of event a board records.
const (
	Switch   Kind = "switch"   // a person flipped something
	Trip     Kind = "trip"     // code crashed and the app switched it off
	Rest     Kind = "rest"     // an outside service stopped answering
	Wake     Kind = "wake"     // and started again
	Manifest Kind = "manifest" // a new build said what it contains
)

// Entry is one event.
type Entry struct {
	Seq   uint64    `json:"seq"`
	At    time.Time `json:"at"`
	Board string    `json:"board"`
	Kind  Kind      `json:"kind"`
	ID    string    `json:"id,omitempty"`
	On    bool      `json:"on"`
	Who   string    `json:"who,omitempty"`
	Why   string    `json:"why,omitempty"`
	Prev  string    `json:"prev"`
	Hash  string    `json:"hash"`
}

func (e Entry) sum() string {
	e.Hash = ""
	b, _ := json.Marshal(e) // an Entry holds nothing that can fail to encode
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// ErrBroken means the file has been altered since it was written.
var ErrBroken = errors.New("the journal has been altered")

// Journal is an open journal file. It is safe for concurrent use.
type Journal struct {
	mu   sync.Mutex
	f    *os.File
	last Entry
	fail error
	now  func() time.Time
}

// Open replays the journal in dir through each, then readies it for more.
// A last line cut short by a crash is dropped; anything else out of place is an error.
func Open(dir string, each func(Entry)) (*Journal, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, "journal.jsonl"), os.O_RDWR|os.O_CREATE, 0o640)
	if err != nil {
		return nil, err
	}
	if err := lock(f); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("another board is already using %s: %w", dir, err)
	}
	last, good, err := replay(f, each)
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if err := f.Truncate(good); err != nil {
		_ = f.Close()
		return nil, err
	}
	if _, err := f.Seek(good, io.SeekStart); err != nil {
		_ = f.Close()
		return nil, err
	}
	return &Journal{f: f, last: last, now: time.Now}, nil
}

// Verify reads a journal from start to end and reports how many entries it holds.
func Verify(path string) (uint64, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer func() { _ = f.Close() }()
	last, _, err := replay(f, func(Entry) {})
	return last.Seq, err
}

func replay(r io.Reader, each func(Entry)) (last Entry, good int64, err error) {
	in := bufio.NewReaderSize(r, 1<<16)
	for {
		line, err := in.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			return last, good, nil // whatever is left has no newline, so it was never finished
		}
		if err != nil {
			return last, good, err
		}
		var e Entry
		if err := json.Unmarshal(bytes.TrimSpace(line), &e); err != nil {
			return last, good, fmt.Errorf("%w: line after entry %d can't be read", ErrBroken, last.Seq)
		}
		if e.Seq != last.Seq+1 || e.Prev != last.Hash || e.Hash != e.sum() {
			return last, good, fmt.Errorf("%w: entry %d does not follow entry %d", ErrBroken, e.Seq, last.Seq)
		}
		last = e
		good += int64(len(line))
		each(e)
	}
}

// Append records an event and returns once it is safely on disk.
func (j *Journal) Append(e Entry) (Entry, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.fail != nil {
		return Entry{}, j.fail
	}
	e.Seq, e.At, e.Prev = j.last.Seq+1, j.now().UTC().Round(time.Millisecond), j.last.Hash
	e.Hash = e.sum()
	b, err := json.Marshal(e)
	if err != nil {
		return Entry{}, err
	}
	if _, err := j.f.Write(append(b, '\n')); err != nil {
		// Half a line may be on disk. Writing more after it would break the chain, so stop here.
		j.fail = fmt.Errorf("the journal could not be written: %w", err)
		return Entry{}, j.fail
	}
	if err := j.f.Sync(); err != nil {
		j.fail = fmt.Errorf("the journal could not be saved: %w", err)
		return Entry{}, j.fail
	}
	j.last = e
	return e, nil
}

// Healthy reports whether the journal can still be written.
func (j *Journal) Healthy() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.fail
}

// Close releases the file.
func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.fail = errors.New("the journal is closed")
	return j.f.Close()
}
