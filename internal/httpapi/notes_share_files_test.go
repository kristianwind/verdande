package httpapi

import (
	"net/http"
	"testing"
)

// putPicture uploads a small picture to a note and returns its address.
func (ts *testServer) putPicture(t *testing.T, noteID string) string {
	t.Helper()
	resp, out := ts.doRaw(t, "POST", "/api/v1/notes/"+noteID+"/attachments",
		"multipart/form-data; boundary=x",
		"--x\r\nContent-Disposition: form-data; name=\"file\"; filename=\"b.png\"\r\n"+
			"Content-Type: image/png\r\n\r\n\x89PNG\r\n\x1a\n\r\n--x--\r\n")
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload: status %d", resp.StatusCode)
	}
	return out["url"].(string)
}

// Et billede i en note følger noten: den, der kan læse den, kan se billedet, og den,
// der ikke længere kan, kan ikke.
func TestThePicturesInASharedNoteAreShared(t *testing.T) {
	owner := newTestServer(t)
	owner.bootstrap(t)
	other := owner.newUser(t, "sofie@example.dk", "Sofie")
	stranger := owner.newUser(t, "per@example.dk", "Per")
	sofie := userID(t, owner, "sofie@example.dk")

	loose := owner.createNote(t, "# Nytår")
	filed := owner.createNote(t, "# Nytår i et projekt")
	_, project := owner.do(t, "POST", "/api/v1/projects", map[string]any{"name": "Fest"})
	if resp, _ := owner.do(t, "PATCH", "/api/v1/notes/"+filed,
		map[string]any{"project_id": project["id"]}); resp.StatusCode != http.StatusOK {
		t.Fatalf("file the note: status %d", resp.StatusCode)
	}

	status := func(who *testServer, method, url string) int {
		t.Helper()
		resp, _ := who.do(t, method, url, nil)
		return resp.StatusCode
	}

	for name, note := range map[string]string{"uden projekt": loose, "i et projekt": filed} {
		t.Run(name, func(t *testing.T) {
			picture := owner.putPicture(t, note)
			share := func(role string) {
				t.Helper()
				if resp, _ := owner.do(t, "POST", "/api/v1/notes/"+note+"/shares",
					map[string]string{"user_id": sofie, "role": role}); resp.StatusCode != http.StatusOK {
					t.Fatalf("share as %s: status %d", role, resp.StatusCode)
				}
			}

			if got := status(other, "GET", picture); got != http.StatusNotFound {
				t.Errorf("before sharing: status %d, want 404", got)
			}

			share("viewer")
			if got := status(other, "GET", picture); got != http.StatusOK {
				t.Errorf("a reader sees the picture: status %d, want 200", got)
			}
			if got := status(other, "DELETE", picture); got != http.StatusNotFound {
				t.Errorf("a reader deleted the picture: status %d, want 404", got)
			}
			if got := status(stranger, "GET", picture); got != http.StatusNotFound {
				t.Errorf("somebody it is not shared with: status %d, want 404", got)
			}

			// Den anden vej: det, en medskriver sætter ind, kan ejeren se.
			share("editor")
			theirs := other.putPicture(t, note)
			for who, ts := range map[string]*testServer{"the owner": owner, "the editor": other} {
				if got := status(ts, "GET", theirs); got != http.StatusOK {
					t.Errorf("%s sees the editor's picture: status %d, want 200", who, got)
				}
			}

			if got := status(owner, "DELETE", "/api/v1/notes/"+note+"/shares/"+sofie); got != http.StatusNoContent {
				t.Fatalf("unshare: status %d", got)
			}
			for _, url := range []string{picture, theirs} {
				if got := status(other, "GET", url); got != http.StatusNotFound {
					t.Errorf("after unsharing: status %d, want 404", got)
				}
			}
		})
	}
}
