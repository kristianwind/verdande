package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// listen opens the live socket as this client and returns the notes it is told about.
func (ts *testServer) listen(t *testing.T) <-chan map[string]string {
	t.Helper()
	conn, _, err := websocket.Dial(t.Context(), strings.Replace(ts.URL, "http", "ws", 1)+"/api/v1/ws",
		&websocket.DialOptions{HTTPClient: ts.client})
	if err != nil {
		t.Fatalf("open the socket: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); conn.CloseNow() })
	told := make(chan map[string]string, 100)
	go func() {
		for {
			_, raw, err := conn.Read(ctx)
			if err != nil {
				return
			}
			var event struct {
				Type    string            `json:"type"`
				Payload map[string]string `json:"payload"`
			}
			if json.Unmarshal(raw, &event) == nil && event.Type == "note.changed" {
				told <- event.Payload
			}
		}
	}()
	return told
}

func hears(t *testing.T, told <-chan map[string]string, what, id string) map[string]string {
	t.Helper()
	select {
	case got := <-told:
		if got["id"] != id {
			t.Fatalf("%s: told about %s, want %s", what, got["id"], id)
		}
		if len(got) > 2 {
			t.Errorf("%s: more than the id is sent out: %v", what, got)
		}
		return got
	case <-time.After(3 * time.Second):
		t.Fatalf("%s: nobody said anything", what)
		return nil
	}
}

func hearsNothing(t *testing.T, told <-chan map[string]string, what string) {
	t.Helper()
	select {
	case got := <-told:
		t.Fatalf("%s: was told %v", what, got)
	case <-time.After(150 * time.Millisecond):
	}
}

// Whoever can see a note hears that it changed, and nobody else does.
func TestNoteChangesAreHeard(t *testing.T) {
	owner := newTestServer(t)
	owner.bootstrap(t)
	sofie := owner.newUser(t, "sofie@example.dk", "Sofie")
	stranger := owner.newUser(t, "bo@example.dk", "Bo")
	sofieID := userID(t, owner, "sofie@example.dk")
	id := owner.createNote(t, "# Indkøb\n- [ ] mælk")
	path := "/api/v1/notes/" + id

	mine, hers, his := owner.listen(t), sofie.listen(t), stranger.listen(t)

	owner.do(t, "POST", path+"/shares", map[string]string{"user_id": sofieID, "role": "editor"})
	hears(t, hers, "shared", id)
	hears(t, mine, "shared", id)

	sofie.do(t, "PATCH", path, map[string]string{"body": "# Indkøb\n- [x] mælk", "client": "hendes"})
	if got := hears(t, mine, "ticked", id); got["client"] != "hendes" {
		t.Errorf("the change does not say where it came from: %v", got)
	}
	hears(t, hers, "ticked, on her other devices", id)

	owner.do(t, "POST", "/api/v1/notes/bulk", map[string]any{"ids": []string{id}, "archived": true})
	hears(t, hers, "archived", id)

	owner.do(t, "DELETE", path+"/shares/"+sofieID, nil)
	hears(t, hers, "no longer hers", id)
	owner.do(t, "PATCH", path, map[string]string{"body": "# Hemmeligt"})
	hearsNothing(t, hers, "after it was taken back")

	owner.do(t, "POST", path+"/shares", map[string]string{"user_id": sofieID, "role": "viewer"})
	hears(t, hers, "shared again", id)
	owner.do(t, "DELETE", path, nil)
	hears(t, hers, "deleted", id)

	hearsNothing(t, his, "a stranger")
}

// Two people save from the same starting point, and both are in the note.
func TestTwoPeopleInOneNote(t *testing.T) {
	owner := newTestServer(t)
	owner.bootstrap(t)
	sofie := owner.newUser(t, "sofie@example.dk", "Sofie")
	start := "# Indkøb\n- [ ] mælk\n- [ ] brød"
	id := owner.createNote(t, start)
	path := "/api/v1/notes/" + id
	owner.do(t, "POST", path+"/shares",
		map[string]string{"user_id": userID(t, owner, "sofie@example.dk"), "role": "editor"})

	owner.do(t, "PATCH", path, map[string]string{"base": start, "body": start + "\n- [ ] ost"})
	_, got := sofie.do(t, "PATCH", path,
		map[string]string{"base": start, "body": strings.Replace(start, "[ ] mælk", "[x] mælk", 1)})
	if want := "# Indkøb\n- [x] mælk\n- [ ] brød\n- [ ] ost"; got["body"] != want {
		t.Errorf("body = %q, want %q", got["body"], want)
	}

	// At the very same time, over and over: every line is there afterwards.
	var wg sync.WaitGroup
	_, now := owner.do(t, "GET", path, nil)
	base := now["body"].(string)
	for i, who := range []*testServer{owner, sofie, owner, sofie, owner, sofie} {
		wg.Go(func() {
			who.do(t, "PATCH", path, map[string]string{"base": base, "body": base + "\nlinje " + string(rune('A'+i))})
		})
	}
	wg.Wait()
	_, now = owner.do(t, "GET", path, nil)
	for i := range 6 {
		if line := "linje " + string(rune('A'+i)); strings.Count(now["body"].(string), line) != 1 {
			t.Errorf("%s is not there once: %q", line, now["body"])
		}
	}

	// Without a base it is what it always was: the whole note, as sent.
	if _, got := owner.do(t, "PATCH", path, map[string]string{"body": "forfra"}); got["body"] != "forfra" {
		t.Errorf("body = %q", got["body"])
	}
}

func TestAReaderIsToldTheNoteIsReadOnly(t *testing.T) {
	owner := newTestServer(t)
	owner.bootstrap(t)
	sofie := owner.newUser(t, "sofie@example.dk", "Sofie")
	path := "/api/v1/notes/" + owner.createNote(t, "Plan")
	for role, want := range map[string]any{"viewer": true, "editor": nil} {
		owner.do(t, "POST", path+"/shares",
			map[string]string{"user_id": userID(t, owner, "sofie@example.dk"), "role": role})
		if resp, got := sofie.do(t, "GET", path, nil); resp.StatusCode != http.StatusOK || got["read_only"] != want {
			t.Errorf("%s: read_only = %v, want %v", role, got["read_only"], want)
		}
	}
	if _, got := owner.do(t, "GET", path, nil); got["read_only"] != nil {
		t.Error("the owner may not write in their own note")
	}
}

func TestTheBoxIsNotPartOfTheTitle(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	for body, want := range map[string]string{
		"- [ ] mælk\n- [x] brød": "mælk", "- [x] mælk": "mælk", "- [ ] \n- [ ] ost": "ost", "- mælk": "- mælk",
	} {
		if _, got := ts.do(t, "POST", "/api/v1/notes", map[string]string{"body": body}); got["title"] != want {
			t.Errorf("%q is titled %q, want %q", body, got["title"], want)
		}
	}
}
