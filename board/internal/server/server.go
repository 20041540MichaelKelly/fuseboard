// Package server is the board's front door: a small HTTP API, a live feed for apps, and the page people use.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/20041540MichaelKelly/fuseboard/board/internal/auth"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/journal"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/state"
)

const (
	heartbeat   = 15 * time.Second
	writeWithin = 10 * time.Second
	smallBody   = 16 << 10
	buildBody   = 16 << 20
	maxWhy      = 500
)

// Server answers for a set of boards.
type Server struct {
	boards *state.Boards
	who    *auth.Keeper
	log    *slog.Logger
	mux    *http.ServeMux
	done   <-chan struct{}
	counts struct{ switches, trips, rests, refused, failed atomic.Uint64 }
}

// New puts the server together. When ctx ends, live feeds are closed so the process can stop.
func New(ctx context.Context, b *state.Boards, k *auth.Keeper, ui fs.FS, log *slog.Logger) http.Handler {
	s := &Server{boards: b, who: k, log: log, mux: http.NewServeMux(), done: ctx.Done()}
	const board = "/v1/boards/{app}/{env}"
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok\n") })
	s.mux.HandleFunc("GET /readyz", s.ready)
	s.mux.HandleFunc("GET /metrics", s.metrics)
	s.mux.HandleFunc("GET /v1/me", s.me)
	s.mux.HandleFunc("POST /v1/sign-in", s.signIn)
	s.mux.HandleFunc("POST /v1/sign-out", s.signOut)
	s.mux.HandleFunc("GET /v1/boards", s.list)
	s.mux.HandleFunc("GET "+board, s.guard(auth.Look, s.look))
	s.mux.HandleFunc("GET "+board+"/state", s.guard(auth.Listen, s.state))
	s.mux.HandleFunc("GET "+board+"/events", s.guard(auth.Listen, s.events(true)))
	s.mux.HandleFunc("GET "+board+"/live", s.guard(auth.Look, s.events(false)))
	s.mux.HandleFunc("POST "+board+"/switch", s.guard(auth.Flip, s.flip))
	s.mux.HandleFunc("POST "+board+"/report", s.guard(auth.Listen, s.report))
	s.mux.HandleFunc("PUT "+board+"/manifest", s.guard(auth.Publish, s.publish))
	s.mux.Handle("GET /", http.FileServerFS(ui))
	return s.safely(s.mux)
}

// safely adds the headers every answer gets, and keeps one bad request from taking the process with it.
func (s *Server) safely(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		if strings.HasPrefix(r.URL.Path, "/v1/") {
			h.Set("Cache-Control", "no-store")
		} else {
			h.Set("Cache-Control", "no-cache")
		}
		defer func() {
			if p := recover(); p != nil {
				if err, ok := p.(error); ok && errors.Is(err, http.ErrAbortHandler) {
					panic(p)
				}
				s.counts.failed.Add(1)
				s.log.Error("a request crashed", "path", r.URL.Path, "error", fmt.Sprint(p), "stack", string(debug.Stack()))
				http.Error(w, `{"error":"something went wrong here"}`, http.StatusInternalServerError)
			}
		}()
		next.ServeHTTP(w, r)
	})
}

type handler func(w http.ResponseWriter, r *http.Request, board string, who auth.Who) error

func (s *Server) guard(do auth.Can, h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		who, err := s.who.Check(r)
		if err != nil {
			s.refuse(w, http.StatusUnauthorized, err)
			return
		}
		board := r.PathValue("app") + "/" + r.PathValue("env")
		if !who.May(do, board) {
			s.refuse(w, http.StatusForbidden, fmt.Errorf("%s isn't allowed to do that on %s", who.Name, board))
			return
		}
		if err := h(w, r, board, who); err != nil {
			s.explain(w, r, err)
		}
	}
}

func (s *Server) explain(w http.ResponseWriter, r *http.Request, err error) {
	var tooBig *http.MaxBytesError
	var syntax *json.SyntaxError
	var wrongType *json.UnmarshalTypeError
	switch {
	case errors.Is(err, state.ErrNoBoard), errors.Is(err, state.ErrNoSwitch):
		s.refuse(w, http.StatusNotFound, err)
	case errors.Is(err, state.ErrFixed):
		s.refuse(w, http.StatusConflict, err)
	case errors.Is(err, state.ErrNeedsWhy):
		s.refuse(w, http.StatusUnprocessableEntity, err)
	case errors.As(err, &tooBig):
		s.refuse(w, http.StatusRequestEntityTooLarge, errors.New("that is too big"))
	case errors.Is(err, state.ErrBadBoard), errors.Is(err, state.ErrBadBuild), errors.Is(err, state.ErrBadReport), errors.Is(err, errBadRequest), errors.As(err, &syntax), errors.As(err, &wrongType), errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, io.EOF):
		s.refuse(w, http.StatusBadRequest, err)
	case errors.Is(err, context.Canceled):
	default:
		s.counts.failed.Add(1)
		s.log.Error("a request failed", "method", r.Method, "path", r.URL.Path, "error", err)
		s.refuse(w, http.StatusInternalServerError, errors.New("that could not be saved, so nothing has changed"))
	}
}

func (s *Server) refuse(w http.ResponseWriter, code int, err error) {
	s.counts.refused.Add(1)
	answer(w, code, map[string]string{"error": err.Error()})
}

func answer(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func read(w http.ResponseWriter, r *http.Request, v any) error {
	return json.NewDecoder(http.MaxBytesReader(w, r.Body, smallBody)).Decode(v)
}

func (s *Server) ready(w http.ResponseWriter, _ *http.Request) {
	if err := s.boards.Healthy(); err != nil {
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	_, _ = io.WriteString(w, "ready\n")
}

func (s *Server) me(w http.ResponseWriter, r *http.Request) {
	who, err := s.who.Check(r)
	if err != nil {
		answer(w, http.StatusUnauthorized, map[string]string{"error": err.Error()})
		return
	}
	answer(w, http.StatusOK, map[string]any{"name": who.Name, "role": who.Role, "open": s.who.Open()})
}

func (s *Server) signIn(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Token string `json:"token"`
	}
	if err := read(w, r, &in); err != nil {
		s.explain(w, r, err)
		return
	}
	who, err := s.who.SignIn(w, strings.TrimSpace(in.Token), r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https")
	if err != nil {
		s.log.Warn("someone could not sign in", "from", r.RemoteAddr)
		s.refuse(w, http.StatusUnauthorized, errors.New("that token isn't one we know"))
		return
	}
	answer(w, http.StatusOK, map[string]any{"name": who.Name, "role": who.Role})
}

func (s *Server) signOut(w http.ResponseWriter, _ *http.Request) {
	s.who.SignOut(w)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) list(w http.ResponseWriter, r *http.Request) {
	who, err := s.who.Check(r)
	if err != nil {
		s.refuse(w, http.StatusUnauthorized, err)
		return
	}
	out := []state.Summary{}
	for _, b := range s.boards.List() {
		if who.May(auth.Look, b.Name) {
			out = append(out, b)
		}
	}
	answer(w, http.StatusOK, out)
}

func (s *Server) look(w http.ResponseWriter, r *http.Request, board string, _ auth.Who) error {
	n, err := strconv.Atoi(r.URL.Query().Get("events"))
	if err != nil || n < 0 || n > state.Remembered {
		n = 50
	}
	v, err := s.boards.Look(board, n)
	if err != nil {
		return err
	}
	answer(w, http.StatusOK, v)
	return nil
}

func (s *Server) state(w http.ResponseWriter, _ *http.Request, board string, _ auth.Who) error {
	st, err := s.boards.State(board)
	if err != nil {
		return err
	}
	answer(w, http.StatusOK, st)
	return nil
}

// events sends the whole state each time it changes. A slow reader misses steps along the way, never the last word.
func (s *Server) events(app bool) handler {
	return func(w http.ResponseWriter, r *http.Request, board string, _ auth.Who) error {
		return s.feed(w, r, board, app)
	}
}

func (s *Server) feed(w http.ResponseWriter, r *http.Request, board string, app bool) error {
	news, stop, err := s.boards.Watch(board, app)
	if err != nil {
		return err
	}
	defer stop()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	out := http.NewResponseController(w)
	_ = out.SetReadDeadline(time.Time{}) // the server's limit on reading a request would otherwise end the feed
	send := func(text string) bool {
		_ = out.SetWriteDeadline(time.Now().Add(writeWithin))
		_, err := io.WriteString(w, text)
		return err == nil && out.Flush() == nil
	}
	now := func() bool {
		st, err := s.boards.State(board)
		if err != nil {
			return false
		}
		b, _ := json.Marshal(st)
		return send("data: " + string(b) + "\n\n")
	}
	beat := time.NewTicker(heartbeat)
	defer beat.Stop()
	for ok := now(); ok; {
		select {
		case <-r.Context().Done():
			return nil
		case <-s.done:
			return nil
		case <-news:
			ok = now()
		case <-beat.C:
			ok = send(": still here\n\n")
		}
	}
	return nil
}

var errBadRequest = errors.New("that request doesn't make sense")

func (s *Server) flip(w http.ResponseWriter, r *http.Request, board string, who auth.Who) error {
	var in struct {
		ID  string `json:"id"`
		On  *bool  `json:"on"`
		Why string `json:"why"`
	}
	if err := read(w, r, &in); err != nil {
		return err
	}
	if in.ID == "" || in.On == nil || utf8.RuneCountInString(in.Why) > maxWhy {
		return fmt.Errorf("%w: it needs an id, on as true or false, and a reason under %d characters", errBadRequest, maxWhy)
	}
	st, err := s.boards.Switch(board, in.ID, *in.On, who.Name, strings.TrimSpace(in.Why))
	if err != nil {
		return err
	}
	s.counts.switches.Add(1)
	s.log.Info("switched", "board", board, "id", in.ID, "on", *in.On, "who", who.Name)
	answer(w, http.StatusOK, st)
	return nil
}

func (s *Server) report(w http.ResponseWriter, r *http.Request, board string, who auth.Who) error {
	var in struct {
		ID      string `json:"id"`
		Event   string `json:"event"`
		Message string `json:"message"`
		From    string `json:"from"`
	}
	if err := read(w, r, &in); err != nil {
		return err
	}
	if in.From == "" {
		in.From = who.Name
	}
	rev, err := s.boards.Report(board, in.ID, journal.Kind(in.Event), clip(in.Message, maxWhy), clip(in.From, 100))
	if err != nil {
		return err
	}
	switch journal.Kind(in.Event) {
	case journal.Trip:
		s.counts.trips.Add(1)
	case journal.Rest:
		s.counts.rests.Add(1)
	case journal.Switch, journal.Wake, journal.Manifest:
	}
	answer(w, http.StatusOK, map[string]uint64{"rev": rev})
	return nil
}

func clip(s string, n int) string {
	s = strings.ToValidUTF8(s, "")
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

func (s *Server) publish(w http.ResponseWriter, r *http.Request, board string, who auth.Who) error {
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, buildBody))
	if err != nil {
		return err
	}
	if err := s.boards.Publish(board, raw, who.Name); err != nil {
		return err
	}
	s.log.Info("a new build", "board", board, "who", who.Name, "bytes", len(raw))
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Server) metrics(w http.ResponseWriter, r *http.Request) {
	who, err := s.who.Check(r)
	if err != nil { // the names of your boards are nobody else's business
		s.refuse(w, http.StatusUnauthorized, err)
		return
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	total := func(name, help string, v uint64) {
		_, _ = fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s counter\n%s %d\n", name, help, name, name, v)
	}
	total("fuseboard_switches_total", "Switches flipped by people.", s.counts.switches.Load())
	total("fuseboard_trips_total", "Trips reported by apps.", s.counts.trips.Load())
	total("fuseboard_rests_total", "Reports of an outside service not answering.", s.counts.rests.Load())
	total("fuseboard_refused_total", "Requests turned away.", s.counts.refused.Load())
	total("fuseboard_failures_total", "Requests that failed because of the board itself.", s.counts.failed.Load())
	list := slices.DeleteFunc(s.boards.List(), func(b state.Summary) bool { return !who.May(auth.Look, b.Name) })
	gauge := func(name, help string, v func(state.Summary) int) {
		_, _ = fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s gauge\n", name, help, name)
		for _, b := range list {
			_, _ = fmt.Fprintf(w, "%s{board=%q} %d\n", name, b.Name, v(b))
		}
	}
	gauge("fuseboard_off", "Switches that are off.", func(b state.Summary) int { return b.Off })
	gauge("fuseboard_tripped", "Merges that have tripped.", func(b state.Summary) int { return b.Tripped })
	gauge("fuseboard_resting", "Outside services that are not answering.", func(b state.Summary) int { return b.Resting })
	gauge("fuseboard_listeners", "Copies of the app listening.", func(b state.Summary) int { return b.Listening })
}
