package ics

import (
	"strconv"
	"strings"
	"time"
)

// zones finds the time zone a file means by a name.
//
// The names are the hard part. The format lets a file call a zone anything as long
// as it describes it, and Outlook does: "Romance Standard Time" is Copenhagen. So a
// name is looked up as it is, then as Windows' name for it, then with the prefix some
// programs put in front, and at last from the description.
type zones struct {
	home    *time.Location
	written map[string]writtenZone
	known   map[string]*time.Location
}

// writtenZone is the part of a VTIMEZONE that can tell which zone it is.
type writtenZone struct {
	location                 string
	standard, daylight       int // seconds east of UTC
	hasStandard, hasDaylight bool
}

// moment reads a DTSTART or anything shaped like one: 20260821 (a day),
// 20260821T140000Z (UTC), 20260821T140000 with a TZID (a clock somewhere), or without
// one (the reader's own clock).
//
// A day comes back as midnight UTC: it is a day and not a moment, and UTC is where
// adding days to it never meets a change of clocks.
func (z *zones) moment(p property) (at time.Time, day, ok bool) {
	value := strings.ToUpper(strings.TrimSpace(p.value))
	if len(value) == 8 {
		at, err := time.Parse("20060102", value)
		return at, true, err == nil
	}
	if stamp, utc := strings.CutSuffix(value, "Z"); utc {
		at, err := time.Parse("20060102T150405", stamp)
		return at, false, err == nil
	}
	at, err := time.ParseInLocation("20060102T150405", value, z.find(tzid(p.params)))
	// A day written with a clock and marked as a day all the same.
	if err == nil && strings.Contains(strings.ToUpper(p.params), "VALUE=DATE") &&
		!strings.Contains(strings.ToUpper(p.params), "VALUE=DATE-TIME") {
		y, m, d := at.Date()
		return time.Date(y, m, d, 0, 0, 0, 0, time.UTC), true, true
	}
	return at, false, err == nil
}

func tzid(params string) string {
	for _, part := range strings.Split(params, ";") {
		if name, value, ok := strings.Cut(part, "="); ok && strings.EqualFold(name, "TZID") {
			return strings.Trim(value, `"`)
		}
	}
	return ""
}

func (z *zones) find(name string) *time.Location {
	if name == "" {
		return z.home
	}
	if loc := z.known[name]; loc != nil {
		return loc
	}
	loc := z.work(name)
	z.known[name] = loc
	return loc
}

func (z *zones) work(name string) *time.Location {
	written, described := z.written[name]
	for _, candidate := range []string{name, written.location} {
		if loc := named(candidate); loc != nil {
			return loc
		}
	}
	if !described || !written.hasStandard {
		return z.home
	}

	// Only a description. The reader's own zone if it fits, since a calendar somebody
	// subscribes to is mostly about where they are; then one that behaves the same.
	candidates := append([]*time.Location{z.home}, sameOffsets(written)...)
	for _, loc := range candidates {
		if written.fits(loc) {
			return loc
		}
	}
	return time.FixedZone(name, written.standard)
}

// named finds a zone from a name alone, or nil.
func named(name string) *time.Location {
	// "Local" is a name Go knows, and it means wherever this server happens to be.
	if name == "" || strings.EqualFold(name, "Local") {
		return nil
	}
	if iana := windowsZones[strings.ToLower(name)]; iana != "" {
		name = iana
	}
	// "/freeassociation.sourceforge.net/Europe/Copenhagen": the end of it is the name.
	parts := strings.Split(strings.Trim(name, "/"), "/")
	for take := min(len(parts), 3); take > 0; take-- {
		if loc, err := time.LoadLocation(strings.Join(parts[len(parts)-take:], "/")); err == nil {
			return loc
		}
	}
	return nil
}

// fits says whether a zone has the offsets the file describes, this year.
func (w writtenZone) fits(loc *time.Location) bool {
	year := time.Now().Year()
	_, winter := time.Date(year, time.January, 15, 12, 0, 0, 0, loc).Zone()
	_, summer := time.Date(year, time.July, 15, 12, 0, 0, 0, loc).Zone()
	// South of the equator January is the summer.
	low, high := min(winter, summer), max(winter, summer)
	if !w.hasDaylight {
		return low == high && low == w.standard
	}
	return low == min(w.standard, w.daylight) && high == max(w.standard, w.daylight)
}

// sameOffsets is a zone for each pair of offsets that is in ordinary use.
func sameOffsets(w writtenZone) []*time.Location {
	if !w.hasDaylight {
		return nil
	}
	var out []*time.Location
	for _, name := range []string{
		"Europe/London", "Europe/Berlin", "Europe/Helsinki", "America/New_York",
		"America/Chicago", "America/Denver", "America/Los_Angeles", "America/Halifax",
		"Australia/Sydney", "Pacific/Auckland",
	} {
		if loc, err := time.LoadLocation(name); err == nil {
			out = append(out, loc)
		}
	}
	return out
}

// readOffset reads +0100 or -033000 as seconds.
func readOffset(s string) (int, bool) {
	if len(s) != 5 && len(s) != 7 || s[0] != '+' && s[0] != '-' {
		return 0, false
	}
	n, err := strconv.Atoi(s[1:5])
	if err != nil {
		return 0, false
	}
	seconds := n/100*3600 + n%100*60
	if s[0] == '-' {
		seconds = -seconds
	}
	return seconds, true
}

// windowsZones is Windows' names for time zones, from Unicode's table of them
// (windowsZones.xml, the row for the whole world). In lower case, because they are
// looked up that way.
var windowsZones = map[string]string{
	"dateline standard time":          "Etc/GMT+12",
	"utc-11":                          "Etc/GMT+11",
	"aleutian standard time":          "America/Adak",
	"hawaiian standard time":          "Pacific/Honolulu",
	"marquesas standard time":         "Pacific/Marquesas",
	"alaskan standard time":           "America/Anchorage",
	"utc-09":                          "Etc/GMT+9",
	"pacific standard time (mexico)":  "America/Tijuana",
	"utc-08":                          "Etc/GMT+8",
	"pacific standard time":           "America/Los_Angeles",
	"us mountain standard time":       "America/Phoenix",
	"mountain standard time (mexico)": "America/Mazatlan",
	"mountain standard time":          "America/Denver",
	"yukon standard time":             "America/Whitehorse",
	"central america standard time":   "America/Guatemala",
	"central standard time":           "America/Chicago",
	"easter island standard time":     "Pacific/Easter",
	"central standard time (mexico)":  "America/Mexico_City",
	"canada central standard time":    "America/Regina",
	"sa pacific standard time":        "America/Bogota",
	"eastern standard time (mexico)":  "America/Cancun",
	"eastern standard time":           "America/New_York",
	"haiti standard time":             "America/Port-au-Prince",
	"cuba standard time":              "America/Havana",
	"us eastern standard time":        "America/Indianapolis",
	"turks and caicos standard time":  "America/Grand_Turk",
	"paraguay standard time":          "America/Asuncion",
	"atlantic standard time":          "America/Halifax",
	"venezuela standard time":         "America/Caracas",
	"central brazilian standard time": "America/Cuiaba",
	"sa western standard time":        "America/La_Paz",
	"pacific sa standard time":        "America/Santiago",
	"newfoundland standard time":      "America/St_Johns",
	"tocantins standard time":         "America/Araguaina",
	"e. south america standard time":  "America/Sao_Paulo",
	"sa eastern standard time":        "America/Cayenne",
	"argentina standard time":         "America/Buenos_Aires",
	"greenland standard time":         "America/Godthab",
	"montevideo standard time":        "America/Montevideo",
	"magallanes standard time":        "America/Punta_Arenas",
	"saint pierre standard time":      "America/Miquelon",
	"bahia standard time":             "America/Bahia",
	"utc-02":                          "Etc/GMT+2",
	"azores standard time":            "Atlantic/Azores",
	"cape verde standard time":        "Atlantic/Cape_Verde",
	"utc":                             "Etc/UTC",
	"gmt standard time":               "Europe/London",
	"greenwich standard time":         "Atlantic/Reykjavik",
	"sao tome standard time":          "Africa/Sao_Tome",
	"morocco standard time":           "Africa/Casablanca",
	"w. europe standard time":         "Europe/Berlin",
	"central europe standard time":    "Europe/Budapest",
	"romance standard time":           "Europe/Paris",
	"central european standard time":  "Europe/Warsaw",
	"w. central africa standard time": "Africa/Lagos",
	"jordan standard time":            "Asia/Amman",
	"gtb standard time":               "Europe/Bucharest",
	"middle east standard time":       "Asia/Beirut",
	"egypt standard time":             "Africa/Cairo",
	"e. europe standard time":         "Europe/Chisinau",
	"syria standard time":             "Asia/Damascus",
	"west bank standard time":         "Asia/Hebron",
	"south africa standard time":      "Africa/Johannesburg",
	"fle standard time":               "Europe/Kiev",
	"israel standard time":            "Asia/Jerusalem",
	"south sudan standard time":       "Africa/Juba",
	"kaliningrad standard time":       "Europe/Kaliningrad",
	"sudan standard time":             "Africa/Khartoum",
	"libya standard time":             "Africa/Tripoli",
	"namibia standard time":           "Africa/Windhoek",
	"arabic standard time":            "Asia/Baghdad",
	"turkey standard time":            "Europe/Istanbul",
	"arab standard time":              "Asia/Riyadh",
	"belarus standard time":           "Europe/Minsk",
	"russian standard time":           "Europe/Moscow",
	"e. africa standard time":         "Africa/Nairobi",
	"iran standard time":              "Asia/Tehran",
	"arabian standard time":           "Asia/Dubai",
	"astrakhan standard time":         "Europe/Astrakhan",
	"azerbaijan standard time":        "Asia/Baku",
	"russia time zone 3":              "Europe/Samara",
	"mauritius standard time":         "Indian/Mauritius",
	"saratov standard time":           "Europe/Saratov",
	"georgian standard time":          "Asia/Tbilisi",
	"volgograd standard time":         "Europe/Volgograd",
	"caucasus standard time":          "Asia/Yerevan",
	"afghanistan standard time":       "Asia/Kabul",
	"west asia standard time":         "Asia/Tashkent",
	"ekaterinburg standard time":      "Asia/Yekaterinburg",
	"pakistan standard time":          "Asia/Karachi",
	"qyzylorda standard time":         "Asia/Qyzylorda",
	"india standard time":             "Asia/Calcutta",
	"sri lanka standard time":         "Asia/Colombo",
	"nepal standard time":             "Asia/Katmandu",
	"central asia standard time":      "Asia/Bishkek",
	"bangladesh standard time":        "Asia/Dhaka",
	"omsk standard time":              "Asia/Omsk",
	"myanmar standard time":           "Asia/Rangoon",
	"se asia standard time":           "Asia/Bangkok",
	"altai standard time":             "Asia/Barnaul",
	"w. mongolia standard time":       "Asia/Hovd",
	"north asia standard time":        "Asia/Krasnoyarsk",
	"n. central asia standard time":   "Asia/Novosibirsk",
	"tomsk standard time":             "Asia/Tomsk",
	"china standard time":             "Asia/Shanghai",
	"north asia east standard time":   "Asia/Irkutsk",
	"singapore standard time":         "Asia/Singapore",
	"w. australia standard time":      "Australia/Perth",
	"taipei standard time":            "Asia/Taipei",
	"ulaanbaatar standard time":       "Asia/Ulaanbaatar",
	"aus central w. standard time":    "Australia/Eucla",
	"transbaikal standard time":       "Asia/Chita",
	"tokyo standard time":             "Asia/Tokyo",
	"north korea standard time":       "Asia/Pyongyang",
	"korea standard time":             "Asia/Seoul",
	"yakutsk standard time":           "Asia/Yakutsk",
	"cen. australia standard time":    "Australia/Adelaide",
	"aus central standard time":       "Australia/Darwin",
	"e. australia standard time":      "Australia/Brisbane",
	"aus eastern standard time":       "Australia/Sydney",
	"west pacific standard time":      "Pacific/Port_Moresby",
	"tasmania standard time":          "Australia/Hobart",
	"vladivostok standard time":       "Asia/Vladivostok",
	"lord howe standard time":         "Australia/Lord_Howe",
	"bougainville standard time":      "Pacific/Bougainville",
	"russia time zone 10":             "Asia/Srednekolymsk",
	"magadan standard time":           "Asia/Magadan",
	"norfolk standard time":           "Pacific/Norfolk",
	"sakhalin standard time":          "Asia/Sakhalin",
	"central pacific standard time":   "Pacific/Guadalcanal",
	"russia time zone 11":             "Asia/Kamchatka",
	"new zealand standard time":       "Pacific/Auckland",
	"utc+12":                          "Etc/GMT-12",
	"fiji standard time":              "Pacific/Fiji",
	"chatham islands standard time":   "Pacific/Chatham",
	"utc+13":                          "Etc/GMT-13",
	"tonga standard time":             "Pacific/Tongatapu",
	"samoa standard time":             "Pacific/Apia",
	"line islands standard time":      "Pacific/Kiritimati",
}
