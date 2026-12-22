package store

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// A device that works without a network keeps its own copy, and asks one question
// to bring it up to date: what has changed since the last time I asked?
//
// The answer comes out of `sync_changes`, which triggers keep (see 0039). Each line
// is a thing, the number of its latest change, and who could see it at the time.

// syncFormat goes up when what a device is sent changes shape: a new field on a
// task, say. A copy made in the old shape would otherwise be missing the field on
// everything that has not been touched since. The old cursor then no longer reads,
// and the device starts over.
const syncFormat = "1"

// SyncCursor is where in the log a device has got to.
type SyncCursor struct {
	// Rev is the last change it has seen.
	Rev int64
	// Floor is where the log stood when this copy was begun. Changes in who may see
	// what that are older than the copy are already in it; only newer ones mean
	// starting over. Without it a first copy fetched in several parts would run
	// into an old invitation half way through, and start over for ever.
	Floor int64
}

func (c SyncCursor) String() string {
	return fmt.Sprintf("%s-%d-%d", syncFormat, c.Rev, c.Floor)
}

// ParseSyncCursor reads one back. False for anything it did not write itself,
// which includes the ones an earlier build wrote.
func ParseSyncCursor(s string) (SyncCursor, bool) {
	parts := strings.Split(s, "-")
	if len(parts) != 3 || parts[0] != syncFormat {
		return SyncCursor{}, false
	}
	rev, err1 := strconv.ParseInt(parts[1], 10, 64)
	floor, err2 := strconv.ParseInt(parts[2], 10, 64)
	if err1 != nil || err2 != nil || rev < 0 || floor < 0 {
		return SyncCursor{}, false
	}
	return SyncCursor{Rev: rev, Floor: floor}, true
}

// SyncChanges is one part of the answer: the ids that have changed, and where to
// ask from next. The ids are only candidates. Which of them the person may see
// *now* is decided when they are read, and the rest are gone.
type SyncChanges struct {
	TaskIDs []string
	NoteIDs []string
	Next    SyncCursor
	More    bool
	// Reset means the copy cannot be brought up to date a piece at a time: start
	// again from nothing.
	Reset bool
}

// syncScopes is everything a line in the log can be filed under that this person
// can see: themselves, and the projects they are in.
const syncScopes = `(
	SELECT ?1
	UNION SELECT id FROM projects WHERE owner_id = ?1 AND deleted_at IS NULL
	UNION SELECT m.project_id FROM project_members m
	  JOIN projects p ON p.id = m.project_id
	 WHERE m.user_id = ?1 AND p.deleted_at IS NULL)`

// ChangedSince reads the next part of the log. A nil cursor starts from nothing.
func (db *DB) ChangedSince(ctx context.Context, userID string, since *SyncCursor, limit int) (SyncChanges, error) {
	var out SyncChanges

	var newest int64
	if err := db.QueryRowContext(ctx,
		`SELECT coalesce(max(rev), 0) FROM sync_changes`).Scan(&newest); err != nil {
		return out, err
	}

	from := SyncCursor{Floor: newest}
	if since != nil {
		from = *since
		// Ahead of the log. The database has been put back from a backup, and the
		// device has seen things that never happened here.
		if from.Rev > newest || from.Floor > newest {
			return SyncChanges{Reset: true}, nil
		}
		var moved bool
		if err := db.QueryRowContext(ctx, `
			SELECT EXISTS (SELECT 1 FROM sync_changes
			                WHERE kind = 'access' AND id = ? AND rev > ?)`,
			userID, from.Floor).Scan(&moved); err != nil {
			return out, err
		}
		if moved {
			return SyncChanges{Reset: true}, nil
		}
	}

	// How far this part goes. Several lines can share a number (one change to a note
	// is filed under everybody who has it), so the part ends at a number and takes
	// all of that number with it, rather than stopping at a count.
	upto := newest
	err := db.QueryRowContext(ctx, `
		SELECT rev FROM sync_changes
		 WHERE rev > ?2 AND rev <= ?3 AND scope IN `+syncScopes+`
		 ORDER BY rev LIMIT 1 OFFSET ?4`,
		userID, from.Rev, newest, limit-1).Scan(&upto)
	switch {
	case err == sql.ErrNoRows:
		upto = newest
	case err != nil:
		return out, err
	}

	rows, err := db.QueryContext(ctx, `
		SELECT kind, id FROM sync_changes
		 WHERE rev > ?2 AND rev <= ?3 AND kind <> 'access' AND scope IN `+syncScopes+`
		 GROUP BY kind, id ORDER BY max(rev)`,
		userID, from.Rev, upto)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var kind, id string
		if err := rows.Scan(&kind, &id); err != nil {
			return out, err
		}
		if kind == "note" {
			out.NoteIDs = append(out.NoteIDs, id)
		} else {
			out.TaskIDs = append(out.TaskIDs, id)
		}
	}
	if err := rows.Err(); err != nil {
		return out, err
	}

	out.More = upto < newest
	out.Next = SyncCursor{Rev: upto, Floor: from.Floor}
	if !out.More {
		out.Next.Floor = upto
	}
	return out, nil
}

// NotesByIDs returns those of the notes this person can see, whole and with what
// they point at. The archive is included: it is put away, not gone.
//
// The three ways in are the ones mayTouchNote checks one note at a time.
func (db *DB) NotesByIDs(ctx context.Context, userID string, ids []string) ([]Note, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	args := make([]any, 0, len(ids)+4)
	for _, id := range ids {
		args = append(args, id)
	}
	in := placeholders(len(ids))
	notes, err := db.notesWhere(ctx, `
		WHERE id IN (`+in+`) AND deleted_at IS NULL
		  AND (
		    (project_id IS NULL AND created_by = ?)
		    OR project_id IN (SELECT id FROM projects WHERE owner_id = ? AND deleted_at IS NULL)
		    OR project_id IN (SELECT m.project_id FROM project_members m
		                        JOIN projects p ON p.id = m.project_id
		                       WHERE m.user_id = ? AND p.deleted_at IS NULL)
		    OR id IN (SELECT note_id FROM note_shares WHERE user_id = ?)
		  )`, append(args, userID, userID, userID, userID)...)
	if err != nil {
		return nil, err
	}

	rows, err := db.QueryContext(ctx, `
		SELECT note_id, kind, target_id FROM note_links
		 WHERE note_id IN (`+in+`) ORDER BY kind, target_id`, args[:len(ids)]...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	links := map[string][]NoteLink{}
	for rows.Next() {
		var id string
		var l NoteLink
		if err := rows.Scan(&id, &l.Kind, &l.TargetID); err != nil {
			return nil, err
		}
		links[id] = append(links[id], l)
	}
	for i := range notes {
		notes[i].Links = links[notes[i].ID]
	}
	return notes, rows.Err()
}

// TaskExtras is what hangs on a task: what the open card shows and the row does not.
type TaskExtras struct {
	Comments    []Comment
	Attachments []Attachment
	Reminders   []Reminder
}

// ExtrasFor reads them for a whole part of the answer at once. The caller has
// already decided that these are tasks the person may see.
func (db *DB) ExtrasFor(ctx context.Context, taskIDs []string) (map[string]*TaskExtras, error) {
	out := map[string]*TaskExtras{}
	if len(taskIDs) == 0 {
		return out, nil
	}
	args := make([]any, len(taskIDs))
	for i, id := range taskIDs {
		args[i] = id
		out[id] = &TaskExtras{}
	}
	in := placeholders(len(taskIDs))

	comments, err := db.commentsWhere(ctx, `c.task_id IN (`+in+`)`, args...)
	if err != nil {
		return nil, err
	}
	for _, c := range comments {
		out[c.TaskID].Comments = append(out[c.TaskID].Comments, c)
	}

	files, err := db.attachmentsWhere(ctx, `task_id IN (`+in+`)`, args...)
	if err != nil {
		return nil, err
	}
	for _, a := range files {
		out[a.TaskID].Attachments = append(out[a.TaskID].Attachments, a)
	}

	reminders, err := db.remindersWhere(ctx, `task_id IN (`+in+`)`, args...)
	if err != nil {
		return nil, err
	}
	for _, r := range reminders {
		out[r.TaskID].Reminders = append(out[r.TaskID].Reminders, r)
	}
	return out, nil
}

// GroupFiles is the documents on each of the person's project groups, by group.
func (db *DB) GroupFiles(ctx context.Context, userID string) (map[string][]Attachment, error) {
	files, err := db.attachmentsWhere(ctx,
		`group_id IN (SELECT id FROM project_groups WHERE owner_id = ?)`, userID)
	if err != nil {
		return nil, err
	}
	out := map[string][]Attachment{}
	for _, a := range files {
		out[a.GroupID] = append(out[a.GroupID], a)
	}
	return out, nil
}

// SectionsForUser is every section in every project the person can see.
func (db *DB) SectionsForUser(ctx context.Context, userID string) ([]Section, error) {
	rows, err := db.QueryContext(ctx, `
		SELECT s.id, s.project_id, s.name, s.sort_order, s.created_at, s.updated_at
		  FROM sections s JOIN projects p ON p.id = s.project_id
		 WHERE s.deleted_at IS NULL AND p.deleted_at IS NULL
		   AND (p.owner_id = ? OR EXISTS (
		     SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = ?))
		 ORDER BY s.project_id, s.sort_order, s.created_at`, userID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []Section{}
	for rows.Next() {
		var s Section
		var created, updated int64
		if err := rows.Scan(&s.ID, &s.ProjectID, &s.Name, &s.SortOrder, &created, &updated); err != nil {
			return nil, err
		}
		s.CreatedAt = time.Unix(created, 0).UTC()
		s.UpdatedAt = time.Unix(updated, 0).UTC()
		out = append(out, s)
	}
	return out, rows.Err()
}

// ProjectPeople is who is in each of the projects the person can see, by project.
func (db *DB) ProjectPeople(ctx context.Context, userID string) (map[string][]Member, error) {
	rows, err := db.QueryContext(ctx, `
		WITH mine AS (
			SELECT p.id, p.owner_id FROM projects p
			 WHERE p.deleted_at IS NULL AND (p.owner_id = ? OR EXISTS (
			   SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = ?))
		)
		SELECT project_id, id, email, name, avatar_color, role FROM (
			SELECT mine.id AS project_id, u.id, u.email, u.name, u.avatar_color, 'owner' AS role, 0 AS rank
			  FROM mine JOIN users u ON u.id = mine.owner_id
			UNION ALL
			SELECT mine.id, u.id, u.email, u.name, u.avatar_color, m.role, 1
			  FROM mine JOIN project_members m ON m.project_id = mine.id
			  JOIN users u ON u.id = m.user_id
		)
		ORDER BY project_id, rank, name`, userID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := map[string][]Member{}
	for rows.Next() {
		var project string
		var m Member
		if err := rows.Scan(&project, &m.UserID, &m.Email, &m.Name, &m.AvatarColor, &m.Role); err != nil {
			return nil, err
		}
		out[project] = append(out[project], m)
	}
	return out, rows.Err()
}
