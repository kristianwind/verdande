package httpapi

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// publishers is a set of calendars out in the world, at http://kalender.invalid/. The
// name exists nowhere, so the wall around private addresses has nothing to say about
// it, and the client below knows where it is.
type publishers struct {
	mu    sync.Mutex
	pages map[string]func(http.ResponseWriter)
}

func (p *publishers) set(path string, answer func(http.ResponseWriter)) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pages[path] = answer
	return "http://kalender.invalid" + path
}

func (p *publishers) calendar(path, name string, lines ...string) string {
	return p.set(path, func(w http.ResponseWriter) {
		fmt.Fprintf(w, "BEGIN:VCALENDAR\r\nX-WR-CALNAME:%s\r\n%s\r\nEND:VCALENDAR\r\n", name, strings.Join(lines, "\r\n"))
	})
}

func withPublishers(t *testing.T, ts *testServer) *publishers {
	t.Helper()
	p := &publishers{pages: map[string]func(http.ResponseWriter){}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		answer := p.pages[r.URL.Path]
		p.mu.Unlock()
		if answer == nil {
			http.NotFound(w, r)
			return
		}
		answer(w)
	}))
	t.Cleanup(srv.Close)
	ts.api.icsFetch = &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
		},
	}}
	return p
}

func stamp(days int, clock string) string {
	return time.Now().AddDate(0, 0, days).Format("20060102") + clock
}

func meeting(uid, summary string, more ...string) string {
	return "BEGIN:VEVENT\r\nUID:" + uid + "\r\nSUMMARY:" + summary + "\r\n" + strings.Join(more, "\r\n") + "\r\nEND:VEVENT"
}

func (ts *testServer) subscribed(t *testing.T) []map[string]any {
	t.Helper()
	_, body := ts.do(t, "GET", "/api/v1/calendar", nil)
	out := []map[string]any{}
	for _, s := range body["subscriptions"].([]any) {
		out = append(out, s.(map[string]any))
	}
	return out
}

// seen is what the grid shows for the next month, as "calendar: summary".
func (ts *testServer) seen(t *testing.T) []string {
	t.Helper()
	day := func(n int) string { return time.Now().AddDate(0, 0, n).Format("2006-01-02") }
	_, body := ts.do(t, "GET", "/api/v1/calendar/events?from="+day(-1)+"&to="+day(30), nil)
	out := []string{}
	for _, e := range body["events"].([]any) {
		e := e.(map[string]any)
		out = append(out, fmt.Sprintf("%v: %v", e["calendar_name"], e["summary"]))
	}
	return out
}

func TestSeveralCalendarsSideBySide(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	p := withPublishers(t, ts)

	work := p.calendar("/arbejde.ics", "Arbejde",
		meeting("a", "Standup", "DTSTART;TZID=Romance Standard Time:"+stamp(1, "T090000"),
			"DURATION:PT15M", "RRULE:FREQ=WEEKLY;COUNT=3"))
	club := p.calendar("/klub.ics", "Klubben", "X-APPLE-CALENDAR-COLOR:#0B8043FF",
		meeting("k", "Kamp", "DTSTART:"+stamp(2, "T170000Z"), "DURATION:PT2H"))
	nameless := p.calendar("/hemmelig-adresse.ics", "")

	for _, address := range []string{work, club, nameless} {
		if resp, body := ts.do(t, "POST", "/api/v1/calendar/subscriptions",
			map[string]any{"url": "  " + address + "\n"}); resp.StatusCode != http.StatusCreated {
			t.Fatalf("%s: %d %v", address, resp.StatusCode, body)
		}
	}

	subs := ts.subscribed(t)
	if len(subs) != 3 {
		t.Fatalf("%d subscriptions", len(subs))
	}
	if subs[0]["name"] != "Arbejde" || subs[1]["name"] != "Klubben" || subs[2]["name"] != "kalender.invalid" {
		t.Errorf("they are called %v, %v and %v", subs[0]["name"], subs[1]["name"], subs[2]["name"])
	}
	if subs[1]["colour"] != "#0b8043" {
		t.Errorf("the file's own colour became %v", subs[1]["colour"])
	}
	if subs[0]["colour"] == "" || subs[0]["colour"] == subs[2]["colour"] {
		t.Errorf("two calendars cannot be told apart: %v and %v", subs[0]["colour"], subs[2]["colour"])
	}
	for _, s := range subs {
		if s["last_sync_at"] == nil || s["error"] != nil || s["shown"] != true {
			t.Errorf("just added, and it says %v", s)
		}
	}
	if got := ts.seen(t); strings.Join(got, ", ") != "Arbejde: Standup, Klubben: Kamp, Arbejde: Standup, Arbejde: Standup" {
		t.Errorf("the grid shows %v", got)
	}

	// Off, and on again, without having to be fetched.
	id := "/api/v1/calendar/subscriptions/" + subs[0]["id"].(string)
	ts.must(t, "PATCH", id, map[string]any{"shown": false})
	if got := ts.seen(t); len(got) != 1 {
		t.Errorf("with one turned off: %v", got)
	}
	ts.must(t, "PATCH", id, map[string]any{"shown": true, "name": " Netic ", "colour": "#AA00BB"})
	if s := ts.subscribed(t)[0]; s["name"] != "Netic" || s["colour"] != "#aa00bb" || s["shown"] != true {
		t.Errorf("after the change: %v", s)
	}

	// What was chosen here stays chosen, whatever the file calls itself.
	p.calendar("/arbejde.ics", "Noget andet", "X-APPLE-CALENDAR-COLOR:#000000",
		meeting("a", "Flyttet", "DTSTART:"+stamp(1, "T100000Z")))
	ts.must(t, "POST", "/api/v1/calendar/sync", nil)
	if s := ts.subscribed(t)[0]; s["name"] != "Netic" || s["colour"] != "#aa00bb" {
		t.Errorf("the file overruled the person: %v", s)
	}
	if got := ts.seen(t); strings.Join(got, ", ") != "Netic: Flyttet, Klubben: Kamp" {
		t.Errorf("after the file changed: %v", got)
	}

	for _, wrong := range []map[string]any{
		{"name": "  "}, {"colour": "red"}, {"colour": "#fff;background:url(x)"}, {"colour": ""},
	} {
		if resp, _ := ts.do(t, "PATCH", id, wrong); resp.StatusCode != http.StatusUnprocessableEntity {
			t.Errorf("%v: status %d", wrong, resp.StatusCode)
		}
	}

	// Nobody else's to see or change.
	other := ts.newUser(t, "sofie@example.dk", "Sofie")
	if resp, _ := other.do(t, "PATCH", id, map[string]any{"shown": false}); resp.StatusCode != http.StatusNotFound {
		t.Errorf("somebody else changed it: status %d", resp.StatusCode)
	}
	other.do(t, "DELETE", id, nil)
	if len(other.subscribed(t)) != 0 || len(ts.subscribed(t)) != 3 {
		t.Error("somebody else could see it or remove it")
	}

	ts.must(t, "DELETE", id, nil)
	if got := ts.seen(t); len(ts.subscribed(t)) != 2 || len(got) != 1 {
		t.Errorf("after removing one: %v", got)
	}
}

// Why an address was refused, said while somebody is looking at the field.
func TestAnAddressThatIsNoGoodSaysWhy(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	p := withPublishers(t, ts)

	good := p.calendar("/a.ics", "A")
	ts.must(t, "POST", "/api/v1/calendar/subscriptions", map[string]any{"url": good})
	page := p.set("/side", func(w http.ResponseWriter) { fmt.Fprint(w, "<html>Log ind</html>") })
	huge := p.set("/stor.ics", func(w http.ResponseWriter) {
		_, _ = w.Write([]byte("BEGIN:VCALENDAR\r\n" + strings.Repeat("X", maxICSBytes)))
	})
	hangup := p.set("/vaek.ics", func(http.ResponseWriter) { panic(http.ErrAbortHandler) })

	for address, want := range map[string]string{
		"":                              "address",
		"kalender.dk":                   "address",
		"file:///etc/passwd":            "address",
		"https://":                      "address",
		"http://127.0.0.1/a.ics":        "private",
		"webcal://192.168.1.7/a.ics":    "private",
		good:                            "duplicate",
		page:                            "not_calendar",
		huge:                            "too_much",
		hangup:                          "unreachable",
		"http://kalender.invalid/ingen": "http:404",
	} {
		resp, body := ts.do(t, "POST", "/api/v1/calendar/subscriptions", map[string]any{"url": address})
		fields, _ := body["fields"].(map[string]any)
		if resp.StatusCode != http.StatusUnprocessableEntity || fields["url"] != want {
			t.Errorf("%q: %d %v, want %s", address, resp.StatusCode, fields, want)
		}
	}
	if got := len(ts.subscribed(t)); got != 1 {
		t.Errorf("%d subscriptions after ten refusals", got)
	}
}

// One that stops working says so and keeps what it had, and the rest are not held up.
func TestACalendarThatStopsWorkingSaysSo(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	p := withPublishers(t, ts)
	for _, name := range []string{"En", "To"} {
		ts.must(t, "POST", "/api/v1/calendar/subscriptions", map[string]any{
			"url": p.calendar("/"+name, name, meeting(name, "Før", "DTSTART:"+stamp(1, "T100000Z"))),
		})
	}
	fetched := ts.subscribed(t)[0]["last_sync_at"]

	// Signed out at the other end: a page, with status 200.
	p.set("/En", func(w http.ResponseWriter) { fmt.Fprint(w, "<html>Log ind</html>") })
	p.calendar("/To", "To", meeting("To", "Efter", "DTSTART:"+stamp(1, "T100000Z")))
	ts.must(t, "POST", "/api/v1/calendar/sync", nil)

	subs := ts.subscribed(t)
	if subs[0]["error"] != "not_calendar" || subs[0]["last_sync_at"] != fetched {
		t.Errorf("the broken one says %v", subs[0])
	}
	if subs[1]["error"] != nil {
		t.Errorf("the good one says %v", subs[1])
	}
	if got := strings.Join(ts.seen(t), ", "); got != "En: Før, To: Efter" && got != "To: Efter, En: Før" {
		t.Errorf("the grid shows %s", got)
	}

	p.calendar("/En", "En")
	ts.must(t, "POST", "/api/v1/calendar/sync", nil)
	if s := ts.subscribed(t)[0]; s["error"] != nil {
		t.Errorf("working again, and it still says %v", s["error"])
	}
	if got := strings.Join(ts.seen(t), ", "); got != "To: Efter" {
		t.Errorf("an empty calendar is empty: %s", got)
	}
}

// The address is the password for most calendars worth subscribing to, and net/http
// writes it into every error.
func TestTheAddressIsNotInWhatIsSaidAboutAFailure(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	var log strings.Builder
	ts.api.log = slog.New(slog.NewTextHandler(&log, nil))

	address := "https://kalender.invalid/private-3f9a1c7e/basic.ics"
	ts.api.logCalendarFailure("subscribed calendar", address, "u",
		&url.Error{Op: "Get", URL: address, Err: context.DeadlineExceeded})
	if got := log.String(); strings.Contains(got, "3f9a1c7e") || !strings.Contains(got, "kalender.invalid") {
		t.Errorf("the log says %s", got)
	}
}

// A subscription from before there were colours gets one the next time it is fetched.
func TestAnOlderSubscriptionGetsAColour(t *testing.T) {
	ts := newTestServer(t)
	ts.bootstrap(t)
	p := withPublishers(t, ts)
	ts.must(t, "POST", "/api/v1/calendar/subscriptions", map[string]any{"url": p.calendar("/a", "A")})
	if _, err := ts.db.Exec(`UPDATE calendars SET colour = ''`); err != nil {
		t.Fatal(err)
	}
	ts.must(t, "POST", "/api/v1/calendar/sync", nil)
	if s := ts.subscribed(t)[0]; s["colour"] == "" || s["name"] != "A" {
		t.Errorf("%v", s)
	}
}

// The old ones are not in UTF-8.
func TestAnOldFileIsReadAsLatin1(t *testing.T) {
	if got := asUTF8([]byte("K\xf8benhavn")); got != "København" {
		t.Errorf("%q", got)
	}
	if got := asUTF8([]byte("København")); got != "København" {
		t.Errorf("%q", got)
	}
}
