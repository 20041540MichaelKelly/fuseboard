package server_test

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/20041540MichaelKelly/fuseboard/board/internal/auth"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/journal"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/server"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/state"
)

const build = `{"version":1,"app":{"name":"shop"},"fuses":[
 {"id":"reviews","name":"Reviews","label":"Reviews","needs":[],"locked":null},
 {"id":"checkout","name":"Checkout","label":"Checkout","needs":[],"locked":null,"critical":true},
 {"id":"database","name":"Database","label":"Database","needs":[],"locked":"holds your data"},
 {"id":"214","name":"Delivery day","label":"#214","needs":[],"locked":null}]}`

type rig struct {
	t      *testing.T
	url    string
	dir    string
	tokens map[string]string
	mu     sync.Mutex
	told   []string
	stop   func()
}

func start(t *testing.T, dir string) *rig {
	t.Helper()
	r := &rig{t: t, dir: dir, tokens: map[string]string{}}
	list := []auth.Token{}
	for name, role := range map[string]auth.Role{"Una": auth.Operator, "Vic": auth.Viewer, "app": auth.App, "ci": auth.Publisher} {
		tok := "tok-" + name
		r.tokens[name] = tok
		list = append(list, auth.Token{Name: name, Role: role, Boards: []string{"shop/*"}, SHA256: auth.Hash(tok)})
	}
	raw, _ := json.Marshal(list)
	file := filepath.Join(dir, "tokens.json")
	if err := os.WriteFile(file, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	b, err := state.Open(dir, func(e journal.Entry, _ state.Fuse) {
		r.mu.Lock()
		r.told = append(r.told, string(e.Kind)+" "+e.ID)
		r.mu.Unlock()
	})
	if err != nil {
		t.Fatal(err)
	}
	k, err := auth.New(file, dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := httptest.NewServer(server.New(ctx, b, k, fstest.MapFS{"index.html": {Data: []byte("hello")}}, slog.New(slog.DiscardHandler)))
	r.url = s.URL
	var once sync.Once
	r.stop = func() { once.Do(func() { cancel(); s.Close(); _ = b.Close() }) }
	t.Cleanup(r.stop)
	return r
}

func (r *rig) do(who, method, path, body string) (int, string) {
	r.t.Helper()
	req, _ := http.NewRequest(method, r.url+path, strings.NewReader(body))
	if who != "" {
		req.Header.Set("Authorization", "Bearer "+r.tokens[who])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		r.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func (r *rig) want(code int, who, method, path, body string) string {
	r.t.Helper()
	got, text := r.do(who, method, path, body)
	if got != code {
		r.t.Fatalf("%s %s as %q: got %d, wanted %d: %s", method, path, who, got, code, text)
	}
	return text
}

const live = "/v1/boards/shop/production"

func TestEachRoleCanDoItsOwnJobAndNoOther(t *testing.T) {
	r := start(t, t.TempDir())
	r.want(204, "ci", "PUT", live+"/manifest", build)
	for _, c := range []struct {
		method, path, body string
		allowed            map[string]int
	}{
		{"GET", live, "", map[string]int{"Una": 200, "Vic": 200}},
		{"GET", live + "/state", "", map[string]int{"app": 200}},
		{"POST", live + "/switch", `{"id":"reviews","on":false}`, map[string]int{"Una": 200}},
		{"POST", live + "/report", `{"id":"214","event":"trip","message":"boom"}`, map[string]int{"app": 200}},
		{"PUT", live + "/manifest", build, map[string]int{"ci": 204}},
	} {
		for _, who := range []string{"", "Una", "Vic", "app", "ci"} {
			want, ok := c.allowed[who]
			if !ok {
				want = 403
			}
			if who == "" {
				want = 401
			}
			r.want(want, who, c.method, c.path, c.body)
		}
	}
	r.want(403, "Una", "GET", "/v1/boards/payroll/production", "")
	if list := r.want(200, "Una", "GET", "/v1/boards", ""); !strings.Contains(list, "shop/production") {
		t.Fatal(list)
	}
}

func TestWhatCannotBeSwitchedSaysWhy(t *testing.T) {
	r := start(t, t.TempDir())
	r.want(204, "ci", "PUT", live+"/manifest", build)
	if s := r.want(409, "Una", "POST", live+"/switch", `{"id":"database","on":false}`); !strings.Contains(s, "holds your data") {
		t.Fatal(s)
	}
	r.want(422, "Una", "POST", live+"/switch", `{"id":"checkout","on":false}`)
	r.want(200, "Una", "POST", live+"/switch", `{"id":"checkout","on":false,"why":"double charging"}`)
	r.want(200, "Una", "POST", live+"/switch", `{"id":"checkout","on":true}`)
	r.want(404, "Una", "POST", live+"/switch", `{"id":"nope","on":false}`)
	r.want(400, "Una", "POST", live+"/switch", `{"id":"reviews"}`)
	r.want(400, "Una", "POST", live+"/switch", `{`)
	r.want(413, "Una", "POST", live+"/switch", `{"id":"`+strings.Repeat("x", 20_000)+`"}`)
	r.want(400, "ci", "PUT", live+"/manifest", `{"hello":1}`)
	r.want(400, "ci", "PUT", "/v1/boards/shop/PRODUCTION/manifest", build)
}

func TestItRemembersAfterARestart(t *testing.T) {
	dir := t.TempDir()
	r := start(t, dir)
	r.want(204, "ci", "PUT", live+"/manifest", build)
	r.want(200, "Una", "POST", live+"/switch", `{"id":"reviews","on":false,"why":"wrong stars"}`)
	r.want(200, "Una", "POST", live+"/switch", `{"id":"reviews","on":false}`) // already off: nothing new to write down
	r.want(200, "app", "POST", live+"/report", `{"id":"214","event":"trip","message":"boom","from":"pod-1"}`)
	r.want(200, "app", "POST", live+"/report", `{"id":"214","event":"trip","message":"boom","from":"pod-2"}`)
	r.stop()
	r = start(t, dir)
	s := r.want(200, "app", "GET", live+"/state", "")
	if s != `{"rev":3,"off":["reviews"],"tripped":{"214":"boom"}}`+"\n" {
		t.Fatal(s)
	}
	v := r.want(200, "Vic", "GET", live, "")
	if !strings.Contains(v, `"why":"wrong stars"`) || !strings.Contains(v, `"name":"Checkout"`) {
		t.Fatal(v)
	}
	r.want(200, "Una", "POST", live+"/switch", `{"id":"214","on":true}`)
	if s := r.want(200, "app", "GET", live+"/state", ""); !strings.Contains(s, `"tripped":{}`) {
		t.Fatal(s)
	}
}

func TestAServiceIsRestingUntilTheLastCopySaysItIsBack(t *testing.T) {
	r := start(t, t.TempDir())
	r.want(204, "ci", "PUT", live+"/manifest", build)
	say := func(event, from string) {
		r.want(200, "app", "POST", live+"/report", `{"id":"reviews","event":"`+event+`","message":"no answer","from":"`+from+`"}`)
	}
	resting := func() bool { return strings.Contains(r.want(200, "Vic", "GET", live, ""), `"resting":{"reviews"`) }
	say("rest", "pod-1")
	say("rest", "pod-2")
	say("wake", "pod-1")
	if !resting() {
		t.Fatal("pod-2 is still resting it")
	}
	say("wake", "pod-2")
	if resting() {
		t.Fatal("both have it back")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if got := strings.Join(r.told[1:], ","); got != "rest reviews,wake reviews" {
		t.Fatal(got)
	}
}

func TestAppsHearAboutAChangeAtOnce(t *testing.T) {
	r := start(t, t.TempDir())
	r.want(204, "ci", "PUT", live+"/manifest", build)
	req, _ := http.NewRequest("GET", r.url+live+"/events", nil)
	req.Header.Set("Authorization", "Bearer "+r.tokens["app"])
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	lines := make(chan string, 10)
	go func() {
		for in := bufio.NewScanner(res.Body); in.Scan(); {
			if t := in.Text(); strings.HasPrefix(t, "data:") {
				lines <- t
			}
		}
		close(lines)
	}()
	next := func() string {
		select {
		case l := <-lines:
			return l
		case <-time.After(2 * time.Second):
			t.Fatal("nothing came")
			return ""
		}
	}
	if l := next(); !strings.Contains(l, `"off":[]`) {
		t.Fatal(l)
	}
	r.want(200, "Una", "POST", live+"/switch", `{"id":"reviews","on":false}`)
	if l := next(); !strings.Contains(l, `"off":["reviews"]`) {
		t.Fatal(l)
	}
	r.stop() // must not hang on the open feed
	if _, open := <-lines; open {
		t.Fatal("the feed is still open")
	}
}

func TestSigningInFromABrowser(t *testing.T) {
	r := start(t, t.TempDir())
	r.want(204, "ci", "PUT", live+"/manifest", build)
	jar, _ := cookiejar.New(nil)
	c := &http.Client{Jar: jar}
	post := func(path, body, header string) int {
		req, _ := http.NewRequest("POST", r.url+path, strings.NewReader(body))
		if header != "" {
			req.Header.Set("X-Fuseboard", header)
		}
		res, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		return res.StatusCode
	}
	if post("/v1/sign-in", `{"token":"wrong"}`, "1") != 401 || post("/v1/sign-in", `{"token":"tok-app"}`, "1") != 401 {
		t.Fatal("let in someone it should not have")
	}
	if post("/v1/sign-in", `{"token":"tok-Una"}`, "1") != 200 {
		t.Fatal("turned Una away")
	}
	flip := `{"id":"reviews","on":false}`
	if post(live+"/switch", flip, "") != 401 {
		t.Fatal("another site could have sent that")
	}
	if post(live+"/switch", flip, "1") != 200 {
		t.Fatal("Una could not flip it")
	}
	// Taking her out of the file signs her out.
	time.Sleep(10 * time.Millisecond)
	if err := os.WriteFile(filepath.Join(r.dir, "tokens.json"), []byte("[]"), 0o600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2100 * time.Millisecond)
	if post(live+"/switch", flip, "1") != 401 {
		t.Fatal("still signed in")
	}
}

func TestHeadersAndHealth(t *testing.T) {
	r := start(t, t.TempDir())
	res, err := http.Get(r.url + "/")
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if !strings.Contains(res.Header.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatal("no content security policy")
	}
	r.want(200, "", "GET", "/healthz", "")
	r.want(200, "", "GET", "/readyz", "")
	r.want(204, "ci", "PUT", live+"/manifest", build)
	r.want(200, "Una", "POST", live+"/switch", `{"id":"reviews","on":false}`)
	r.want(401, "", "GET", "/metrics", "")
	m := r.want(200, "Vic", "GET", "/metrics", "")
	for _, want := range []string{"fuseboard_switches_total 1", `fuseboard_off{board="shop/production"} 1`} {
		if !strings.Contains(m, want) {
			t.Fatalf("no %q in\n%s", want, m)
		}
	}
}

func open(t *testing.T) *httptest.Server {
	t.Helper()
	b, err := state.Open(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = b.Close() })
	if err := b.Publish("shop/production", []byte(build), "ci"); err != nil {
		t.Fatal(err)
	}
	k, err := auth.New("", "")
	if err != nil {
		t.Fatal(err)
	}
	s := httptest.NewServer(server.New(t.Context(), b, k, fstest.MapFS{}, slog.New(slog.DiscardHandler)))
	t.Cleanup(s.Close)
	return s
}

func TestABoardWithNoTokensIgnoresOtherWebsites(t *testing.T) {
	s := open(t)
	here := strings.TrimPrefix(s.URL, "http://")
	for name, c := range map[string]struct {
		host   string
		header map[string]string
		want   int
	}{
		"a script on this machine":            {here, nil, 200},
		"the board's own page":                {here, map[string]string{"Origin": s.URL, "Sec-Fetch-Site": "same-origin"}, 200},
		"a container on this machine":         {"host.docker.internal:4100", nil, 200},
		"another website":                     {here, map[string]string{"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"}, 401},
		"another website, old browser":        {here, map[string]string{"Origin": "https://evil.example"}, 401},
		"another program's page on localhost": {here, map[string]string{"Origin": "http://localhost:3000", "Sec-Fetch-Site": "same-site"}, 401},
		"a name pointed at this machine":      {"evil.example:4100", map[string]string{"Origin": "http://evil.example:4100", "Sec-Fetch-Site": "same-origin"}, 401},
	} {
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, s.URL+"/v1/boards/shop/production/switch", strings.NewReader(`{"id":"reviews","on":false}`))
		req.Host = c.host
		for k, v := range c.header {
			req.Header.Set(k, v)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		if res.StatusCode != c.want {
			t.Errorf("%s: got %d, wanted %d", name, res.StatusCode, c.want)
		}
	}
}

func TestOnlyAppsCountAsListening(t *testing.T) {
	r := start(t, t.TempDir())
	defer r.stop()
	r.want(204, "ci", "PUT", live+"/manifest", build)
	hold := func(who, path string) {
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, r.url+path, nil)
		req.Header.Set("Authorization", "Bearer "+r.tokens[who])
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = res.Body.Close() })
		if _, err := bufio.NewReader(res.Body).ReadString('\n'); err != nil {
			t.Fatal(err)
		}
	}
	hold("Vic", live+"/live")
	hold("app", live+"/events")
	if got := r.want(200, "Vic", "GET", live, ""); !strings.Contains(got, `"listening":1,`) {
		t.Errorf("a person looking was counted as an app: %s", got)
	}
}

func TestSettingsForPartsThatAreGoneAreKeptButNotCounted(t *testing.T) {
	r := start(t, t.TempDir())
	defer r.stop()
	r.want(204, "ci", "PUT", live+"/manifest", build)
	r.want(200, "Una", "POST", live+"/switch", `{"id":"reviews","on":false}`)
	r.want(204, "ci", "PUT", live+"/manifest", `{"version":1,"app":{"name":"shop"},"fuses":[{"id":"214","name":"x","label":"#214","needs":[],"locked":null}]}`)
	if got := r.want(200, "Vic", "GET", "/v1/boards", ""); !strings.Contains(got, `"off":0`) {
		t.Errorf("a part nobody can see was counted: %s", got)
	}
	r.want(204, "ci", "PUT", live+"/manifest", build)
	if got := r.want(200, "Vic", "GET", "/v1/boards", ""); !strings.Contains(got, `"off":1`) {
		t.Errorf("a part that came back forgot it was off: %s", got)
	}
}

func TestAReasonIsMeasuredInLetters(t *testing.T) {
	r := start(t, t.TempDir())
	defer r.stop()
	r.want(204, "ci", "PUT", live+"/manifest", build)
	r.want(200, "Una", "POST", live+"/switch", `{"id":"reviews","on":false,"why":"`+strings.Repeat("é", 500)+`"}`)
	r.want(400, "Una", "POST", live+"/switch", `{"id":"reviews","on":true,"why":"`+strings.Repeat("é", 501)+`"}`)
}
