-- Hvad der er ændret, i den rækkefølge det skete.
--
-- En enhed, der har været uden net, skal kunne spørge "hvad er sket siden sidst"
-- og få svaret én gang — også om det, der ikke er der længere. `updated_at` kan
-- ikke svare: den er i hele sekunder, den følger et ur, der kan stilles tilbage,
-- den rører sig ikke, når en etiket sættes på, og en slettet række har ingen.
--
-- Her står én linje pr. ting, ikke pr. ændring: den nyeste ændring flytter linjen
-- op til næste nummer. Loggen bliver derfor aldrig længere end det, der har været
-- i databasen, og der er ingen oprydning, nogen kan glemme.
--
-- `scope` er dén, der kunne se tingen, da den blev ændret: et projekt eller en
-- person. En opgave, der flyttes ud af et projekt, efterlader sin linje under det
-- gamle, og det er dét, der fortæller projektets øvrige folk, at den er væk. Uden
-- den ville de enten beholde den for evigt, eller også skulle svaret sende id'er
-- til folk, der aldrig har kunnet se dem.
--
-- Ført af triggere frem for af Go. Der er tredive steder, der skriver til en
-- opgave, og den ene, der glemmes, er en enhed, der viser noget forkert uden at
-- nogen får det at vide.
--
-- BYGGES EN AF TABELLERNE OM (se 0010 og 0021), forsvinder dens triggere med
-- `DROP TABLE`, og de skal skrives igen i den samme migration.
-- TestSyncTriggersExist fejler, hvis de mangler.
CREATE TABLE sync_changes (
    kind  TEXT NOT NULL, -- 'task', 'note' eller 'access'
    id    TEXT NOT NULL,
    scope TEXT NOT NULL,
    rev   INTEGER NOT NULL,
    PRIMARY KEY (kind, id, scope)
) WITHOUT ROWID;

CREATE INDEX idx_sync_changes_rev ON sync_changes (rev);
CREATE INDEX idx_sync_changes_scope ON sync_changes (scope, rev);

-- Alt, hvad der allerede er her. Nummereret, så en stor samling kan hentes i
-- bidder; det slettede er ikke med, for ingen har nogensinde fået det.
INSERT INTO sync_changes (kind, id, scope, rev)
SELECT 'task', id, project_id, row_number() OVER (ORDER BY id)
FROM tasks WHERE deleted_at IS NULL;

INSERT INTO sync_changes (kind, id, scope, rev)
SELECT 'note', id, scope,
       (SELECT coalesce(max(rev), 0) FROM sync_changes) + row_number() OVER (ORDER BY id)
FROM (
    SELECT id, created_by AS scope FROM notes WHERE deleted_at IS NULL AND created_by IS NOT NULL
    UNION
    SELECT id, project_id FROM notes WHERE deleted_at IS NULL AND project_id IS NOT NULL
    UNION
    SELECT s.note_id, s.user_id FROM note_shares s
      JOIN notes n ON n.id = s.note_id WHERE n.deleted_at IS NULL
);

-- --- opgaver -------------------------------------------------------------------

CREATE TRIGGER sync_task_insert AFTER INSERT ON tasks BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    VALUES ('task', NEW.id, NEW.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes))
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_task_update AFTER UPDATE ON tasks BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    VALUES ('task', NEW.id, NEW.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes))
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_task_moved AFTER UPDATE OF project_id ON tasks
WHEN OLD.project_id <> NEW.project_id BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    VALUES ('task', OLD.id, OLD.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes))
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_task_delete AFTER DELETE ON tasks BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    VALUES ('task', OLD.id, OLD.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes))
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

-- Rækken over siger "1 af 3", og det tal er ikke i dens egen række.
CREATE TRIGGER sync_parent_insert AFTER INSERT ON tasks WHEN NEW.parent_id IS NOT NULL BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = NEW.parent_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_parent_update AFTER UPDATE OF parent_id, completed_at, deleted_at ON tasks
WHEN NEW.parent_id IS NOT NULL OR OLD.parent_id IS NOT NULL BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id IN (NEW.parent_id, OLD.parent_id)
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_parent_delete AFTER DELETE ON tasks WHEN OLD.parent_id IS NOT NULL BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = OLD.parent_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

-- Det, der hænger på en opgave, sendes sammen med den, så en ændring i det er en
-- ændring i opgaven.
CREATE TRIGGER sync_label_on AFTER INSERT ON task_labels BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = NEW.task_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_label_off AFTER DELETE ON task_labels BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = OLD.task_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_comment_on AFTER INSERT ON comments BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = NEW.task_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_comment_changed AFTER UPDATE ON comments BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = NEW.task_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_comment_off AFTER DELETE ON comments BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = OLD.task_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_reminder_on AFTER INSERT ON reminders BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = NEW.task_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_reminder_changed AFTER UPDATE ON reminders BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = NEW.task_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_reminder_off AFTER DELETE ON reminders BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = OLD.task_id
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_attachment_on AFTER INSERT ON attachments BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = NEW.task_id
       OR t.id = (SELECT c.task_id FROM comments c WHERE c.id = NEW.comment_id)
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_attachment_off AFTER DELETE ON attachments BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id = OLD.task_id
       OR t.id = (SELECT c.task_id FROM comments c WHERE c.id = OLD.comment_id)
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_label_renamed AFTER UPDATE OF name ON labels
WHEN OLD.name <> NEW.name BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'task', t.id, t.project_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM tasks t WHERE t.id IN (SELECT tl.task_id FROM task_labels tl WHERE tl.label_id = NEW.id)
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

-- --- noter ---------------------------------------------------------------------
--
-- En note kan ses af sin ejer, af sit projekts folk og af dem, den er delt med, så
-- den står under hver af dem.

CREATE TRIGGER sync_note_insert AFTER INSERT ON notes BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'note', NEW.id, x.scope, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM (
        SELECT NEW.created_by AS scope
        UNION SELECT NEW.project_id
        UNION SELECT s.user_id FROM note_shares s WHERE s.note_id = NEW.id
    ) x WHERE x.scope IS NOT NULL
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_note_update AFTER UPDATE ON notes BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'note', NEW.id, x.scope, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM (
        SELECT NEW.created_by AS scope
        UNION SELECT NEW.project_id
        UNION SELECT s.user_id FROM note_shares s WHERE s.note_id = NEW.id
    ) x WHERE x.scope IS NOT NULL
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_note_moved AFTER UPDATE OF project_id, created_by ON notes
WHEN OLD.project_id IS NOT NEW.project_id OR OLD.created_by IS NOT NEW.created_by BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'note', OLD.id, x.scope, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM (
        SELECT OLD.created_by AS scope
        UNION SELECT OLD.project_id
        UNION SELECT s.user_id FROM note_shares s WHERE s.note_id = OLD.id
    ) x WHERE x.scope IS NOT NULL
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_note_delete AFTER DELETE ON notes BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'note', OLD.id, x.scope, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM (
        SELECT OLD.created_by AS scope
        UNION SELECT OLD.project_id
        UNION SELECT s.user_id FROM note_shares s WHERE s.note_id = OLD.id
    ) x WHERE x.scope IS NOT NULL
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_share_on AFTER INSERT ON note_shares BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    VALUES ('note', NEW.note_id, NEW.user_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes))
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_share_off AFTER DELETE ON note_shares BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    VALUES ('note', OLD.note_id, OLD.user_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes))
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

-- --- adgang --------------------------------------------------------------------
--
-- Får nogen adgang til et projekt, er det projektets *gamle* opgaver, de mangler,
-- og dem har de lave numre på. Mister de den, må de ikke blive liggende på enheden.
-- Begge dele klares ved at begynde forfra, og det er det, linjen her siger. Det
-- sker, når nogen inviteres eller går, ikke i hverdagen.

CREATE TRIGGER sync_member_on AFTER INSERT ON project_members BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    VALUES ('access', NEW.user_id, NEW.user_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes))
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

CREATE TRIGGER sync_member_off AFTER DELETE ON project_members BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    VALUES ('access', OLD.user_id, OLD.user_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes))
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;

-- I papirkurven og op igen, og et projekt, der skifter ejer.
CREATE TRIGGER sync_project_access AFTER UPDATE OF deleted_at, owner_id ON projects
WHEN OLD.deleted_at IS NOT NEW.deleted_at OR OLD.owner_id <> NEW.owner_id BEGIN
    INSERT INTO sync_changes (kind, id, scope, rev)
    SELECT 'access', x.user_id, x.user_id, (SELECT coalesce(max(rev), 0) + 1 FROM sync_changes)
    FROM (
        SELECT OLD.owner_id AS user_id
        UNION SELECT NEW.owner_id
        UNION SELECT m.user_id FROM project_members m WHERE m.project_id = NEW.id
    ) x WHERE true
    ON CONFLICT (kind, id, scope) DO UPDATE SET rev = excluded.rev;
END;
