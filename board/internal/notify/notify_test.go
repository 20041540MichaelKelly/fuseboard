package notify

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/20041540MichaelKelly/fuseboard/board/internal/journal"
	"github.com/20041540MichaelKelly/fuseboard/board/internal/state"
)

func TestItSaysWhatHappenedAndKeepsTrying(t *testing.T) {
	var tries atomic.Int32
	got := make(chan string, 1)
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if tries.Add(1) < 3 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		var m map[string]string
		_ = json.NewDecoder(r.Body).Decode(&m)
		got <- m["text"]
	}))
	defer s.Close()
	h := New(s.URL, slog.New(slog.DiscardHandler))
	h.pause = time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go h.Run(ctx)
	h.Event(journal.Entry{Kind: journal.Manifest, Board: "shop/production"}, state.Fuse{})
	h.Event(journal.Entry{Kind: journal.Switch, Board: "shop/production", ID: "reviews", Who: "Una", Why: "wrong stars"}, state.Fuse{Name: "Reviews"})
	select {
	case text := <-got:
		if text != "Una switched Reviews off on shop/production. Why: wrong stars" {
			t.Fatal(text)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("nothing was sent")
	}
}
