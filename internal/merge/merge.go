// Package merge puts two people's changes to the same text together.
//
// A note is saved whole, on every typing pause. With two people in it, that meant
// the last save won and the other one's words were gone. Given the text both of them
// started from, what each of them did can be told apart, and nearly always they did
// it in different places.
//
// The rule where they did not: nothing anybody wrote is thrown away. A line one
// removed and the other wrote in stays; two different words in the same place are
// both kept. That can read oddly, and it can be put right by the person looking at
// it — a sentence that is gone cannot.
package merge

import (
	"regexp"
	"slices"
	"strings"
)

// Text returns theirs with the changes that turned base into mine made to it.
func Text(base, theirs, mine string) string {
	switch {
	case theirs == base || theirs == mine:
		return mine
	case mine == base:
		return theirs
	}
	return strings.Join(three(lines(base), lines(theirs), lines(mine), mergeLines), "\n")
}

func lines(s string) []string { return strings.Split(s, "\n") }

// three walks the parts neither side touched, and hands what lies between them to
// resolve.
func three(base, theirs, mine []string, resolve func(b, t, m []string) []string) []string {
	inTheirs, inMine := match(base, theirs), match(base, mine)
	var out []string
	b, t, m := 0, 0, 0
	for i := range base {
		if inTheirs[i] < 0 || inMine[i] < 0 {
			continue
		}
		out = append(out, settle(base[b:i], theirs[t:inTheirs[i]], mine[m:inMine[i]], resolve)...)
		out = append(out, base[i])
		b, t, m = i+1, inTheirs[i]+1, inMine[i]+1
	}
	return append(out, settle(base[b:], theirs[t:], mine[m:], resolve)...)
}

// settle answers what needs no weighing: only one side changed it, or both did the
// same.
func settle(b, t, m []string, resolve func(b, t, m []string) []string) []string {
	switch {
	case slices.Equal(t, b) || slices.Equal(t, m):
		return m
	case slices.Equal(m, b):
		return t
	}
	return resolve(b, t, m)
}

func mergeLines(b, t, m []string) []string {
	switch {
	case len(t) == 0:
		return m
	case len(m) == 0:
		return t
	case strings.TrimSpace(strings.Join(b, "")) == "":
		// Nothing was there, or an empty line: two new lines rather than one of both.
		return both(t, m, "\n")
	case len(b) == len(t) && len(b) == len(m):
		// The same lines, each changed in place: two neighbours in a checklist, one
		// ticked by each person.
		var out []string
		for i := range b {
			out = append(out, settle(b[i:i+1], t[i:i+1], m[i:i+1], mergeLine)...)
		}
		return out
	}
	return mergeWords(b, t, m)
}

func mergeLine(b, t, m []string) []string {
	if strings.TrimSpace(b[0]) == "" {
		return both(t, m, "\n")
	}
	return mergeWords(b, t, m)
}

// mergeWords goes inside the lines.
func mergeWords(b, t, m []string) []string {
	merged := three(words(b), words(t), words(m), func(b, t, m []string) []string {
		switch {
		case len(t) == 0:
			return m
		case len(m) == 0:
			return t
		}
		return both(t, m, "")
	})
	return lines(strings.Join(merged, ""))
}

// both keeps the two, unless one is the other with more written after it. That is one
// person's sentence, seen twice: a save that got through although its answer did not,
// followed by the next one.
func both(t, m []string, sep string) []string {
	theirs, mine := strings.Join(t, sep), strings.Join(m, sep)
	switch {
	case strings.HasPrefix(mine, theirs):
		return m
	case strings.HasPrefix(theirs, mine):
		return t
	}
	return slices.Concat(t, m)
}

// A checkbox is one mark, so that ticking it is a change of that and of nothing
// beside it.
var word = regexp.MustCompile(`\[[ xX]\]|[\p{L}\p{N}]+|\n|[^\S\n]+|.`)

func words(l []string) []string { return word.FindAllString(strings.Join(l, "\n"), -1) }

// maxEdits bounds the work. Two versions further apart than this are not a pause in
// somebody's typing, and what differs is then treated as rewritten.
const maxEdits = 2000

// match says where in b each element of a is found again, or -1. Myers' algorithm:
// the longest common run of elements, quick when little has changed.
func match(a, b []string) []int {
	at := make([]int, len(a))
	for i := range at {
		at[i] = -1
	}
	start := 0
	for start < len(a) && start < len(b) && a[start] == b[start] {
		at[start] = start
		start++
	}
	endA, endB := len(a), len(b)
	for endA > start && endB > start && a[endA-1] == b[endB-1] {
		endA--
		endB--
		at[endA] = endB
	}
	x, y := a[start:endA], b[start:endB]
	if len(x) == 0 || len(y) == 0 {
		return at
	}

	// furthest[k+off] is how far along x the best path on diagonal k has come. Each
	// round is kept, to walk back through.
	limit := min(len(x)+len(y), maxEdits)
	off := limit + 1
	furthest := make([]int, 2*limit+3)
	var rounds [][]int
	for d := 0; d <= limit; d++ {
		rounds = append(rounds, slices.Clone(furthest[off-d-1:off+d+2]))
		for k := -d; k <= d; k += 2 {
			i := furthest[off+k-1] + 1
			if k == -d || (k != d && furthest[off+k-1] < furthest[off+k+1]) {
				i = furthest[off+k+1]
			}
			j := i - k
			for i < len(x) && j < len(y) && x[i] == y[j] {
				i++
				j++
			}
			furthest[off+k] = i
			if i >= len(x) && j >= len(y) {
				walkBack(rounds, len(x), len(y), func(i, j int) { at[start+i] = start + j })
				return at
			}
		}
	}
	return at
}

func walkBack(rounds [][]int, i, j int, found func(i, j int)) {
	for d := len(rounds) - 1; d >= 0; d-- {
		// The round as it was before step d; diagonal k sits at k+d+1.
		before := func(k int) int { return rounds[d][k+d+1] }
		k := i - j
		from := k - 1
		if k == -d || (k != d && before(k-1) < before(k+1)) {
			from = k + 1
		}
		fromI := before(from)
		fromJ := fromI - from
		for i > max(fromI, 0) && j > max(fromJ, 0) {
			// Down the diagonal, for as long as the two are the same.
			if d > 0 && (i == fromI || j == fromJ) {
				break
			}
			i--
			j--
			found(i, j)
		}
		if d == 0 {
			return
		}
		i, j = fromI, fromJ
	}
}
