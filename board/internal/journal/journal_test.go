package journal

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func write(t *testing.T, dir string, n int) {
	t.Helper()
	j, err := Open(dir, func(Entry) {})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = j.Close() }()
	for range n {
		if _, err := j.Append(Entry{Board: "shop/production", Kind: Switch, ID: "reviews", Who: "Una"}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestReplayGivesBackWhatWasWritten(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, 3)
	write(t, dir, 2)
	var seen []uint64
	j, err := Open(dir, func(e Entry) { seen = append(seen, e.Seq) })
	if err != nil {
		t.Fatal(err)
	}
	_ = j.Close()
	if len(seen) != 5 || seen[4] != 5 {
		t.Fatalf("replayed %v", seen)
	}
}

func TestACrashHalfwayThroughALineLosesOnlyThatLine(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, 3)
	path := filepath.Join(dir, "journal.jsonl")
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"seq":4,"at":"2026-`)
	_ = f.Close()
	write(t, dir, 1)
	if n, err := Verify(path); n != 4 || err != nil {
		t.Fatalf("got %d entries, %v", n, err)
	}
}

func TestAnyAlterationShows(t *testing.T) {
	for name, change := range map[string]func([]string) []string{
		"a changed word":    func(l []string) []string { l[1] = strings.Replace(l[1], "Una", "Sam", 1); return l },
		"a missing line":    func(l []string) []string { return append(l[:1:1], l[2:]...) },
		"lines swapped":     func(l []string) []string { l[1], l[2] = l[2], l[1]; return l },
		"something made up": func(l []string) []string { l[2] = `{"seq":3}`; return l },
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			write(t, dir, 4)
			path := filepath.Join(dir, "journal.jsonl")
			raw, _ := os.ReadFile(path)
			lines := change(strings.SplitAfter(strings.TrimSuffix(string(raw), "\n"), "\n"))
			_ = os.WriteFile(path, []byte(strings.Join(lines, "")+"\n"), 0o600)
			if _, err := Verify(path); !errors.Is(err, ErrBroken) {
				t.Fatalf("got %v", err)
			}
			if _, err := Open(dir, func(Entry) {}); !errors.Is(err, ErrBroken) {
				t.Fatalf("it opened anyway: %v", err)
			}
		})
	}
}

func TestTwoBoardsCannotShareAJournal(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("there is no lock on Windows")
	}
	dir := t.TempDir()
	j, err := Open(dir, func(Entry) {})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = j.Close() }()
	if _, err := Open(dir, func(Entry) {}); err == nil {
		t.Fatal("a second one opened it")
	}
}

func TestManyAtOnceStayInOrder(t *testing.T) {
	dir := t.TempDir()
	j, err := Open(dir, func(Entry) {})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 50 {
		wg.Go(func() { _, _ = j.Append(Entry{Board: "a/b", Kind: Switch, ID: "x"}) })
	}
	wg.Wait()
	_ = j.Close()
	if n, err := Verify(filepath.Join(dir, "journal.jsonl")); n != 50 || err != nil {
		t.Fatalf("%d, %v", n, err)
	}
}
