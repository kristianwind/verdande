// Kalendere fra en adresse: flere ad gangen, hver med sit navn, sin farve og sin kontakt.
//
// Svarene er skrevet her. Serveren henter kun fra det offentlige net, og en prøve, der
// går derud, fejler en dag af en anden grund end sin egen. Hentningen og læsningen har
// deres egne prøver i Go (calendar_subscriptions_test.go og internal/ics).
import { expect, test } from '@playwright/test';

/** En server med kalendere i, som svarer det, den rigtige svarer. */
async function calendars(page, { subscriptions = [], events = [], refuse = {} } = {}) {
	const state = { subscriptions, patches: [], posts: [] };
	const colours = ['#3b82c4', '#d9534f', '#4a9d5b'];

	await page.route('**/api/v1/calendar', (route) =>
		route.fulfill({
			json: {
				connected: false,
				calendars: [],
				has_client: false,
				read_only: true,
				redirect_uri: 'http://localhost/oauth/calendar/callback',
				subscriptions: state.subscriptions
			}
		})
	);
	await page.route('**/api/v1/calendar/subscriptions', (route) => {
		const { url } = route.request().postDataJSON();
		state.posts.push(url);
		if (refuse[url]) {
			return route.fulfill({
				status: 422,
				json: { error: 'validation failed', fields: { url: refuse[url] } }
			});
		}
		const n = state.subscriptions.length;
		const sub = {
			id: `sub-${n + 1}`,
			calendar_id: `cal-${n + 1}`,
			name: `Kalender ${n + 1}`,
			url: url.replace(/^webcal:/, 'https:'),
			colour: colours[n],
			shown: true,
			error: '',
			last_sync_at: '2026-09-01T09:00:00Z',
			created_at: '2026-09-01T09:00:00Z'
		};
		state.subscriptions = [...state.subscriptions, sub];
		return route.fulfill({ status: 201, json: sub });
	});
	await page.route('**/api/v1/calendar/subscriptions/*', (route) => {
		const id = route.request().url().split('/').pop();
		if (route.request().method() === 'DELETE') {
			state.subscriptions = state.subscriptions.filter((s) => s.id !== id);
			return route.fulfill({ status: 204 });
		}
		const what = route.request().postDataJSON();
		state.patches.push({ id, ...what });
		state.subscriptions = state.subscriptions.map((s) => (s.id === id ? { ...s, ...what } : s));
		return route.fulfill({ json: state.subscriptions.find((s) => s.id === id) });
	});
	await page.route('**/api/v1/calendar/events*', (route) => {
		const shown = new Set(state.subscriptions.filter((s) => s.shown).map((s) => s.calendar_id));
		return route.fulfill({
			json: {
				from: '2000-01-01',
				to: '2099-12-31',
				events: events.filter((e) => shown.has(e.calendar_id))
			}
		});
	});
	return state;
}

const sub = (n, more = {}) => ({
	id: `sub-${n}`,
	calendar_id: `cal-${n}`,
	name: `Kalender ${n}`,
	url: `https://eksempel.dk/${n}.ics`,
	colour: '#3b82c4',
	shown: true,
	error: '',
	last_sync_at: '2026-09-01T09:00:00Z',
	created_at: '2026-09-01T09:00:00Z',
	...more
});

const iso = (d) =>
	`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

test('flere kalendere tilføjes på én gang, og den, der ikke kan læses, bliver stående', async ({
	page
}) => {
	const bad = 'https://eksempel.dk/side.html';
	const state = await calendars(page, { refuse: { [bad]: 'not_calendar' } });
	await page.goto('/indstillinger/integrationer');

	const panel = page.locator('#abonnementer');
	const field = panel.locator('#calendar-url');
	await field.fill(`webcal://eksempel.dk/a.ics\n${bad}\n\nhttps://eksempel.dk/b.ics\n`);
	await panel.getByRole('button', { name: 'Tilføj' }).click();

	await expect(panel.locator('.subs-list li')).toHaveCount(2);
	expect(state.posts).toEqual(['webcal://eksempel.dk/a.ics', bad, 'https://eksempel.dk/b.ics']);
	// Kun den afviste står tilbage, med grunden under, så den kan rettes.
	await expect(field).toHaveValue(bad);
	await expect(panel.locator('.error')).toContainText('Der ligger ikke en kalender på adressen');
});

test('en kalender får nyt navn, slås fra og fjernes i indstillingerne', async ({ page }) => {
	const state = await calendars(page, {
		subscriptions: [sub(1), sub(2, { error: 'http:404' })]
	});
	await page.goto('/indstillinger/integrationer');
	const rows = page.locator('#abonnementer .subs-list li');

	await expect(rows.nth(1)).toContainText('Der er ingen kalender på adressen længere.');

	const name = rows.nth(0).getByLabel('Kalenderens navn');
	await name.fill('Arbejde');
	await name.press('Enter');
	await expect.poll(() => state.patches).toEqual([{ id: 'sub-1', name: 'Arbejde' }]);

	// Et tomt navn er ikke et navn: det gamle kommer tilbage, og intet sendes.
	await name.fill('');
	await name.press('Enter');
	await expect(name).toHaveValue('Arbejde');

	await rows.nth(0).getByRole('checkbox').uncheck();
	await expect.poll(() => state.patches.at(-1)).toEqual({ id: 'sub-1', shown: false });
	expect(state.patches).toHaveLength(2);

	page.on('dialog', (d) => d.accept());
	await rows.nth(1).getByRole('button', { name: 'Fjern' }).click();
	await expect(rows).toHaveCount(1);
});

test('kalendersiden viser begge kalendere, og hver kan slås til og fra', async ({ page }) => {
	const today = iso(new Date());
	const event = (n, summary) => ({
		id: `ev-${n}`,
		calendar_id: `cal-${n}`,
		summary,
		starts_at: `${today}T1${n}:00:00`,
		ends_at: `${today}T1${n}:45:00`,
		start_day: today,
		end_day: today,
		all_day: false,
		calendar_name: `Kalender ${n}`,
		colour: '#3b82c4'
	});
	const state = await calendars(page, {
		subscriptions: [sub(1), sub(2, { error: 'unreachable' })],
		events: [event(1, 'Årsmøde'), event(2, '')]
	});
	await page.goto('/kalender');
	await page.getByRole('button', { name: 'Uge', exact: true }).click();

	const grid = page.locator('.calendar');
	await expect(grid.getByText('Årsmøde')).toBeVisible();
	await expect(grid.getByText('Uden titel')).toBeVisible();
	await expect(page.getByText('Ingen kalender er forbundet endnu.')).toHaveCount(0);
	await expect(page.getByText('Kalender 2 er ikke opdateret. Adressen svarer ikke.')).toBeVisible();

	const first = page.getByRole('button', { name: 'Kalender 1' });
	await expect(first).toHaveAttribute('aria-pressed', 'true');
	await first.click();
	await expect(first).toHaveAttribute('aria-pressed', 'false');
	await expect(grid.getByText('Årsmøde')).toHaveCount(0);
	await expect(grid.getByText('Uden titel')).toBeVisible();
	expect(state.patches).toEqual([{ id: 'sub-1', shown: false }]);

	await first.click();
	await expect(grid.getByText('Årsmøde')).toBeVisible();
});

test('et møde til midnat går dagen ud', async ({ page }) => {
	const day = new Date();
	const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1);
	await calendars(page, {
		subscriptions: [sub(1)],
		events: [
			{
				id: 'ev-1',
				calendar_id: 'cal-1',
				summary: 'Fest',
				starts_at: `${iso(day)}T20:00:00`,
				ends_at: `${iso(next)}T00:00:00`,
				start_day: iso(day),
				end_day: iso(day),
				all_day: false,
				calendar_name: 'Kalender 1',
				colour: '#3b82c4'
			},
			{
				id: 'ev-2',
				calendar_id: 'cal-1',
				summary: 'Time',
				starts_at: `${iso(day)}T10:00:00`,
				ends_at: `${iso(day)}T11:00:00`,
				start_day: iso(day),
				end_day: iso(day),
				all_day: false,
				calendar_name: 'Kalender 1',
				colour: '#3b82c4'
			}
		]
	});
	await page.goto('/kalender');
	await page.getByRole('button', { name: 'Uge', exact: true }).click();

	const height = async (text) =>
		(await page.locator('.calendar .tevent', { hasText: text }).first().boundingBox()).height;
	await expect(page.locator('.calendar').getByText('Fest')).toBeVisible();
	expect((await height('Fest')) / (await height('Time'))).toBeGreaterThan(3.5);
});
