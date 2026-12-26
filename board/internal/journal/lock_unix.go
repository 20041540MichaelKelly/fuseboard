//go:build unix

package journal

import (
	"os"
	"syscall"
)

// Two boards writing one journal would tangle it, so the second is turned away.
func lock(f *os.File) error { return syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) }
