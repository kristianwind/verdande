# Calendar

Your dated tasks as a grid, with other people's calendars laid under them.

**Calendar** in the menu shows a month or a week. The week is a day: hours down the
side, and everything with a time on it in its place. Two things at ten o'clock sit
beside each other, because that is a clash you should be able to see rather than
read.

## What is in it

- **Your tasks**, on the day they are due — and at the time, if they have one.
- **Events from calendars you have connected**, read-only.

Drag a task to another day to move it. Drop it on the hour column and it takes that
time; drop it in the band across the top and it keeps the day and loses the time.
Events cannot be dragged: verdande holds a copy of somebody else's calendar, and a
chip that lets itself be moved is a promise the server cannot keep.

A project's own calendar is under **Calendar** on the project page, with the same
week and month.

## Subscribing to a calendar

**Settings → Integrations → Calendars from an address.** Paste one address or
several, one on each line, and they are fetched at once.

This works with anything that publishes an `.ics` file: public holidays, a club's
fixtures, a shared calendar from work, your own calendar's secret address from
Google, Apple or Fastmail.

- **`webcal://` addresses work.** They are the same URL over https with a scheme
  that makes a desktop hand it to the calendar app; it is rewritten for you.
- **As many as you like.** Each has its own name and colour, and both can be changed.
- **Turn one on and off** with the buttons above the calendar. It stays that way until
  you change it back.
- **Read-only, refreshed every fifteen minutes.**
- The address is fetched once before it is stored, so a typo tells you now rather
  than by silently never filling. One that is refused stays in the field with the
  reason under it.
- **Repeating events** are shown each time they happen, with the ones that were moved
  or cancelled.
- **Time zones** are worked out, including the names Outlook uses, and shown in your
  own.
- **If a calendar stops answering**, what was read last stays, and both the calendar
  page and the panel say that it is not up to date.

Where to find the address:

- **iCloud:** in Calendar, share the calendar as a *public calendar* and copy the link.
- **Google:** the calendar's settings, *Secret address in iCal format*.
- **Outlook:** *Settings → Calendar → Shared calendars → Publish a calendar*, the ICS
  link. A workplace may have turned this off.

!!! note "This is the way in for a private account"
    If the instance's Google registration is *Internal*, Google refuses accounts
    from outside the organisation with `org_internal` — no setting on your side
    changes that. Your calendar's own secret ICS address goes through this panel
    and works regardless.

## Connecting Google Calendar

**Settings → Integrations → Google Calendar.** It shares the OAuth client Gmail
uses, so the instance needs that registration first — see
[Configuration](configuration.md#google).

Two things have to be true in Google Cloud, and only the owner of the registration
can do them:

1. **Google Calendar API** is enabled for the project.
2. The calendar callback is listed as an authorised redirect URI. The exact string
   is printed in the panel — copy it from there rather than typing it. Google
   compares it exactly: scheme, host, path, no trailing slash. `redirect_uri_mismatch`
   almost always means one of those four differs.

Once connected, tick the calendars you want to see. The list is refreshed on every
sync, so a calendar added or renamed since last time appears under its new name.

!!! warning "Written to the specification, not yet proven against Google"
    The Google Calendar half is implemented from Google's documentation and tested
    against a stand-in server. It has not been exercised against Google itself.
    The subscription route above and the outgoing feed below have.

## Your own calendar, elsewhere

Two ways out, for two different jobs:

- **[The ICS feed](caldav.md#subscribing-to-a-feed)** — a read-only address for Apple Calendar,
  Google or Thunderbird. Your tasks appear as dated entries.
- **[CalDAV](caldav.md)** — two-way. Tick something off in Apple Reminders and it
  is ticked off here.

The feed address is a credential in itself: anybody holding it can read your tasks
without logging in, because a calendar client cannot sign in. Rotate it from
**Settings → Integrations** if it gets out.

## What it does not do

- **It does not write to a connected calendar.** Events are a copy.
- **It does not fetch from a private network.** A calendar on an address that is only
  reachable at home cannot be subscribed to.
- **It does not repeat an event more often than daily** from a subscribed file. A rule
  that says every hour is shown as its first occurrence.
- **Only Google, and only reading**, for account connections. Everything else goes
  through a subscription.
