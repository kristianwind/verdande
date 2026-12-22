package ics

import (
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/teambition/rrule-go"
)

// Event is one occurrence of a VEVENT, reduced to what a grid needs — the same
// shape the Google side already stores, so the two arrive in the database
// identically.
//
// Days at both ends, inclusive, because that is the question a grid asks: which
// cells does this cover. A timed event has its moments written in the reader's own
// time zone, offset and all, and its days are the days it is on *there*.
type Event struct {
	UID      string
	Summary  string
	Location string
	URL      string
	AllDay   bool
	StartsAt string // RFC3339, empty for an all-day event
	EndsAt   string
	StartDay string // YYYY-MM-DD
	EndDay   string
}

// Subscribed is what an .ics file somebody subscribed to says.
//
// Its own name rather than `Calendar`: that one is the *writing* side — what
// verdande publishes as a feed — and the two are different documents that happen
// to share a format. One name for both would be a promise that a round trip
// through this package is lossless, which it is not and does not need to be.
type Subscribed struct {
	Name   string
	Colour string // "#rrggbb", or empty when the file says nothing usable
	Events []Event
}

var (
	// ErrNotACalendar is a page that is not an .ics file: a sign-in form, a "moved"
	// notice, the web page a calendar is shown on. All of them answer 200.
	ErrNotACalendar = errors.New("ics: that is not a calendar")
	// ErrTooMuch is a file with more in it than anybody can look at, or one whose
	// rules take longer to work out than they are worth.
	ErrTooMuch = errors.New("ics: that calendar holds too much")
)

const (
	dayLayout = "2006-01-02"
	// maxOccurrences bounds what one file may become. Fifteen months of a very full
	// calendar is a few thousand.
	maxOccurrences = 20_000
)

// expandBudget bounds the time spent on rules. A file is somebody else's, and a rule
// can be written that is short to state and long to work out.
var expandBudget = 5 * time.Second

// ParseCalendar reads an .ics file that somebody subscribed to, and works out what
// happens in it between two days.
//
// Forgiving in the same way ParseVTODO is, and for a sharper reason: this file was
// written by somebody else's software and is fetched on a schedule with nobody
// watching. One property this does not understand must not cost the other four
// hundred events in the file — so anything unrecognised is skipped, and an event
// without a uid or a start is dropped rather than stored half-made.
//
// `home` is where the reader is. Every timed event is placed on their clock, and a
// time the file gives without a zone is taken to be on it already, which is what the
// format means by leaving it out.
//
// Repeating events are written out one by one, because that is the only form a grid
// can draw. Occurrences that were moved are where they were moved to, and the ones
// that were called off are gone. A change that applies to "this and everything after"
// is read as applying to the one occurrence it names; almost nobody writes them, and
// the programs that offer the choice split the series in two instead.
func ParseCalendar(body string, home *time.Location, from, to string) (Subscribed, error) {
	first, err := time.Parse(dayLayout, from)
	if err != nil {
		return Subscribed{}, err
	}
	last, err := time.Parse(dayLayout, to)
	if err != nil {
		return Subscribed{}, err
	}

	cal, raw, zones, err := readFile(body, home)
	if err != nil {
		return Subscribed{}, err
	}
	r := &reader{
		home: home, zones: zones, from: from, to: to,
		// Slack at both ends: a day here is not the same span as a day in the zone the
		// event was written in. What falls outside is thrown away when it is placed.
		until: last.AddDate(0, 0, 2),
		since: first.AddDate(0, 0, -2),
		stop:  time.Now().Add(expandBudget),
	}

	// What replaces a single occurrence, gathered first: the replacement may well
	// stand before the event it belongs to.
	replaced := map[string]*skips{}
	for i := range raw {
		if e := &raw[i]; e.uid != "" && e.replaces.value != "" {
			if replaced[e.uid] == nil {
				replaced[e.uid] = &skips{}
			}
			r.skip(replaced[e.uid], e.replaces)
		}
	}

	for i := range raw {
		e := &raw[i]
		if e.uid == "" || e.cancelled {
			continue
		}
		var gone *skips
		if e.replaces.value == "" {
			gone = replaced[e.uid]
		}
		if err := r.place(&cal, e, gone); err != nil {
			return Subscribed{}, err
		}
	}
	return cal, nil
}

// property is one line's value and what was said about it.
type property struct{ params, value string }

// rawEvent is a VEVENT as it stands in the file.
type rawEvent struct {
	uid, summary, location, url string

	start, end property
	duration   string
	rules      []string
	also, not  []property // RDATE and EXDATE
	replaces   property   // RECURRENCE-ID
	cancelled  bool
}

// readFile takes the file apart without interpreting any times.
func readFile(body string, home *time.Location) (Subscribed, []rawEvent, *zones, error) {
	var cal Subscribed
	var events []rawEvent
	zones := &zones{home: home, written: map[string]writtenZone{}, known: map[string]*time.Location{}}

	// What is open, outermost first. An event can hold an alarm, with a summary and a
	// duration of its own that say nothing about the event.
	var open []string
	var event rawEvent
	var zoneName string
	var zone writtenZone
	seen := false

	for _, line := range unfold(strings.TrimPrefix(body, "\ufeff")) {
		name, params, value := splitLine(line)
		name, value = strings.ToUpper(name), strings.TrimSpace(value)

		switch name {
		case "BEGIN":
			kind := strings.ToUpper(value)
			open = append(open, kind)
			switch kind {
			case "VCALENDAR":
				seen = true
			case "VEVENT":
				event = rawEvent{}
			case "VTIMEZONE":
				zoneName, zone = "", writtenZone{}
			}
			continue
		case "END":
			if len(open) == 0 {
				continue
			}
			switch open[len(open)-1] {
			case "VEVENT":
				events = append(events, event)
			case "VTIMEZONE":
				if zoneName != "" {
					zones.written[zoneName] = zone
				}
			}
			open = open[:len(open)-1]
			continue
		}

		inside := ""
		if len(open) > 0 {
			inside = open[len(open)-1]
		}
		switch inside {
		case "VCALENDAR":
			switch name {
			// What every publisher uses to say what the calendar is called. The
			// standard got a property for it later, and few write it.
			case "X-WR-CALNAME":
				cal.Name = unescape(value)
			case "NAME":
				if cal.Name == "" {
					cal.Name = unescape(value)
				}
			case "X-APPLE-CALENDAR-COLOR", "COLOR":
				if c := hexColour(value); c != "" {
					cal.Colour = c
				}
			}
		case "VTIMEZONE":
			switch name {
			case "TZID":
				zoneName = value
			case "X-LIC-LOCATION":
				zone.location = value
			}
		case "STANDARD", "DAYLIGHT":
			if name == "TZOFFSETTO" {
				if by, ok := readOffset(value); ok {
					// The last one written. A zone can carry its whole history, and it is
					// written oldest first.
					if inside == "STANDARD" {
						zone.standard, zone.hasStandard = by, true
					} else {
						zone.daylight, zone.hasDaylight = by, true
					}
				}
			}
		case "VEVENT":
			at := property{params, value}
			switch name {
			case "UID":
				event.uid = value
			case "SUMMARY":
				event.summary = unescape(value)
			case "LOCATION":
				event.location = unescape(value)
			case "URL":
				event.url = value
			case "DTSTART":
				event.start = at
			case "DTEND":
				event.end = at
			case "DURATION":
				event.duration = value
			case "RRULE":
				event.rules = append(event.rules, value)
			case "RDATE":
				event.also = append(event.also, at)
			case "EXDATE":
				event.not = append(event.not, at)
			case "RECURRENCE-ID":
				event.replaces = at
			case "STATUS":
				event.cancelled = strings.EqualFold(value, "CANCELLED")
			}
		}
	}
	if !seen {
		return cal, nil, nil, ErrNotACalendar
	}
	return cal, events, zones, nil
}

// reader places events on a grid.
type reader struct {
	home         *time.Location
	zones        *zones
	from, to     string
	since, until time.Time
	stop         time.Time
}

// skips is which occurrences of a series do not happen where the rule puts them.
type skips struct {
	moments map[int64]bool
	days    map[string]bool
}

func (r *reader) skip(s *skips, p property) {
	for _, one := range strings.Split(p.value, ",") {
		at, day, ok := r.zones.moment(property{p.params, one})
		if !ok {
			continue
		}
		if day {
			if s.days == nil {
				s.days = map[string]bool{}
			}
			s.days[at.Format(dayLayout)] = true
			continue
		}
		if s.moments == nil {
			s.moments = map[int64]bool{}
		}
		s.moments[at.Unix()] = true
	}
}

func (s *skips) has(at time.Time) bool {
	return s != nil && (s.moments[at.Unix()] || s.days[at.Format(dayLayout)])
}

// place writes one event, or every occurrence of it, into the calendar.
func (r *reader) place(cal *Subscribed, e *rawEvent, replaced *skips) error {
	start, allDay, ok := r.zones.moment(e.start)
	if !ok {
		return nil
	}
	length := r.length(e, start, allDay)

	var not skips
	for _, p := range e.not {
		r.skip(&not, p)
	}

	for _, at := range r.occurrences(e, start, allDay, length) {
		if not.has(at) || replaced.has(at) {
			continue
		}
		if len(cal.Events) >= maxOccurrences {
			return ErrTooMuch
		}
		one := Event{UID: e.uid, Summary: e.summary, Location: e.location, URL: e.url, AllDay: allDay}
		if allDay {
			one.StartDay = at.Format(dayLayout)
			// Exclusive in the file: a one-day event ends the next morning. Inclusive
			// here, or every all-day event would cover one cell too many — and a public
			// holiday would eat the day after it.
			one.EndDay = max(at.Add(length).AddDate(0, 0, -1).Format(dayLayout), one.StartDay)
		} else {
			begins, ends := at.In(r.home), at.Add(length).In(r.home)
			one.StartsAt, one.EndsAt = begins.Format(time.RFC3339), ends.Format(time.RFC3339)
			one.StartDay = begins.Format(dayLayout)
			// Something that runs to midnight is over the evening before, as far as a
			// grid is concerned. The Google side does the same.
			if ends.After(begins) && ends.Hour() == 0 && ends.Minute() == 0 && ends.Second() == 0 {
				ends = ends.AddDate(0, 0, -1)
			}
			one.EndDay = max(ends.Format(dayLayout), one.StartDay)
		}
		if one.EndDay >= r.from && one.StartDay <= r.to {
			cal.Events = append(cal.Events, one)
		}
	}
	// Between events rather than inside one, so what bounds a single rule is that it
	// cannot repeat by the hour; see occurrences.
	if time.Now().After(r.stop) {
		return ErrTooMuch
	}
	return nil
}

// length is how long the event lasts. Never negative, and never nothing for a day.
func (r *reader) length(e *rawEvent, start time.Time, allDay bool) time.Duration {
	var length time.Duration
	if end, endDay, ok := r.zones.moment(e.end); ok && endDay == allDay {
		length = end.Sub(start)
	} else if e.duration != "" {
		length = readDuration(e.duration)
	}
	if allDay {
		return max(length, 24*time.Hour)
	}
	return max(length, 0)
}

// occurrences is when the event starts, every time it does inside the window.
//
// Counted in the event's own zone, so nine o'clock stays nine o'clock when the
// clocks change — also when the reader is somewhere they change on another date.
func (r *reader) occurrences(e *rawEvent, start time.Time, allDay bool, length time.Duration) []time.Time {
	out := []time.Time{start}
	for _, rule := range e.rules {
		option, err := rrule.StrToROptionInLocation("RRULE:"+strings.TrimPrefix(rule, "RRULE:"), start.Location())
		// A rule this cannot read is an event that happens once: what the file says on
		// its own terms, with the part that was not understood left out. By the hour
		// and finer is the same — no calendar means it, and it is how a short line
		// becomes a million rows.
		if err != nil || option.Freq > rrule.DAILY {
			continue
		}
		option.Dtstart = start
		if !option.Until.IsZero() && !allDay && !strings.Contains(untilOf(rule), "T") {
			// "Until the 31st" includes the 31st, whatever time of day it is at.
			option.Until = option.Until.AddDate(0, 0, 1).Add(-time.Second)
		}
		if option.Until.IsZero() || option.Until.After(r.until) {
			option.Until = r.until
		}
		set, err := rrule.NewRRule(*option)
		if err != nil {
			continue
		}
		next := set.Iterator()
		for n := 0; n < 4*maxOccurrences; n++ {
			at, ok := next()
			if !ok {
				break
			}
			if at.Add(length).After(r.since) {
				out = append(out, at)
			}
		}
	}
	for _, p := range e.also {
		for _, one := range strings.Split(p.value, ",") {
			// A period says when it ends as well; the start is what is needed.
			one, _, _ = strings.Cut(one, "/")
			if at, day, ok := r.zones.moment(property{p.params, one}); ok && day == allDay {
				out = append(out, at)
			}
		}
	}
	slices.SortFunc(out, time.Time.Compare)
	return slices.CompactFunc(out, time.Time.Equal)
}

func untilOf(rule string) string {
	for _, part := range strings.Split(strings.ToUpper(rule), ";") {
		if value, ok := strings.CutPrefix(part, "UNTIL="); ok {
			return value
		}
	}
	return ""
}

// readDuration reads P1W, P2D, PT1H30M and the like. Nothing for what it cannot read.
func readDuration(s string) time.Duration {
	s, ok := strings.CutPrefix(strings.TrimPrefix(strings.ToUpper(strings.TrimSpace(s)), "+"), "P")
	if !ok {
		return 0
	}
	units := map[byte]time.Duration{
		'W': 7 * 24 * time.Hour, 'D': 24 * time.Hour,
		'H': time.Hour, 'M': time.Minute, 'S': time.Second,
	}
	var total time.Duration
	for s != "" {
		if s[0] == 'T' {
			s = s[1:]
			continue
		}
		digits := 0
		for digits < len(s) && s[digits] >= '0' && s[digits] <= '9' {
			digits++
		}
		// Six digits is more than a week in seconds, and short of what overflows.
		if digits == 0 || digits > 6 || digits == len(s) || units[s[digits]] == 0 {
			return 0
		}
		n, _ := strconv.Atoi(s[:digits])
		total += time.Duration(n) * units[s[digits]]
		s = s[digits+1:]
	}
	return total
}

// hexColour takes a colour somebody else wrote and gives back "#rrggbb", or nothing.
// Apple writes eight digits, the last two being how see-through it is.
func hexColour(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if len(s) != 7 && len(s) != 9 || s[0] != '#' {
		return ""
	}
	for _, c := range s[1:] {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return ""
		}
	}
	return s[:7]
}
