package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/kristianwind/verdande/internal/store"
)

// device is the far end of /sync: it keeps a copy and brings it up to date, the way
// the app does. What it holds after a change has to be exactly what a device that
// started from nothing would hold — that one sentence is the whole contract, and
// every test here is a different way of trying to break it.
type device struct {
	ts     *testServer
	cursor string
	hash   string
	tasks  map[string]any
	notes  map[string]any
	lists  any
	resets int
}

func newDevice(ts *testServer) *device {
	return &device{ts: ts, tasks: map[string]any{}, notes: map[string]any{}}
}

func (d *device) sync(t *testing.T) *device {
	t.Helper()
	for part := 0; ; part++ {
		if part > 200 {
			t.Fatal("the sync never finishes")
		}
		_, out := d.ts.do(t, "GET", "/api/v1/sync?since="+url.QueryEscape(d.cursor)+"&lists="+d.hash, nil)
		if out["reset"] == true {
			d.resets++
			d.cursor, d.hash = "", ""
			d.tasks, d.notes = map[string]any{}, map[string]any{}
			continue
		}
		for _, raw := range out["tasks"].([]any) {
			d.tasks[raw.(map[string]any)["id"].(string)] = raw
		}
		for _, raw := range out["notes"].([]any) {
			d.notes[raw.(map[string]any)["id"].(string)] = raw
		}
		gone := out["gone"].(map[string]any)
		for _, id := range gone["tasks"].([]any) {
			delete(d.tasks, id.(string))
		}
		for _, id := range gone["notes"].([]any) {
			delete(d.notes, id.(string))
		}
		if out["lists"] != nil {
			d.lists = out["lists"]
			d.hash = out["lists_hash"].(string)
		}
		d.cursor = out["cursor"].(string)
		if out["more"] != true {
			return d
		}
	}
}

// inStep is the contract.
func (d *device) inStep(t *testing.T, after string) {
	t.Helper()
	d.sync(t)
	fresh := newDevice(d.ts).sync(t)
	for name, pair := range map[string][2]any{
		"tasks": {d.tasks, fresh.tasks}, "notes": {d.notes, fresh.notes}, "lists": {d.lists, fresh.lists},
	} {
		have, _ := json.MarshalIndent(pair[0], "", " ")
		want, _ := json.MarshalIndent(pair[1], "", " ")
		if string(have) != string(want) {
			t.Errorf("after %s the copy's %s have drifted\n--- copy\n%s\n--- fresh\n%s", after, name, have, want)
		}
	}

	// A fresh copy is read out of the same log, so something missing from the log is
	// missing from both. The ordinary views do not use it, and they have the last word.
	seen := map[string]bool{}
	for path, key := range map[string]string{
		"/api/v1/tasks?completed=include&limit=500": "tasks",
		"/api/v1/notes":            "notes",
		"/api/v1/notes?archived=1": "notes",
	} {
		_, out := d.ts.do(t, "GET", path, nil)
		list, _ := out[key].([]any)
		for _, raw := range list {
			row := raw.(map[string]any)
			id := row["id"].(string)
			if key == "notes" && d.notes[id] == nil {
				// The list still names the notes of a project that is in the bin to its
				// members, though none of them can be opened. The copy goes by what
				// can be opened.
				if res, _ := d.ts.do(t, "GET", "/api/v1/notes/"+id, nil); res.StatusCode != 200 {
					continue
				}
			}
			seen[id] = true
			copied, _ := d.tasks[id].(map[string]any)
			if key == "notes" {
				copied, _ = d.notes[id].(map[string]any)
			}
			for field, want := range row {
				// The list carries the first of a note's body, the copy all of it.
				if field == "preview" || field == "body" {
					continue
				}
				if fmt.Sprint(copied[field]) != fmt.Sprint(want) {
					t.Errorf("after %s: %s %s.%s is %v in the copy and %v in the view", after, key, id, field, copied[field], want)
				}
			}
		}
	}
	for _, held := range []map[string]any{d.tasks, d.notes} {
		for id := range held {
			if !seen[id] {
				t.Errorf("after %s the copy holds %s, which no view shows", after, id)
			}
		}
	}
}

func (ts *testServer) made(t *testing.T, path string, body any) string {
	t.Helper()
	resp, out := ts.do(t, "POST", path, body)
	if resp.StatusCode >= 300 {
		t.Fatalf("POST %s: status %d %v", path, resp.StatusCode, out)
	}
	id, _ := out["id"].(string)
	return id
}

// file puts a row there without the bytes: what is on trial is the log.
func (ts *testServer) file(t *testing.T, a *store.Attachment) string {
	t.Helper()
	a.Filename, a.MimeType, a.Path, a.Size = "bilag.pdf", "application/pdf", "findes-ikke", 9
	a.UploadedBy = userID(t, ts, "kristian@example.dk")
	if err := ts.db.CreateAttachment(t.Context(), a); err != nil {
		t.Fatal(err)
	}
	return a.ID
}

func (ts *testServer) must(t *testing.T, method, path string, body any) {
	t.Helper()
	if resp, out := ts.do(t, method, path, body); resp.StatusCode >= 300 {
		t.Fatalf("%s %s: status %d %v", method, path, resp.StatusCode, out)
	}
}

// Every ordinary thing somebody does, and after each of them the copy is right —
// both theirs and that of the person they share the project with.
func TestACopyKeptUpToDateIsTheSameAsAFreshOne(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	other := ts.newUser(t, "sofie@example.dk", "Sofie")
	sofie := userID(t, ts, "sofie@example.dk")

	firma := ts.made(t, "/api/v1/projects", map[string]any{"name": "Firma"})
	hjem := ts.made(t, "/api/v1/projects", map[string]any{"name": "Hjem"})
	section := ts.made(t, "/api/v1/projects/"+firma+"/sections", map[string]any{"name": "Nu"})
	task := ts.made(t, "/api/v1/tasks", map[string]any{"content": "Ring", "project_id": firma})
	sub := ts.made(t, "/api/v1/tasks", map[string]any{"content": "Find nummeret", "project_id": firma, "parent_id": task})
	if err := ts.db.AddMember(t.Context(), firma, sofie, store.RoleEditor); err != nil {
		t.Fatal(err)
	}

	mine, theirs := newDevice(ts), newDevice(other)
	mine.sync(t)
	theirs.sync(t)
	if len(theirs.tasks) != 2 {
		t.Fatalf("Sofie got %d tasks, want the project's two", len(theirs.tasks))
	}

	var comment, reminder, file, note, group, filter, label string
	steps := []struct {
		name string
		do   func()
	}{
		{"an edit", func() {
			ts.must(t, "PATCH", "/api/v1/tasks/"+task, map[string]any{"content": "Ring til Anders", "due_date": "2026-03-01"})
		}},
		{"a label", func() { ts.must(t, "PATCH", "/api/v1/tasks/"+task, map[string]any{"labels": []string{"regnskab"}}) }},
		{"labels taken off", func() { ts.must(t, "PATCH", "/api/v1/tasks/"+task, map[string]any{"labels": []string{}}) }},
		{"labels back on", func() {
			ts.must(t, "PATCH", "/api/v1/tasks/"+task, map[string]any{"labels": []string{"regnskab", "møde"}})
		}},
		{"a renamed label", func() {
			_, out := ts.do(t, "GET", "/api/v1/labels", nil)
			label = out["labels"].([]any)[0].(map[string]any)["id"].(string)
			ts.must(t, "PATCH", "/api/v1/labels/"+label, map[string]any{"name": "bogføring"})
		}},
		{"a deleted label", func() { ts.must(t, "DELETE", "/api/v1/labels/"+label, nil) }},
		{"a finished sub-task", func() { ts.must(t, "POST", "/api/v1/tasks/"+sub+"/complete", nil) }},
		{"a reopened sub-task", func() { ts.must(t, "POST", "/api/v1/tasks/"+sub+"/reopen", nil) }},
		{"a deleted sub-task", func() { ts.must(t, "DELETE", "/api/v1/tasks/"+sub, nil) }},
		{"a new sub-task", func() {
			sub = ts.made(t, "/api/v1/tasks", map[string]any{"content": "Skriv ned", "project_id": firma, "parent_id": task})
		}},
		{"a comment and a note gone for good", func() {
			said := ts.made(t, "/api/v1/tasks/"+task+"/comments", map[string]any{"body": "Væk igen"})
			page := ts.made(t, "/api/v1/notes", map[string]any{"body": "Væk igen", "project_id": firma})
			mine.sync(t)
			theirs.sync(t)
			for table, id := range map[string]string{"comments": said, "notes": page} {
				if _, err := ts.db.Exec(`DELETE FROM `+table+` WHERE id = ?`, id); err != nil {
					t.Fatal(err)
				}
			}
		}},
		{"a sub-task gone for good", func() {
			if _, err := ts.db.Exec(`DELETE FROM tasks WHERE id = ?`, sub); err != nil {
				t.Fatal(err)
			}
		}},
		{"a file", func() { file = ts.file(t, &store.Attachment{TaskID: task}) }},
		{"a file taken off", func() { ts.must(t, "DELETE", "/api/v1/attachments/"+file, nil) }},
		{"a comment", func() { comment = ts.made(t, "/api/v1/tasks/"+task+"/comments", map[string]any{"body": "Husk bilag"}) }},
		{"an edited comment", func() { ts.must(t, "PATCH", "/api/v1/comments/"+comment, map[string]any{"body": "Husk alle bilag"}) }},
		{"a file on a comment", func() { file = ts.file(t, &store.Attachment{CommentID: comment}) }},
		{"a file taken off a comment", func() { ts.must(t, "DELETE", "/api/v1/attachments/"+file, nil) }},
		{"a deleted comment", func() { ts.must(t, "DELETE", "/api/v1/comments/"+comment, nil) }},
		{"a reminder", func() {
			reminder = ts.made(t, "/api/v1/tasks/"+task+"/reminders", map[string]any{"remind_at": time.Now().Add(time.Hour).Format(time.RFC3339)})
		}},
		{"a reminder that has rung", func() {
			if err := ts.db.MarkReminderSent(t.Context(), reminder); err != nil {
				t.Fatal(err)
			}
		}},
		{"a deleted reminder", func() { ts.must(t, "DELETE", "/api/v1/reminders/"+reminder, nil) }},
		{"a snooze", func() {
			ts.must(t, "POST", "/api/v1/tasks/"+task+"/snooze", map[string]any{"until": time.Now().Add(time.Hour).Format(time.RFC3339)})
		}},
		{"a move to a section", func() { ts.must(t, "POST", "/api/v1/tasks/"+task+"/move", map[string]any{"section_id": section}) }},
		{"a deleted section", func() { ts.must(t, "DELETE", "/api/v1/sections/"+section, nil) }},
		// Out of the shared project: Sofie is told it is gone, by the line it leaves
		// behind there.
		{"a move out of the shared project", func() {
			ts.must(t, "POST", "/api/v1/tasks/"+task+"/move", map[string]any{"project_id": hjem, "section_id": ""})
		}},
		{"a move back in", func() { ts.must(t, "POST", "/api/v1/tasks/"+task+"/move", map[string]any{"project_id": firma}) }},
		{"a finished task", func() { ts.must(t, "POST", "/api/v1/tasks/"+task+"/complete", nil) }},
		{"a deleted task", func() { ts.must(t, "DELETE", "/api/v1/tasks/"+task, nil) }},

		{"a note", func() { note = ts.createNote(t, "# Møde\nmed Anders") }},
		{"an edited note", func() {
			ts.must(t, "PATCH", "/api/v1/notes/"+note, map[string]any{"body": "# Møde\nse #Firma og [[Andet]]"})
		}},
		{"a shared note", func() {
			ts.must(t, "POST", "/api/v1/notes/"+note+"/shares", map[string]string{"user_id": sofie, "role": "viewer"})
		}},
		{"an edit to a shared note", func() { ts.must(t, "PATCH", "/api/v1/notes/"+note, map[string]any{"body": "# Møde\nflyttet"}) }},
		{"a note no longer shared", func() { ts.must(t, "DELETE", "/api/v1/notes/"+note+"/shares/"+sofie, nil) }},
		{"a note filed in the shared project", func() { ts.must(t, "PATCH", "/api/v1/notes/"+note, map[string]any{"project_id": firma}) }},
		{"a note taken out again", func() { ts.must(t, "PATCH", "/api/v1/notes/"+note, map[string]any{"project_id": ""}) }},
		{"an archived note", func() {
			ts.must(t, "POST", "/api/v1/notes/bulk", map[string]any{"ids": []string{note}, "archived": true})
		}},
		{"a deleted note", func() { ts.must(t, "DELETE", "/api/v1/notes/"+note, nil) }},

		{"a renamed project", func() { ts.must(t, "PATCH", "/api/v1/projects/"+firma, map[string]any{"name": "Firmaet"}) }},
		{"a group", func() { group = ts.made(t, "/api/v1/project-groups", map[string]any{"name": "Arbejde"}) }},
		{"a project in a group", func() { ts.must(t, "PATCH", "/api/v1/projects/"+firma, map[string]any{"group_id": group}) }},
		{"a filter", func() { filter = ts.made(t, "/api/v1/filters", map[string]any{"name": "Haster", "query": "p1"}) }},
		{"a deleted filter", func() { ts.must(t, "DELETE", "/api/v1/filters/"+filter, nil) }},
	}
	for _, step := range steps {
		step.do()
		mine.inStep(t, step.name)
		theirs.inStep(t, step.name+" (Sofie)")
	}
	// Nothing in an ordinary day is a reason to fetch everything again.
	if mine.resets+theirs.resets != 0 {
		t.Errorf("the copies were started over %d times", mine.resets+theirs.resets)
	}
}

// Getting into a project brings what was already in it; leaving takes it away.
func TestACopyFollowsWhoIsInTheProject(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	other := ts.newUser(t, "sofie@example.dk", "Sofie")
	sofie := userID(t, ts, "sofie@example.dk")

	firma := ts.made(t, "/api/v1/projects", map[string]any{"name": "Firma"})
	task := ts.made(t, "/api/v1/tasks", map[string]any{"content": "Hemmeligt", "project_id": firma})
	ts.must(t, "POST", "/api/v1/notes", map[string]any{"body": "Også", "project_id": firma})

	theirs := newDevice(other).sync(t)
	if theirs.tasks[task] != nil {
		t.Fatal("a stranger's copy holds the task")
	}

	has := func(want bool, when string) {
		t.Helper()
		theirs.inStep(t, when)
		if got := theirs.tasks[task] != nil && len(theirs.notes) == 1; got != want {
			t.Errorf("%s: the project is on the device = %v, want %v", when, got, want)
		}
	}

	if err := ts.db.AddMember(t.Context(), firma, sofie, store.RoleViewer); err != nil {
		t.Fatal(err)
	}
	has(true, "being let in")
	ts.must(t, "DELETE", "/api/v1/projects/"+firma+"/members/"+sofie, nil)
	has(false, "being removed")
	if err := ts.db.AddMember(t.Context(), firma, sofie, store.RoleViewer); err != nil {
		t.Fatal(err)
	}
	has(true, "being let in again")
	ts.must(t, "DELETE", "/api/v1/projects/"+firma, nil)
	has(false, "the project going in the bin")
	ts.must(t, "POST", "/api/v1/trash/projects/"+firma+"/restore", nil)
	has(true, "the project coming back")
}

// An account that is deleted takes its comments and its own projects along, and the
// rows go for good rather than to the bin.
func TestACopyWhenAnAccountIsDeleted(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	other := ts.newUser(t, "sofie@example.dk", "Sofie")
	sofie, me := userID(t, ts, "sofie@example.dk"), userID(t, ts, "kristian@example.dk")

	mine := ts.made(t, "/api/v1/projects", map[string]any{"name": "Mit"})
	task := ts.made(t, "/api/v1/tasks", map[string]any{"content": "Fælles", "project_id": mine})
	theirs := other.made(t, "/api/v1/projects", map[string]any{"name": "Sofies"})
	other.made(t, "/api/v1/tasks", map[string]any{"content": "Sofies opgave", "project_id": theirs})
	note := other.createNote(t, "Sofies note")
	for project, user := range map[string]string{mine: sofie, theirs: me} {
		if err := ts.db.AddMember(t.Context(), project, user, store.RoleEditor); err != nil {
			t.Fatal(err)
		}
	}
	other.made(t, "/api/v1/tasks/"+task+"/comments", map[string]any{"body": "Set"})
	other.must(t, "POST", "/api/v1/notes/"+note+"/shares", map[string]string{"user_id": me, "role": "viewer"})

	d := newDevice(ts).sync(t)
	if len(d.tasks) != 2 || len(d.notes) != 1 {
		t.Fatalf("started with %d tasks and %d notes", len(d.tasks), len(d.notes))
	}
	ts.must(t, "DELETE", "/api/v1/users/"+sofie, nil)
	d.inStep(t, "the account being deleted")
}

// An id somebody was never able to see is not in their answer — not as a task, and
// not as something that is gone. That a thing exists is also something to know.
func TestSyncTellsAStrangerNothing(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	other := ts.newUser(t, "sofie@example.dk", "Sofie")

	_, start := other.do(t, "GET", "/api/v1/sync", nil)
	task := ts.made(t, "/api/v1/tasks", map[string]any{"content": "Privat"})
	note := ts.createNote(t, "Også privat")
	ts.must(t, "DELETE", "/api/v1/tasks/"+task, nil)
	ts.must(t, "DELETE", "/api/v1/notes/"+note, nil)

	_, out := other.do(t, "GET", "/api/v1/sync?since="+start["cursor"].(string), nil)
	raw, _ := json.Marshal([]any{out["tasks"], out["notes"], out["gone"]})
	if string(raw) != `[[],[],{"notes":[],"tasks":[]}]` {
		t.Errorf("a stranger was told: %s", raw)
	}
}

// More than one part, with an old invitation in the log: every part arrives, and the
// invitation does not send the copy back to the beginning.
func TestAFirstCopyInSeveralParts(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	ts.newUser(t, "sofie@example.dk", "Sofie")
	sofie := userID(t, ts, "sofie@example.dk")
	me := userID(t, ts, "kristian@example.dk")
	project := ts.made(t, "/api/v1/projects", map[string]any{"name": "Stort"})

	const n = 2*syncPage + 7
	for i := 0; i < n; i++ {
		if err := ts.db.CreateTask(t.Context(), &store.Task{
			ProjectID: project, Content: fmt.Sprintf("nr. %d", i), Priority: 4, CreatedBy: me,
		}, nil); err != nil {
			t.Fatal(err)
		}
		if i == n/2 {
			// Restored from the bin half way, which is a change of access for the owner.
			ts.must(t, "DELETE", "/api/v1/projects/"+project, nil)
			ts.must(t, "POST", "/api/v1/trash/projects/"+project+"/restore", nil)
			if err := ts.db.AddMember(t.Context(), project, sofie, store.RoleViewer); err != nil {
				t.Fatal(err)
			}
		}
	}

	_, first := ts.do(t, "GET", "/api/v1/sync", nil)
	if got := len(first["tasks"].([]any)); got > syncPage || first["more"] != true {
		t.Errorf("the first part carries %d tasks and more = %v", got, first["more"])
	}
	d := newDevice(ts).sync(t)
	if len(d.tasks) != n {
		t.Errorf("the copy holds %d tasks, want %d", len(d.tasks), n)
	}
	if d.resets != 0 {
		t.Errorf("the first copy was started over %d times", d.resets)
	}
}

// Everything a device might still be holding that no longer means anything here.
func TestAnUnreadableCursorStartsOver(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	for _, cursor := range []string{"noget", "0-1-1", "1-x-1", "1--4-1", "1-999999-999999"} {
		resp, out := ts.do(t, "GET", "/api/v1/sync?since="+cursor, nil)
		if resp.StatusCode != http.StatusOK || out["reset"] != true {
			t.Errorf("cursor %q: status %d, reset %v", cursor, resp.StatusCode, out["reset"])
		}
	}
}

// The lists come once, and then only when there is something new in them.
func TestTheListsAreNotSentTwice(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	_, first := ts.do(t, "GET", "/api/v1/sync", nil)
	if first["lists"] == nil {
		t.Fatal("a first copy came without the lists")
	}
	again := "/api/v1/sync?since=" + first["cursor"].(string) + "&lists=" + first["lists_hash"].(string)
	if _, out := ts.do(t, "GET", again, nil); out["lists"] != nil {
		t.Error("the lists were sent again with nothing new in them")
	}
	ts.must(t, "POST", "/api/v1/projects", map[string]any{"name": "Nyt"})
	if _, out := ts.do(t, "GET", again, nil); out["lists"] == nil {
		t.Error("a new project did not bring the lists")
	}
}
