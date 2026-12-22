package store

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

// A migration that rebuilds a table drops its triggers with it, and nothing else
// notices: the app works, and devices quietly stop hearing about changes. The names
// are read out of the migration, so the list cannot go stale.
func TestSyncTriggersExist(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("migrations", "0039_hvad_er_aendret.sql"))
	if err != nil {
		t.Fatal(err)
	}
	names := regexp.MustCompile(`(?m)^CREATE TRIGGER (\w+)`).FindAllStringSubmatch(string(raw), -1)
	if len(names) < 20 {
		t.Fatalf("only %d triggers found in the migration", len(names))
	}
	db := openTest(t)
	for _, m := range names {
		var n int
		if err := db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'trigger' AND name = ?`,
			m[1]).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 1 {
			t.Errorf("trigger %s is gone; a rebuilt table has to put its own back", m[1])
		}
	}
}
