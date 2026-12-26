// Package state works out how every board stands, and tells whoever is listening when one changes.
package state

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/20041540MichaelKelly/fuseboard/board/internal/journal"
)

// Remembered is how many events each board keeps to hand. The journal has them all.
const Remembered = 1000

// An app that is resting a service says so again each time it tries, at most five minutes apart.
const restExpires = 11 * time.Minute

// Errors a caller can act on.
var (
	ErrNoBoard   = errors.New("there is no such board")
	ErrNoSwitch  = errors.New("there is no such switch on this board")
	ErrFixed     = errors.New("this one is fixed in place")
	ErrNeedsWhy  = errors.New("this one matters enough that you have to say why")
	ErrBadBoard  = errors.New("a board's name looks like shop/production")
	ErrBadBuild  = errors.New("that isn't a board file")
	ErrBadReport = errors.New("that report doesn't make sense")
)

var named = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}/[a-z0-9][a-z0-9._-]{0,62}$`)

// Fuse is the little the board itself needs to know about a switch. The rest it passes along untouched.
type Fuse struct {
	ID       string   `json:"id"`
	Label    string   `json:"label"`
	Name     string   `json:"name"`
	Locked   *string  `json:"locked"`
	Critical bool     `json:"critical"`
	Needs    []string `json:"needs"`
}

// State is what an app is told.
type State struct {
	Rev     uint64            `json:"rev"`
	Off     []string          `json:"off"`
	Tripped map[string]string `json:"tripped"`
}

// Resting is an outside service that has stopped answering.
type Resting struct {
	Since   time.Time `json:"since"`
	Message string    `json:"message"`
}

type board struct {
	rev      uint64
	off      map[string]bool
	tripped  map[string]string
	resting  map[string]Resting
	copies   map[string]map[string]time.Time // service -> copy of the app -> last heard
	digest   string
	manifest json.RawMessage
	fuses    map[string]Fuse
	history  []journal.Entry
	watchers map[chan struct{}]bool // true for a running app, false for a person with the page open
}

// Boards holds every board. It is safe for concurrent use.
type Boards struct {
	mu     sync.RWMutex
	all    map[string]*board
	dir    string
	log    *journal.Journal
	notify func(journal.Entry, Fuse)
	now    func() time.Time
}

// Open replays what is in dir. notify is called, without holding anything up, after each new event.
func Open(dir string, notify func(journal.Entry, Fuse)) (*Boards, error) {
	b := &Boards{all: map[string]*board{}, dir: dir, notify: notify, now: time.Now}
	j, err := journal.Open(dir, b.take)
	if err != nil {
		return nil, err
	}
	b.log = j
	for name, x := range b.all {
		if x.digest == "" {
			continue
		}
		raw, err := os.ReadFile(b.path(x.digest))
		if err != nil {
			_ = j.Close()
			return nil, fmt.Errorf("the build last sent to %s is missing: %w", name, err)
		}
		if err := x.load(raw); err != nil {
			_ = j.Close()
			return nil, fmt.Errorf("the build last sent to %s: %w", name, err)
		}
	}
	return b, nil
}

func (b *Boards) path(digest string) string { return filepath.Join(b.dir, "builds", digest+".json") }

func (x *board) load(raw []byte) error {
	var m struct {
		Version int    `json:"version"`
		Fuses   []Fuse `json:"fuses"`
	}
	if err := json.Unmarshal(raw, &m); err != nil || m.Version != 1 || m.Fuses == nil {
		return ErrBadBuild
	}
	fuses := make(map[string]Fuse, len(m.Fuses))
	for _, f := range m.Fuses {
		if f.ID == "" {
			return ErrBadBuild
		}
		fuses[f.ID] = f
	}
	x.manifest, x.fuses = raw, fuses
	return nil
}

// take applies one event. It is the only place a board changes, both now and when replaying.
func (b *Boards) take(e journal.Entry) {
	x := b.all[e.Board]
	if x == nil {
		x = &board{off: map[string]bool{}, tripped: map[string]string{}, resting: map[string]Resting{}, copies: map[string]map[string]time.Time{}, fuses: map[string]Fuse{}, watchers: map[chan struct{}]bool{}}
		b.all[e.Board] = x
	}
	x.rev = e.Seq
	switch e.Kind {
	case journal.Switch:
		delete(x.tripped, e.ID)
		delete(x.off, e.ID)
		if !e.On {
			x.off[e.ID] = true
		}
	case journal.Trip:
		x.tripped[e.ID] = e.Why
	case journal.Rest:
		x.resting[e.ID] = Resting{Since: e.At, Message: e.Why}
	case journal.Wake:
		delete(x.resting, e.ID)
		delete(x.copies, e.ID)
	case journal.Manifest:
		x.digest = e.ID
	}
	x.history = append(x.history, e)
	if len(x.history) > Remembered {
		x.history = slices.Clone(x.history[len(x.history)-Remembered:])
	}
}

// record writes an event down, applies it and wakes the listeners. The caller holds the lock.
func (b *Boards) record(e journal.Entry) error {
	done, err := b.log.Append(e)
	if err != nil {
		return err
	}
	b.take(done)
	x := b.all[e.Board]
	for w := range x.watchers {
		select {
		case w <- struct{}{}:
		default: // it already knows there is news
		}
	}
	if b.notify != nil {
		b.notify(done, x.fuses[e.ID])
	}
	return nil
}

func (b *Boards) find(name, id string) (*board, Fuse, error) {
	x := b.all[name]
	if x == nil {
		return nil, Fuse{}, ErrNoBoard
	}
	f, ok := x.fuses[id]
	if !ok {
		return x, Fuse{}, ErrNoSwitch
	}
	return x, f, nil
}

// Switch flips something because a person asked.
func (b *Boards) Switch(name, id string, on bool, who, why string) (State, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	x, f, err := b.find(name, id)
	switch {
	case err != nil:
		return State{}, err
	case f.Locked != nil:
		return State{}, fmt.Errorf("%w: it %s", ErrFixed, *f.Locked)
	case f.Critical && !on && why == "":
		return State{}, ErrNeedsWhy
	}
	_, tripped := x.tripped[id]
	if x.off[id] != on && !tripped {
		return x.state(), nil // it is already that way
	}
	if err := b.record(journal.Entry{Board: name, Kind: journal.Switch, ID: id, On: on, Who: who, Why: why}); err != nil {
		return State{}, err
	}
	return x.state(), nil
}

// Report takes word from a running app. It returns the first revision that has taken the news in, so the app
// knows from when on the board is the one to decide.
func (b *Boards) Report(name, id string, kind journal.Kind, message, from string) (uint64, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	x, f, err := b.find(name, id)
	if err != nil {
		return 0, err
	}
	if f.Locked != nil {
		return 0, ErrFixed
	}
	e := journal.Entry{Board: name, Kind: kind, ID: id, Who: from, Why: message}
	switch kind {
	case journal.Trip:
		if _, already := x.tripped[id]; already || x.off[id] {
			return x.rev, nil
		}
	case journal.Rest:
		if x.copies[id] == nil {
			x.copies[id] = map[string]time.Time{}
		}
		x.copies[id][from] = b.now()
		if _, already := x.resting[id]; already {
			return x.rev, nil
		}
	case journal.Wake:
		delete(x.copies[id], from)
		if _, was := x.resting[id]; !was || len(x.copies[id]) > 0 {
			return x.rev, nil
		}
		e.On = true
	default:
		return 0, fmt.Errorf("%w: %q isn't something an app can report", ErrBadReport, kind)
	}
	if err := b.record(e); err != nil {
		return 0, err
	}
	return x.rev, nil
}

// Tidy forgets services that were resting in copies of the app that have since gone.
func (b *Boards) Tidy() {
	b.mu.Lock()
	defer b.mu.Unlock()
	for name, x := range b.all {
		for id, r := range x.resting {
			for from, heard := range x.copies[id] {
				if b.now().Sub(heard) > restExpires {
					delete(x.copies[id], from)
				}
			}
			if len(x.copies[id]) == 0 && b.now().Sub(r.Since) > restExpires {
				_ = b.record(journal.Entry{Board: name, Kind: journal.Wake, ID: id, On: true, Who: "the board", Why: "nobody has mentioned it for a while"})
			}
		}
	}
}

// Publish takes a new build's list of switches.
func (b *Boards) Publish(name string, raw []byte, who string) error {
	if !named.MatchString(name) {
		return ErrBadBoard
	}
	var probe board
	if err := probe.load(raw); err != nil {
		return err
	}
	h := sha256.Sum256(raw)
	digest := hex.EncodeToString(h[:])
	b.mu.Lock()
	defer b.mu.Unlock()
	if x := b.all[name]; x != nil && x.digest == digest {
		return nil
	}
	if err := writeOnce(b.path(digest), raw); err != nil {
		return err
	}
	if err := b.record(journal.Entry{Board: name, Kind: journal.Manifest, ID: digest, On: true, Who: who}); err != nil {
		return err
	}
	return b.all[name].load(raw)
}

func writeOnce(path string, raw []byte) error {
	if _, err := os.Stat(path); err == nil {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), "new-*")
	if err != nil {
		return err
	}
	_, err = f.Write(raw)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		_ = os.Remove(f.Name())
		return err
	}
	return os.Rename(f.Name(), path)
}

func (x *board) state() State {
	return State{Rev: x.rev, Off: append([]string{}, slices.Sorted(maps.Keys(x.off))...), Tripped: maps.Clone(x.tripped)}
}

// State says how a board stands.
func (b *Boards) State(name string) (State, error) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	x := b.all[name]
	if x == nil {
		return State{}, ErrNoBoard
	}
	return x.state(), nil
}

// View is everything a person looking at a board needs.
type View struct {
	State
	Resting   map[string]Resting `json:"resting"`
	Listening int                `json:"listening"`
	Build     json.RawMessage    `json:"build"`
	History   []journal.Entry    `json:"history"`
}

// Look returns a board with its latest events, newest first.
func (b *Boards) Look(name string, events int) (View, error) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	x := b.all[name]
	if x == nil {
		return View{}, ErrNoBoard
	}
	h := slices.Clone(x.history[max(0, len(x.history)-events):])
	slices.Reverse(h)
	return View{State: x.state(), Resting: maps.Clone(x.resting), Listening: x.apps(), Build: x.manifest, History: h}, nil
}

// apps counts the copies of the app on the line, leaving out people with the page open.
func (x *board) apps() int {
	n := 0
	for _, app := range x.watchers {
		if app {
			n++
		}
	}
	return n
}

// Summary is one line in a list of boards.
type Summary struct {
	Name      string `json:"name"`
	Switches  int    `json:"switches"`
	Off       int    `json:"off"`
	Tripped   int    `json:"tripped"`
	Resting   int    `json:"resting"`
	Listening int    `json:"listening"`
}

// List names every board.
func (b *Boards) List() []Summary {
	b.mu.RLock()
	defer b.mu.RUnlock()
	out := []Summary{}
	for _, name := range slices.Sorted(maps.Keys(b.all)) {
		x := b.all[name]
		// Settings are kept for parts that are not in the current build, in case they come back. Nobody can see those, so they don't count.
		s := Summary{Name: name, Switches: len(x.fuses), Listening: x.apps()}
		for id := range x.fuses {
			if x.off[id] {
				s.Off++
			}
			if _, ok := x.tripped[id]; ok {
				s.Tripped++
			}
			if _, ok := x.resting[id]; ok {
				s.Resting++
			}
		}
		out = append(out, s)
	}
	return out
}

// Watch returns a channel that has something in it whenever the board has changed. app says whether it is a running
// app that wants to know, rather than a person with the page open. Call stop when done.
func (b *Boards) Watch(name string, app bool) (news <-chan struct{}, stop func(), err error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	x := b.all[name]
	if x == nil {
		return nil, nil, ErrNoBoard
	}
	w := make(chan struct{}, 1)
	x.watchers[w] = app
	return w, func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		delete(x.watchers, w)
	}, nil
}

// Healthy reports whether changes can still be saved.
func (b *Boards) Healthy() error { return b.log.Healthy() }

// Close saves and releases everything.
func (b *Boards) Close() error { return b.log.Close() }
