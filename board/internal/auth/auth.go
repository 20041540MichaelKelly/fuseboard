// Package auth decides who is asking and what they may do.
package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Role is what someone, or something, may do.
type Role string

// The roles. A viewer looks, an operator flips, an app listens and reports, a publisher sends new builds.
const (
	Viewer    Role = "viewer"
	Operator  Role = "operator"
	App       Role = "app"
	Publisher Role = "publisher"
)

// Can is something a role may be allowed to do.
type Can int

// The things there are to do.
const (
	Look Can = iota
	Flip
	Listen
	Publish
)

var allowed = map[Role]map[Can]bool{
	Viewer:    {Look: true},
	Operator:  {Look: true, Flip: true},
	App:       {Listen: true},
	Publisher: {Publish: true},
}

// Token is one line of the tokens file. Only the hash is kept, so the file cannot be used to sign in.
type Token struct {
	Name   string   `json:"name"`
	Role   Role     `json:"role"`
	Boards []string `json:"boards"`
	SHA256 string   `json:"sha256"`
}

// Who is a caller we recognise.
type Who struct {
	Name string
	Role Role
	tok  *Token
}

// May says whether this caller may do that to this board.
func (w Who) May(do Can, board string) bool {
	if w.tok == nil {
		return true // the board is open only on this machine, with no tokens set up
	}
	if !allowed[w.Role][do] {
		return false
	}
	for _, p := range w.tok.Boards {
		if ok, err := path.Match(p, board); err == nil && ok {
			return true
		}
	}
	return false
}

// ErrUnknown means nobody we know.
var ErrUnknown = errors.New("this needs a token")

// ErrElsewhere means a web page from somewhere else is trying to use a board that has no tokens.
var ErrElsewhere = errors.New("this board has no tokens, so it only answers this machine")

// fromHere keeps other websites away from a board with no tokens. Any page open in a browser on this machine can send
// requests to it, and a page can even point a name of its own at this machine so that it looks like the same site.
func fromHere(r *http.Request) bool {
	host := r.Host
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.ToLower(strings.TrimSuffix(strings.Trim(host, "[]"), "."))
	private := !strings.Contains(host, ".") || net.ParseIP(host) != nil
	for _, end := range []string{".localhost", ".local", ".internal"} { // names nobody can register
		private = private || strings.HasSuffix(host, end)
	}
	if !private {
		return false
	}
	switch r.Header.Get("Sec-Fetch-Site") {
	case "", "same-origin", "none":
	default:
		return false
	}
	from := r.Header.Get("Origin")
	if from == "" {
		return true
	}
	u, err := url.Parse(from)
	return err == nil && strings.EqualFold(u.Host, r.Host)
}

const (
	cookie  = "fuseboard"
	session = 12 * time.Hour
)

// Keeper checks callers against a tokens file, and picks up changes to it.
type Keeper struct {
	file string
	key  []byte
	now  func() time.Time

	mu     sync.Mutex
	loaded time.Time
	mod    time.Time
	tokens map[string]*Token
}

// New reads the tokens file. With no file the board is open to whoever can reach it.
func New(file, dir string) (*Keeper, error) {
	k := &Keeper{file: file, now: time.Now}
	if file == "" {
		return k, nil
	}
	key, err := secret(filepath.Join(dir, "session.key"))
	if err != nil {
		return nil, err
	}
	k.key = key
	return k, k.load()
}

func secret(file string) ([]byte, error) {
	if b, err := os.ReadFile(file); err == nil && len(b) == 32 {
		return b, nil
	}
	b := make([]byte, 32)
	_, _ = rand.Read(b) // crypto/rand.Read never returns an error
	return b, os.WriteFile(file, b, 0o600)
}

func (k *Keeper) load() error {
	st, err := os.Stat(k.file)
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(k.file)
	if err != nil {
		return err
	}
	var list []*Token
	if err := json.Unmarshal(raw, &list); err != nil {
		return fmt.Errorf("%s: %w", k.file, err)
	}
	tokens := map[string]*Token{}
	for _, t := range list {
		if t.Name == "" || allowed[t.Role] == nil || len(t.Boards) == 0 || len(t.SHA256) != 64 {
			return fmt.Errorf("%s: the entry for %q needs a name, a role, boards and a sha256", k.file, t.Name)
		}
		tokens[t.SHA256] = t
	}
	k.tokens, k.mod = tokens, st.ModTime()
	return nil
}

func (k *Keeper) find(hash string) *Token {
	k.mu.Lock()
	defer k.mu.Unlock()
	if now := k.now(); now.Sub(k.loaded) > 2*time.Second {
		k.loaded = now
		if st, err := os.Stat(k.file); err == nil && !st.ModTime().Equal(k.mod) {
			_ = k.load() // a half-edited file leaves the last good one in force
		}
	}
	return k.tokens[hash]
}

// Hash is how a token is written down.
func Hash(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

// Make returns a new token.
func Make() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return "fuse_" + base64.RawURLEncoding.EncodeToString(b)
}

// Check works out who sent a request.
func (k *Keeper) Check(r *http.Request) (Who, error) {
	if k.file == "" {
		if !fromHere(r) {
			return Who{}, ErrElsewhere
		}
		return Who{Name: "someone at this machine", Role: Operator}, nil
	}
	if t, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer "); ok {
		if tok := k.find(Hash(t)); tok != nil {
			return Who{Name: tok.Name, Role: tok.Role, tok: tok}, nil
		}
		return Who{}, ErrUnknown
	}
	c, err := r.Cookie(cookie)
	if err != nil {
		return Who{}, ErrUnknown
	}
	// A browser sends the cookie by itself, so a change also needs a header another site cannot add.
	if r.Method != http.MethodGet && r.Header.Get("X-Fuseboard") != "1" {
		return Who{}, ErrUnknown
	}
	body, mac, ok := strings.Cut(c.Value, ".")
	if !ok || !hmac.Equal([]byte(mac), []byte(k.sign(body))) {
		return Who{}, ErrUnknown
	}
	hash, until, _ := strings.Cut(body, "-")
	if end, err := strconv.ParseInt(until, 10, 64); err != nil || k.now().Unix() > end {
		return Who{}, ErrUnknown
	}
	if tok := k.find(hash); tok != nil { // taken out of the file means signed out at once
		return Who{Name: tok.Name, Role: tok.Role, tok: tok}, nil
	}
	return Who{}, ErrUnknown
}

func (k *Keeper) sign(s string) string {
	m := hmac.New(sha256.New, k.key)
	m.Write([]byte(s))
	return hex.EncodeToString(m.Sum(nil))
}

// SignIn swaps a person's token for a cookie that scripts cannot read.
func (k *Keeper) SignIn(w http.ResponseWriter, token string, secure bool) (Who, error) {
	tok := k.find(Hash(token))
	if tok == nil || !allowed[tok.Role][Look] {
		return Who{}, ErrUnknown
	}
	body := tok.SHA256 + "-" + strconv.FormatInt(k.now().Add(session).Unix(), 10)
	http.SetCookie(w, &http.Cookie{Name: cookie, Value: body + "." + k.sign(body), Path: "/", MaxAge: int(session.Seconds()), HttpOnly: true, Secure: secure, SameSite: http.SameSiteStrictMode})
	return Who{Name: tok.Name, Role: tok.Role, tok: tok}, nil
}

// SignOut forgets the cookie.
func (k *Keeper) SignOut(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{Name: cookie, Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteStrictMode})
}

// Open reports whether anybody at all is let in.
func (k *Keeper) Open() bool { return k.file == "" }
