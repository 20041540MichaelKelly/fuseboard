// Package notify tells a chat channel when something changes, without holding up the board.
package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/20041540MichaelKelly/fuseboard/board/internal/journal"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/state"
)

// Hook posts to a Slack-style webhook.
type Hook struct {
	url    string
	log    *slog.Logger
	queue  chan string
	client *http.Client
	pause  time.Duration
}

// New returns a hook that does nothing if url is empty.
func New(url string, log *slog.Logger) *Hook {
	return &Hook{url: url, log: log, queue: make(chan string, 100), client: &http.Client{Timeout: 5 * time.Second}, pause: time.Second}
}

// Text is the message for an event, or "" if it isn't worth interrupting anyone for.
func Text(e journal.Entry, f state.Fuse) string {
	name := f.Name
	if name == "" {
		name = e.ID
	}
	switch e.Kind {
	case journal.Switch:
		s := fmt.Sprintf("%s switched %s %s on %s.", e.Who, name, map[bool]string{true: "on", false: "off"}[e.On], e.Board)
		if e.Why != "" {
			s += " Why: " + e.Why
		}
		return s
	case journal.Trip:
		return fmt.Sprintf("%s (%s) kept crashing on %s, so it switched itself off and the code from before it took over. The error was: %s", f.Label, name, e.Board, e.Why)
	case journal.Rest:
		return fmt.Sprintf("%s has stopped answering %s. The app is carrying on without it and will keep trying.", name, e.Board)
	case journal.Wake:
		return fmt.Sprintf("%s is answering %s again.", name, e.Board)
	case journal.Manifest:
	}
	return ""
}

// Event queues a message. If the channel has been unreachable for a hundred of them, new ones are dropped.
func (h *Hook) Event(e journal.Entry, f state.Fuse) {
	text := Text(e, f)
	if h.url == "" || text == "" {
		return
	}
	select {
	case h.queue <- text:
	default:
		h.log.Warn("a message was dropped because the chat channel is not keeping up", "text", text)
	}
}

// Run sends messages until ctx ends.
func (h *Hook) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case text := <-h.queue:
			h.send(ctx, text)
		}
	}
}

func (h *Hook) send(ctx context.Context, text string) {
	body, _ := json.Marshal(map[string]string{"text": text})
	var err error
	for try := range 4 {
		if try > 0 {
			select {
			case <-ctx.Done():
				return
			case <-time.After(h.pause << try):
			}
		}
		if err = h.post(ctx, body); err == nil {
			return
		}
	}
	h.log.Error("a message could not be sent", "error", err, "text", text)
}

func (h *Hook) post(ctx context.Context, body []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, h.url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := h.client.Do(req)
	if err != nil {
		return err
	}
	_ = res.Body.Close()
	if res.StatusCode >= 300 {
		return fmt.Errorf("it answered %s", res.Status)
	}
	return nil
}
