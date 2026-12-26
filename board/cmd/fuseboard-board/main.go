// Command fuseboard-board runs the board that apps listen to and people flip switches on.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/20041540MichaelKelly/fuseboard/board/internal/auth"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/journal"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/notify"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/server"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/state"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/web"
)

const help = `fuseboard-board: the board your apps listen to

  fuseboard-board                     run it on http://127.0.0.1:4100
  fuseboard-board token NAME ROLE [BOARDS]
                                      make a token and add it to the tokens file
                                      roles: viewer, operator, app, publisher
  fuseboard-board verify              check that the journal has not been altered
  fuseboard-board check               ask a running board whether it is ready

`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "fuseboard-board:", err)
		os.Exit(1)
	}
}

func env(name, otherwise string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return otherwise
}

func run(args []string) error {
	fs := flag.NewFlagSet("fuseboard-board", flag.ContinueOnError)
	fs.Usage = func() { fmt.Fprint(fs.Output(), help); fs.PrintDefaults() }
	addr := fs.String("listen", env("FUSEBOARD_LISTEN", "127.0.0.1:4100"), "where to listen")
	dir := fs.String("data", env("FUSEBOARD_DATA", "fuseboard-data"), "where to keep the journal")
	tokens := fs.String("tokens", env("FUSEBOARD_TOKENS", ""), "the tokens file")
	hook := fs.String("webhook", env("FUSEBOARD_WEBHOOK", ""), "a Slack-style webhook to tell about changes")

	cmd := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd, args = args[0], args[1:]
	}
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	switch cmd {
	case "":
		return serve(*addr, *dir, *tokens, *hook)
	case "token":
		return makeToken(*tokens, fs.Args())
	case "verify":
		n, err := journal.Verify(filepath.Join(*dir, "journal.jsonl"))
		if err != nil {
			return err
		}
		fmt.Printf("All %d entries are as they were written.\n", n)
		return nil
	case "check":
		return check(*addr)
	default:
		fs.Usage()
		return fmt.Errorf("%q isn't something this can do", cmd)
	}
}

func check(addr string) error {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	res, err := (&http.Client{Timeout: 3 * time.Second}).Get("http://" + net.JoinHostPort("127.0.0.1", port) + "/readyz")
	if err != nil {
		return err
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("it answered %s", res.Status)
	}
	return nil
}

func makeToken(file string, args []string) error {
	if file == "" {
		file = "tokens.json"
	}
	if len(args) < 2 {
		return errors.New("say who it is for and what they may do, for example: token \"Una Byrne\" operator \"shop/*\"")
	}
	boards := "*/*"
	if len(args) > 2 {
		boards = args[2]
	}
	list := []auth.Token{}
	if raw, err := os.ReadFile(file); err == nil {
		if err := json.Unmarshal(raw, &list); err != nil {
			return fmt.Errorf("%s: %w", file, err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	role := auth.Role(args[1])
	switch role {
	case auth.Viewer, auth.Operator, auth.App, auth.Publisher:
	default:
		return fmt.Errorf("%q isn't a role: use viewer, operator, app or publisher", role)
	}
	token := auth.Make()
	list = append(list, auth.Token{Name: args[0], Role: role, Boards: strings.Split(boards, ","), SHA256: auth.Hash(token)})
	raw, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(file+".tmp", append(raw, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(file+".tmp", file); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "Added %s as %s to %s. This is the only time the token is shown:\n", args[0], role, file)
	fmt.Println(token)
	return nil
}

func serve(addr, dir, tokens, hook string) error {
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if ip := net.ParseIP(host); tokens == "" && host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return errors.New("other machines could reach this, so it needs a tokens file first: fuseboard-board token NAME operator")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	h := notify.New(hook, log)
	boards, err := state.Open(dir, h.Event)
	if err != nil {
		return err
	}
	defer func() { _ = boards.Close() }()
	keeper, err := auth.New(tokens, dir)
	if err != nil {
		return err
	}
	go h.Run(ctx)
	go func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				boards.Tidy()
			}
		}
	}()

	srv := &http.Server{
		Addr: addr, Handler: server.New(ctx, boards, keeper, web.Files, log),
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 2 * time.Minute, MaxHeaderBytes: 32 << 10,
		ErrorLog: slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
	failed := make(chan error, 1)
	go func() { failed <- srv.ListenAndServe() }()
	log.Info("the board is up", "address", "http://"+addr, "data", dir, "signed_in_only", tokens != "")
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	log.Info("stopping")
	end, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return srv.Shutdown(end)
}
