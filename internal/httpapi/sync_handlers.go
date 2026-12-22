package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"time"

	"github.com/kristianwind/verdande/internal/store"
)

// syncPage is how many things one part of the answer carries. The first copy of a
// large account comes in several, so a phone that loses the network half way has
// kept what it got.
const syncPage = 300

// syncTaskJSON is a task with everything its open card shows. Sent together, so a
// task that is on the device can be opened there.
type syncTaskJSON struct {
	taskJSON
	Comments    []commentJSON    `json:"comments,omitempty"`
	Attachments []attachmentJSON `json:"attachments,omitempty"`
	Reminders   []reminderJSON   `json:"reminders,omitempty"`
}

type syncGone struct {
	Tasks []string `json:"tasks"`
	Notes []string `json:"notes"`
}

// syncLists is everything there is a handful of: who you are, your projects and
// what they are filed under. Sent whole or not at all, because working out which
// of twenty projects changed costs more than the twenty projects.
type syncLists struct {
	Me       userJSON                    `json:"me"`
	Projects []projectJSON               `json:"projects"`
	Groups   []projectGroupJSON          `json:"groups"`
	Files    map[string][]attachmentJSON `json:"group_files"`
	Sections []sectionJSON               `json:"sections"`
	Labels   []labelJSON                 `json:"labels"`
	Filters  []filterJSON                `json:"filters"`
	People   []personJSON                `json:"people"`
	Members  map[string][]memberJSON     `json:"members"`
}

type syncResponse struct {
	// Reset means the copy cannot be brought up to date: ask again without `since`,
	// and throw away whatever does not come back.
	Reset     bool           `json:"reset,omitempty"`
	Cursor    string         `json:"cursor,omitempty"`
	More      bool           `json:"more"`
	Tasks     []syncTaskJSON `json:"tasks"`
	Notes     []store.Note   `json:"notes"`
	Gone      syncGone       `json:"gone"`
	Lists     *syncLists     `json:"lists,omitempty"`
	ListsHash string         `json:"lists_hash,omitempty"`
}

// handleSync brings a device's own copy up to date.
//
//	?since=  the cursor from the last answer; left out for a first copy
//	?lists=  the lists_hash from the last answer; the lists come back only if they
//	         have changed since
//
// Nothing here is a second set of access rules. What has changed is read out of the
// log, and what the person may see of it is asked the way every other view asks —
// so an id in the log that they can no longer see comes back as gone, and one they
// never could is not in the answer at all.
func (s *Server) handleSync(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	user := userFrom(ctx)

	var since *store.SyncCursor
	if raw := r.URL.Query().Get("since"); raw != "" {
		c, ok := store.ParseSyncCursor(raw)
		if !ok {
			writeJSON(w, http.StatusOK, syncResponse{Reset: true, Tasks: []syncTaskJSON{}, Notes: []store.Note{}, Gone: noneGone()})
			return
		}
		since = &c
	}

	changes, err := s.db.ChangedSince(ctx, user.ID, since, syncPage)
	if err != nil {
		s.internal(w, r, "sync changes", err)
		return
	}
	resp := syncResponse{
		Reset: changes.Reset, More: changes.More,
		Tasks: []syncTaskJSON{}, Notes: []store.Note{}, Gone: noneGone(),
	}
	if changes.Reset {
		writeJSON(w, http.StatusOK, resp)
		return
	}
	resp.Cursor = changes.Next.String()

	// The notes edition has no tasks to offer, and an instance turned into one from
	// a full one still has them in its database. Same rule as the search.
	if !s.cfg.NotesOnly() && len(changes.TaskIDs) > 0 {
		if err := s.syncTasks(ctx, user.ID, changes.TaskIDs, &resp); err != nil {
			s.internal(w, r, "sync tasks", err)
			return
		}
	}

	notes, err := s.db.NotesByIDs(ctx, user.ID, changes.NoteIDs)
	if err != nil {
		s.internal(w, r, "sync notes", err)
		return
	}
	here := map[string]bool{}
	for _, n := range notes {
		here[n.ID] = true
	}
	resp.Notes = append(resp.Notes, s.markShared(r, notes)...)
	resp.Gone.Notes = missing(changes.NoteIDs, here)

	// With the last part only: the lists describe the whole, and a first copy in ten
	// parts has no use for ten of them.
	if !changes.More {
		lists, err := s.syncLists(ctx, user)
		if err != nil {
			s.internal(w, r, "sync lists", err)
			return
		}
		raw, err := json.Marshal(lists)
		if err != nil {
			s.internal(w, r, "sync lists", err)
			return
		}
		sum := sha256.Sum256(raw)
		resp.ListsHash = hex.EncodeToString(sum[:8])
		if resp.ListsHash != r.URL.Query().Get("lists") {
			resp.Lists = lists
		}
	}

	// Somebody's whole account in one response. Not a thing to leave in a cache.
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, resp)
}

func noneGone() syncGone { return syncGone{Tasks: []string{}, Notes: []string{}} }

func missing(asked []string, here map[string]bool) []string {
	out := []string{}
	for _, id := range asked {
		if !here[id] {
			out = append(out, id)
		}
	}
	return out
}

func (s *Server) syncTasks(ctx context.Context, userID string, ids []string, resp *syncResponse) error {
	tasks, err := s.db.ListTasks(ctx, userID, store.TaskFilter{IDs: ids, IncludeCompleted: true})
	if err != nil {
		return err
	}
	here := map[string]bool{}
	seen := make([]string, 0, len(tasks))
	for _, t := range tasks {
		here[t.ID] = true
		seen = append(seen, t.ID)
	}
	extras, err := s.db.ExtrasFor(ctx, seen)
	if err != nil {
		return err
	}
	for _, t := range tasks {
		j := syncTaskJSON{taskJSON: toTaskJSON(t)}
		for _, c := range extras[t.ID].Comments {
			j.Comments = append(j.Comments, toCommentJSON(c))
		}
		for _, a := range extras[t.ID].Attachments {
			j.Attachments = append(j.Attachments, toAttachmentJSON(a))
		}
		for _, rem := range extras[t.ID].Reminders {
			j.Reminders = append(j.Reminders, toReminderJSON(rem))
		}
		resp.Tasks = append(resp.Tasks, j)
	}
	resp.Gone.Tasks = missing(ids, here)
	return nil
}

func (s *Server) syncLists(ctx context.Context, user *store.User) (*syncLists, error) {
	out := &syncLists{
		Me: toUserJSON(user), Projects: []projectJSON{}, Groups: []projectGroupJSON{},
		Files: map[string][]attachmentJSON{}, Sections: []sectionJSON{}, Labels: []labelJSON{},
		Filters: []filterJSON{}, People: []personJSON{}, Members: map[string][]memberJSON{},
	}

	projects, err := s.db.ListProjects(ctx, user.ID, true)
	if err != nil {
		return nil, err
	}
	for _, p := range projects {
		out.Projects = append(out.Projects, toProjectJSON(p))
	}

	groups, err := s.db.ListProjectGroups(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	for _, g := range groups {
		out.Groups = append(out.Groups, toProjectGroupJSON(g))
	}
	files, err := s.db.GroupFiles(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	for id, list := range files {
		for _, a := range list {
			out.Files[id] = append(out.Files[id], toAttachmentJSON(a))
		}
	}

	people, err := s.db.ListPeople(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	for _, p := range people {
		out.People = append(out.People, personJSON{ID: p.ID, Name: p.Name, AvatarColor: p.AvatarColor})
	}
	members, err := s.db.ProjectPeople(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	for id, list := range members {
		for _, m := range list {
			out.Members[id] = append(out.Members[id],
				memberJSON{m.UserID, m.Email, m.Name, m.AvatarColor, string(m.Role)})
		}
	}

	if s.cfg.NotesOnly() {
		return out, nil
	}

	sections, err := s.db.SectionsForUser(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	for _, sec := range sections {
		out.Sections = append(out.Sections, sectionJSON{sec.ID, sec.ProjectID, sec.Name, sec.SortOrder})
	}
	labels, err := s.db.ListLabels(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	for _, l := range labels {
		out.Labels = append(out.Labels, labelJSON{l.ID, l.Name, l.Color, l.SortOrder, l.TaskCount})
	}
	filters, err := s.db.ListFilters(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	for _, f := range filters {
		out.Filters = append(out.Filters, toFilterJSON(f))
	}
	return out, nil
}

func toReminderJSON(rem store.Reminder) reminderJSON {
	j := reminderJSON{ID: rem.ID, TaskID: rem.TaskID, OffsetMin: rem.OffsetMin, Sent: rem.SentAt != nil}
	if !rem.RemindAt.IsZero() {
		j.RemindAt = rem.RemindAt.Format(time.RFC3339)
	}
	return j
}
