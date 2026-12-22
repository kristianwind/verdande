package ics

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func zone(t *testing.T, name string) *time.Location {
	t.Helper()
	loc, err := time.LoadLocation(name)
	if err != nil {
		t.Fatal(err)
	}
	return loc
}

// file wraps events in what stands around them.
func file(lines ...string) string {
	return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + strings.Join(lines, "\r\n") + "\r\nEND:VCALENDAR\r\n"
}

func event(lines ...string) string {
	return "BEGIN:VEVENT\r\nUID:en@example.dk\r\nSUMMARY:Møde\r\n" + strings.Join(lines, "\r\n") + "\r\nEND:VEVENT"
}

// read is what somebody in Copenhagen sees between two days, one line per event.
func read(t *testing.T, from, to, body string) []string {
	t.Helper()
	cal, err := ParseCalendar(body, zone(t, "Europe/Copenhagen"), from, to)
	if err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, e := range cal.Events {
		switch {
		case !e.AllDay:
			out = append(out, e.StartsAt[:16]+"-"+e.EndsAt[11:16])
		case e.StartDay == e.EndDay:
			out = append(out, e.StartDay)
		default:
			out = append(out, e.StartDay+".."+e.EndDay)
		}
	}
	return out
}

func same(t *testing.T, got []string, want ...string) {
	t.Helper()
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Errorf("got  %v\nwant %v", got, want)
	}
}

// Everything a file says once, in the shapes it is found in.
func TestASingleEventIsPlacedOnTheReadersClock(t *testing.T) {
	for name, c := range map[string]struct {
		lines []string
		want  string
	}{
		"utc":        {[]string{"DTSTART:20260825T120000Z", "DTEND:20260825T133000Z"}, "2026-08-25T14:00-15:30"},
		"utc winter": {[]string{"DTSTART:20261225T120000Z", "DTEND:20261225T133000Z"}, "2026-12-25T13:00-14:30"},
		// 23:30 UTC is the next day in Copenhagen, and that is the day it is on.
		"utc over midnight": {[]string{"DTSTART:20260825T223000Z", "DTEND:20260825T233000Z"}, "2026-08-26T00:30-01:30"},
		"named zone":        {[]string{"DTSTART;TZID=America/New_York:20260826T090000", "DTEND;TZID=America/New_York:20260826T100000"}, "2026-08-26T15:00-16:00"},
		"quoted zone":       {[]string{`DTSTART;TZID="Europe/London":20260826T090000`, `DTEND;TZID="Europe/London":20260826T100000`}, "2026-08-26T10:00-11:00"},
		"windows zone":      {[]string{"DTSTART;TZID=GMT Standard Time:20260826T090000", "DTEND;TZID=GMT Standard Time:20260826T100000"}, "2026-08-26T10:00-11:00"},
		"prefixed zone":     {[]string{"DTSTART;TZID=/freeassociation.sourceforge.net/Europe/London:20260826T090000", "DURATION:PT1H"}, "2026-08-26T10:00-11:00"},
		"no zone":           {[]string{"DTSTART:20260826T090000", "DTEND:20260826T100000"}, "2026-08-26T09:00-10:00"},
		"unknown zone":      {[]string{"DTSTART;TZID=Intet Sted:20260826T090000", "DTEND;TZID=Intet Sted:20260826T100000"}, "2026-08-26T09:00-10:00"},
		// Never the zone this process happens to run in.
		"local":           {[]string{"DTSTART;TZID=Local:20260826T090000", "DTEND;TZID=Local:20260826T100000"}, "2026-08-26T09:00-10:00"},
		"end before":      {[]string{"DTEND:20260826T100000", "DTSTART:20260826T090000"}, "2026-08-26T09:00-10:00"},
		"duration":        {[]string{"DTSTART:20260826T090000", "DURATION:PT1H30M"}, "2026-08-26T09:00-10:30"},
		"no end":          {[]string{"DTSTART:20260826T090000"}, "2026-08-26T09:00-09:00"},
		"one day":         {[]string{"DTSTART;VALUE=DATE:20260824", "DTEND;VALUE=DATE:20260825"}, "2026-08-24"},
		"one day, no end": {[]string{"DTSTART;VALUE=DATE:20260824"}, "2026-08-24"},
		"ends as begins":  {[]string{"DTSTART;VALUE=DATE:20260824", "DTEND;VALUE=DATE:20260824"}, "2026-08-24"},
		"several days":    {[]string{"DTSTART;VALUE=DATE:20260901", "DTEND;VALUE=DATE:20260904"}, "2026-09-01..2026-09-03"},
		"days by length":  {[]string{"DTSTART;VALUE=DATE:20260901", "DURATION:P3D"}, "2026-09-01..2026-09-03"},
		"called off":      {[]string{"DTSTART:20260826T090000", "STATUS:CANCELLED"}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			got := read(t, "2026-01-01", "2026-12-31", file(event(c.lines...)))
			same(t, got, strings.Fields(c.want)...)
		})
	}
}

// Something that runs to midnight is on the day it began, and not on the next as well.
func TestMidnightBelongsToTheEveningBefore(t *testing.T) {
	cal, err := ParseCalendar(file(event("DTSTART:20260826T200000", "DTEND:20260827T000000")),
		zone(t, "Europe/Copenhagen"), "2026-08-01", "2026-08-31")
	if err != nil {
		t.Fatal(err)
	}
	if e := cal.Events[0]; e.StartDay != "2026-08-26" || e.EndDay != "2026-08-26" {
		t.Errorf("%s to %s", e.StartDay, e.EndDay)
	}
}

func TestRepetitionIsWrittenOut(t *testing.T) {
	const weekly = "DTSTART;TZID=Europe/Copenhagen:20261005T090000"
	const hour = "DURATION:PT1H"
	for name, c := range map[string]struct {
		from, to string
		body     string
		want     []string
	}{
		// Nine is nine on both sides of the day the clocks change.
		"across the clock change": {"2026-10-12", "2026-11-02",
			event(weekly, hour, "RRULE:FREQ=WEEKLY"),
			[]string{"2026-10-12T09:00-10:00", "2026-10-19T09:00-10:00", "2026-10-26T09:00-10:00", "2026-11-02T09:00-10:00"}},
		// Clocks change a week later in New York: nine there is 14 here for that week.
		"in the zone it was written in": {"2026-10-19", "2026-11-02",
			event("DTSTART;TZID=Eastern Standard Time:20261005T090000", hour, "RRULE:FREQ=WEEKLY"),
			[]string{"2026-10-19T15:00-16:00", "2026-10-26T14:00-15:00", "2026-11-02T15:00-16:00"}},
		"two days a week": {"2026-10-05", "2026-10-14",
			event(weekly, hour, "RRULE:FREQ=WEEKLY;BYDAY=MO,WE"),
			[]string{"2026-10-05T09:00-10:00", "2026-10-07T09:00-10:00", "2026-10-12T09:00-10:00", "2026-10-14T09:00-10:00"}},
		"a number of times": {"2026-10-01", "2026-12-31",
			event(weekly, hour, "RRULE:FREQ=WEEKLY;COUNT=2"),
			[]string{"2026-10-05T09:00-10:00", "2026-10-12T09:00-10:00"}},
		// Counted from the beginning, not from where the window starts.
		"a number of times, seen late": {"2026-10-12", "2026-12-31",
			event(weekly, hour, "RRULE:FREQ=WEEKLY;COUNT=2"),
			[]string{"2026-10-12T09:00-10:00"}},
		"until a moment": {"2026-10-01", "2026-12-31",
			event(weekly, hour, "RRULE:FREQ=WEEKLY;UNTIL=20261012T070000Z"),
			[]string{"2026-10-05T09:00-10:00", "2026-10-12T09:00-10:00"}},
		"until a day, and that day too": {"2026-10-01", "2026-12-31",
			event(weekly, hour, "RRULE:FREQ=WEEKLY;UNTIL=20261012"),
			[]string{"2026-10-05T09:00-10:00", "2026-10-12T09:00-10:00"}},
		"the last friday": {"2026-10-01", "2026-12-31",
			event("DTSTART;VALUE=DATE:20261030", "RRULE:FREQ=MONTHLY;BYDAY=-1FR"),
			[]string{"2026-10-30", "2026-11-27", "2026-12-25"}},
		"a birthday from long ago": {"2026-01-01", "2026-12-31",
			event("DTSTART;VALUE=DATE:19520605", "RRULE:FREQ=YEARLY"),
			[]string{"2026-06-05"}},
		"one that began before the window": {"2026-10-07", "2026-10-07",
			event("DTSTART;VALUE=DATE:20261005", "DURATION:P3D", "RRULE:FREQ=WEEKLY;COUNT=2"),
			[]string{"2026-10-05..2026-10-07"}},
		"without the ones taken out": {"2026-10-05", "2026-10-26",
			event(weekly, hour, "RRULE:FREQ=WEEKLY",
				"EXDATE;TZID=Europe/Copenhagen:20261012T090000,20261019T090000"),
			[]string{"2026-10-05T09:00-10:00", "2026-10-26T09:00-10:00"}},
		"taken out in utc, and by day": {"2026-10-05", "2026-10-26",
			event(weekly, hour, "RRULE:FREQ=WEEKLY",
				"EXDATE:20261012T070000Z", "EXDATE;VALUE=DATE:20261019"),
			[]string{"2026-10-05T09:00-10:00", "2026-10-26T09:00-10:00"}},
		"with extra dates": {"2026-10-01", "2026-10-31",
			event(weekly, hour, "RDATE;TZID=Europe/Copenhagen:20261008T130000",
				"RDATE;VALUE=PERIOD:20261009T110000Z/PT1H"),
			[]string{"2026-10-05T09:00-10:00", "2026-10-08T13:00-14:00", "2026-10-09T13:00-14:00"}},
		// The replacement stands first in the file, as it well may.
		"with one moved": {"2026-10-05", "2026-10-19",
			event("RECURRENCE-ID;TZID=Europe/Copenhagen:20261012T090000",
				"DTSTART;TZID=Europe/Copenhagen:20261013T140000", hour) + "\r\n" +
				event(weekly, hour, "RRULE:FREQ=WEEKLY"),
			[]string{"2026-10-13T14:00-15:00", "2026-10-05T09:00-10:00", "2026-10-19T09:00-10:00"}},
		"with one called off": {"2026-10-05", "2026-10-19",
			event(weekly, hour, "RRULE:FREQ=WEEKLY") + "\r\n" +
				event("RECURRENCE-ID:20261012T070000Z", weekly, "STATUS:CANCELLED"),
			[]string{"2026-10-05T09:00-10:00", "2026-10-19T09:00-10:00"}},
		"a rule nobody can read": {"2026-10-01", "2026-12-31",
			event(weekly, hour, "RRULE:FREQ=NOGET"),
			[]string{"2026-10-05T09:00-10:00"}},
		"every second": {"2026-10-01", "2026-12-31",
			event(weekly, hour, "RRULE:FREQ=SECONDLY"),
			[]string{"2026-10-05T09:00-10:00"}},
	} {
		t.Run(name, func(t *testing.T) {
			same(t, read(t, c.from, c.to, file(c.body)), c.want...)
		})
	}
}

// Outlook calls zones what it likes and describes them. The description is enough.
func TestAZoneIsFoundFromItsDescription(t *testing.T) {
	described := func(standard, daylight string) string {
		s := "BEGIN:VTIMEZONE\r\nTZID:Customized Time Zone\r\n" +
			"BEGIN:STANDARD\r\nDTSTART:16010101T030000\r\nTZOFFSETFROM:" + daylight + "\r\nTZOFFSETTO:" + standard + "\r\nEND:STANDARD\r\n"
		if daylight != standard {
			s += "BEGIN:DAYLIGHT\r\nDTSTART:16010101T020000\r\nTZOFFSETFROM:" + standard + "\r\nTZOFFSETTO:" + daylight + "\r\nEND:DAYLIGHT\r\n"
		}
		return s + "END:VTIMEZONE"
	}
	summer := event("DTSTART;TZID=Customized Time Zone:20260826T120000", "DURATION:PT1H")
	winter := event("DTSTART;TZID=Customized Time Zone:20260126T120000", "DURATION:PT1H")

	for name, c := range map[string]struct {
		standard, daylight string
		winter, summer     string
	}{
		"the reader's own":        {"+0100", "+0200", "2026-01-26T12:00-13:00", "2026-08-26T12:00-13:00"},
		"somewhere else":          {"-0500", "-0400", "2026-01-26T18:00-19:00", "2026-08-26T18:00-19:00"},
		"with no summer time":     {"+0530", "+0530", "2026-01-26T07:30-08:30", "2026-08-26T08:30-09:30"},
		"south of the equator":    {"+1000", "+1100", "2026-01-26T02:00-03:00", "2026-08-26T04:00-05:00"},
		"nowhere that is in here": {"-0330", "-0130", "2026-01-26T16:30-17:30", "2026-08-26T17:30-18:30"},
	} {
		t.Run(name, func(t *testing.T) {
			same(t, read(t, "2026-01-01", "2026-12-31", file(described(c.standard, c.daylight), winter, summer)),
				c.winter, c.summer)
		})
	}
}

// Every name in the table has to be one Go can find, or it is a row that does nothing.
func TestEveryWindowsZoneExists(t *testing.T) {
	for windows, iana := range windowsZones {
		if _, err := time.LoadLocation(iana); err != nil {
			t.Errorf("%s: %v", windows, err)
		}
		if windows != strings.ToLower(windows) {
			t.Errorf("%s is never found: the names are looked up in lower case", windows)
		}
	}
}

func TestWhatTheFileSaysAboutItself(t *testing.T) {
	cal, err := ParseCalendar("\ufeff"+file(
		"X-WR-CALNAME:Klub\\, 1. hold",
		"X-APPLE-CALENDAR-COLOR:#FF2968FF",
		// An alarm has a summary and a length of its own.
		event("DTSTART:20260826T090000", "DURATION:PT1H", `LOCATION:Hal 2\, Aalborg`,
			"URL:https://example.dk/k", "BEGIN:VALARM", "SUMMARY:Alarm", "DURATION:PT5M", "UID:x", "END:VALARM"),
		"BEGIN:VEVENT\r\nSUMMARY:Uden uid og uden start\r\nEND:VEVENT",
		"BEGIN:VEVENT\r\nUID:lang\r\nDTSTART:20260827T090000\r\nSUMMARY:Foldet over to lin\r\n jer\r\nEND:VEVENT",
	), zone(t, "Europe/Copenhagen"), "2026-08-01", "2026-08-31")
	if err != nil {
		t.Fatal(err)
	}
	if cal.Name != "Klub, 1. hold" || cal.Colour != "#ff2968" {
		t.Errorf("name %q, colour %q", cal.Name, cal.Colour)
	}
	if len(cal.Events) != 2 {
		t.Fatalf("%d events", len(cal.Events))
	}
	want := Event{
		UID: "en@example.dk", Summary: "Møde", Location: "Hal 2, Aalborg", URL: "https://example.dk/k",
		StartsAt: "2026-08-26T09:00:00+02:00", EndsAt: "2026-08-26T10:00:00+02:00",
		StartDay: "2026-08-26", EndDay: "2026-08-26",
	}
	if cal.Events[0] != want {
		t.Errorf("got  %+v\nwant %+v", cal.Events[0], want)
	}
	if cal.Events[1].Summary != "Foldet over to linjer" {
		t.Errorf("the folded line came out as %q", cal.Events[1].Summary)
	}
}

func TestAColourIsAColour(t *testing.T) {
	for in, want := range map[string]string{
		"#0b8043": "#0b8043", "#0B8043FF": "#0b8043",
		"red": "", "#fff": "", "": "", "#12345g": "", "#123456;x": "",
	} {
		if got := hexColour(in); got != want {
			t.Errorf("%q became %q, want %q", in, got, want)
		}
	}
}

// The file is fetched with nobody watching, so nothing in it may stop the rest — and a
// page that is not a calendar must be told apart from an empty one, or a sign-in form
// would wipe what was there.
func TestRubbishIsRefusedOrSkipped(t *testing.T) {
	home := zone(t, "Europe/Copenhagen")
	for _, body := range []string{"", "ikke en kalender", "<html><body>Log ind</body></html>"} {
		if _, err := ParseCalendar(body, home, "2026-01-01", "2026-12-31"); !errors.Is(err, ErrNotACalendar) {
			t.Errorf("%q: %v", body, err)
		}
	}
	for _, body := range []string{
		file(), "BEGIN:VCALENDAR", "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\nEND:VEVENT\r\nEND:X",
		file(event("DTSTART:x")), file(event("DTSTART:2026")), file(event("DTSTART:20261399")),
		file(event("DTSTART:"), event("DTSTART;TZID=:20260101T0900")),
	} {
		cal, err := ParseCalendar(body, home, "2026-01-01", "2026-12-31")
		if err != nil || len(cal.Events) != 0 {
			t.Errorf("%q: %d events, %v", body, len(cal.Events), err)
		}
	}
	for _, line := range []string{
		"DURATION:P", "DURATION:PT", "DURATION:-PT1H", "DURATION:P99999999999D", "DURATION:1H",
		"DTEND:20250101T000000", "RRULE:", "RRULE:FREQ=DAILY;INTERVAL=-1;COUNT=0", "EXDATE:,,", "RDATE:/",
		"RRULE:FREQ=YEARLY;BYMONTH=99", "RECURRENCE-ID:x",
	} {
		if got := read(t, "2026-08-26", "2026-08-26", file(event("DTSTART:20260826T090000", line))); len(got) != 1 {
			t.Errorf("%s: %v", line, got)
		}
	}
}

// A short file can ask for a great deal of work. It gets an end, and an error that says
// why, rather than a server that is busy for an hour.
func TestThereIsAnEndToIt(t *testing.T) {
	home := zone(t, "Europe/Copenhagen")
	started := time.Now()

	var many strings.Builder
	for i := range 80 {
		fmt.Fprintf(&many, "BEGIN:VEVENT\r\nUID:%d\r\nDTSTART:20200101T090000\r\nRRULE:FREQ=DAILY\r\nEND:VEVENT\r\n", i)
	}
	if _, err := ParseCalendar(file(many.String()), home, "2026-01-01", "2026-12-31"); !errors.Is(err, ErrTooMuch) {
		t.Errorf("80 daily events for a year: %v", err)
	}

	defer func(was time.Duration) { expandBudget = was }(expandBudget)
	expandBudget = 50 * time.Millisecond
	many.Reset()
	for i := range 20_000 {
		// The thirtieth of February, looked for every day from 1970.
		fmt.Fprintf(&many, "BEGIN:VEVENT\r\nUID:%d\r\nDTSTART:19700101T090000\r\nRRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30\r\nEND:VEVENT\r\n", i)
	}
	if _, err := ParseCalendar(file(many.String()), home, "2026-01-01", "2026-12-31"); !errors.Is(err, ErrTooMuch) {
		t.Errorf("rules that never come true: %v", err)
	}

	// A picture on an event: one property, folded over very many lines.
	picture := "ATTACH;ENCODING=BASE64:" + strings.Repeat("\r\n "+strings.Repeat("A", 74), 100_000)
	if got := read(t, "2026-08-26", "2026-08-26", file(event("DTSTART:20260826T090000", picture))); len(got) != 1 {
		t.Errorf("%v", got)
	}
	if took := time.Since(started); took > 20*time.Second {
		t.Errorf("it took %s", took)
	}
}
