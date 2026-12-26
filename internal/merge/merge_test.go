package merge

import (
	"math/rand"
	"slices"
	"strings"
	"testing"
)

func TestText(t *testing.T) {
	for _, c := range []struct{ name, base, theirs, mine, want string }{
		{"only mine", "a\nb", "a\nb", "a\nc", "a\nc"},
		{"only theirs", "a\nb", "x\nb", "a\nb", "x\nb"},
		{"the same change", "a", "b", "b", "b"},
		{"different lines", "a\nb\nc", "A\nb\nc", "a\nb\nC", "A\nb\nC"},
		{"both added at the end", "- a", "- a\n- b", "- a\n- c", "- a\n- b\n- c"},
		{"into an empty note", "", "hej", "dav", "hej\ndav"},
		{"two boxes beside each other",
			"- [ ] mælk\n- [ ] brød", "- [x] mælk\n- [ ] brød", "- [ ] mælk\n- [x] brød",
			"- [x] mælk\n- [x] brød"},
		{"ticked while the text was changed",
			"- [ ] mælk", "- [x] mælk", "- [ ] letmælk, 2 liter", "- [x] letmælk, 2 liter"},
		{"ticked beside a new line",
			"- [ ] mælk", "- [x] mælk", "- [ ] mælk\n- [ ] ost", "- [x] mælk\n- [ ] ost"},
		{"two places in one line", "en to tre fire", "EN to tre fire", "en to tre FIRE", "EN to tre FIRE"},
		{"both at the end of a line", "Kaffe", "Kaffe og te", "Kaffe med mælk", "Kaffe og te med mælk"},
		{"one removed what the other wrote in", "a\nb\nc", "a\nc", "a\nb2\nc", "a\nb2\nc"},
		{"both removed it", "a\nb\nc", "a\nc", "a\nc", "a\nc"},
		// The first save got through and its answer did not; the next has more in it.
		{"my own sentence, further on", "a\n", "a\nhej", "a\nhej med dig", "a\nhej med dig"},
		{"and in the middle of a word", "Kø", "Købe", "Købe ind", "Købe ind"},
	} {
		if got := Text(c.base, c.theirs, c.mine); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

// However the two have changed it, every word either of them added is still there,
// and nobody's untouched text appears twice.
func TestNothingWrittenIsLost(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	for round := range 3000 {
		var base []string
		for i := range r.Intn(12) {
			base = append(base, strings.Repeat("abc ", r.Intn(3))+string(rune('a'+i%4)))
		}
		added := []string{}
		change := func(who string) []string {
			out := slices.Clone(base)
			for n := range r.Intn(4) {
				mark := who + string(rune('0'+n)) + "Q"
				at := r.Intn(len(out) + 1)
				switch r.Intn(3) {
				case 0:
					out = slices.Insert(out, at, mark)
					added = append(added, mark)
				case 1:
					if at < len(out) && !strings.Contains(out[at], "Q") {
						out[at] += " " + mark
						added = append(added, mark)
					}
				case 2:
					if at < len(out) && !strings.Contains(out[at], "Q") {
						out = slices.Delete(out, at, at+1)
					}
				}
			}
			return out
		}
		b := strings.Join(base, "\n")
		x, y := strings.Join(change("x"), "\n"), strings.Join(change("y"), "\n")
		got := Text(b, x, y)
		for _, mark := range added {
			if strings.Count(got, mark) != 1 {
				t.Fatalf("round %d: %s is there %d times\nbase %q\nx %q\ny %q\ngot %q",
					round, mark, strings.Count(got, mark), b, x, y, got)
			}
		}
		if max := strings.Count(x, "abc") + strings.Count(y, "abc"); strings.Count(got, "abc") > max {
			t.Fatalf("round %d: text repeated: %q", round, got)
		}
	}
}

func TestMatchIsACommonRun(t *testing.T) {
	r := rand.New(rand.NewSource(2))
	some := func() []string {
		out := make([]string, r.Intn(14))
		for i := range out {
			out[i] = string(rune('a' + r.Intn(4)))
		}
		return out
	}
	for range 5000 {
		a, b := some(), some()
		// The longest there is, worked out the slow way.
		best := make([][]int, len(a)+1)
		for i := range best {
			best[i] = make([]int, len(b)+1)
		}
		for i := range a {
			for j := range b {
				best[i+1][j+1] = max(best[i][j+1], best[i+1][j])
				if a[i] == b[j] {
					best[i+1][j+1] = best[i][j] + 1
				}
			}
		}
		last, n := -1, 0
		for i, j := range match(a, b) {
			if j < 0 {
				continue
			}
			if j <= last || a[i] != b[j] {
				t.Fatalf("%v %v: not a common run: %v", a, b, match(a, b))
			}
			last = j
			n++
		}
		if n != best[len(a)][len(b)] {
			t.Fatalf("%v %v: %d in common, want %d", a, b, n, best[len(a)][len(b)])
		}
	}
}

// A long note rewritten from end to end by both still answers, and at once.
func TestTwoRewrites(t *testing.T) {
	long := func(word string) string { return strings.Repeat(word+" og mere\n", 20_000) }
	if got := Text(long("a"), long("b"), long("c")); !strings.Contains(got, "b") || !strings.Contains(got, "c") {
		t.Error("one of the two is gone")
	}
}
