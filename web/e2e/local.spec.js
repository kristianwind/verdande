import { test, expect } from '@playwright/test';
import { answer } from '../src/lib/local/answer.js';
import { USER } from './user.js';
import { watchForTrouble } from './trouble.js';

/**
 * The app with no network: this device's own copy, and what it says from it.
 *
 * Two halves. The first asks the server and the copy the same questions and wants
 * the same answers, because every list is worked out twice — in SQL and in
 * lib/local — and two of anything drift apart. The second takes the network away
 * from a browser and uses the app.
 */

const DAY = 86_400_000;
const date = (offset) =>
	new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen' }).format(
		Date.now() + offset * DAY
	);

/** A signed-in API client that says what went wrong. */
const client = (context) => async (method, path, data) => {
	const res = await context.fetch(`/api/v1${path}`, { method, data });
	const text = await res.text();
	if (!res.ok()) throw Object.assign(new Error(`${method} ${path}: ${text}`), { status: res.status() });
	return text ? JSON.parse(text) : null;
};

/** Everything the account can see, fetched the way the app does it. */
async function fetchCopy(call) {
	const copy = { tasks: [], notes: [], lists: null, notesOnly: false };
	let cursor = '';
	for (;;) {
		const page = await call('GET', `/sync${cursor && `?since=${cursor}`}`);
		copy.tasks.push(...page.tasks);
		copy.notes.push(...page.notes);
		if (page.lists) copy.lists = page.lists;
		if (!page.more) return copy;
		cursor = page.cursor;
	}
}

/** An account of its own, so nothing another test has made is in the way. */
async function newAccount(playwright, baseURL, call, name) {
	const { link } = await call('POST', '/users', { email: `${name.toLowerCase()}@lokal.dk` });
	const context = await playwright.request.newContext({ baseURL });
	const theirs = client(context);
	await theirs('POST', '/auth/signup', {
		token: new URL(link).searchParams.get('token'),
		name,
		password: USER.password,
		timezone: 'Europe/Copenhagen',
		locale: 'da'
	});
	return { call: theirs, context, me: await theirs('GET', '/auth/me') };
}

test('kopien svarer det samme som serveren', async ({ request, playwright, baseURL }) => {
	const admin = client(request);
	const { call, context, me } = await newAccount(playwright, baseURL, admin, 'Ida');
	const bo = await newAccount(playwright, baseURL, admin, 'Bo');
	try {
		const group = await call('POST', '/project-groups', { name: 'Arbejde' });
		const firma = await call('POST', '/projects', { name: 'Økonomi 100%' });
		const hjem = await call('POST', '/projects', { name: 'Hjem' });
		const gemt = await call('POST', '/projects', { name: 'Lagt væk' });
		await call('PATCH', `/projects/${firma.id}`, { group_id: group.id });
		await call('POST', `/projects/${firma.id}/invites`, { user_id: bo.me.id, role: 'editor' });
		const section = await call('POST', `/projects/${firma.id}/sections`, { name: 'Uge 1' });

		let n = 0;
		const add = (content, more = {}) =>
			call('POST', '/tasks', { content, project_id: hjem.id, sort_order: ++n, ...more });
		const main = await add('Årsregnskab til Århus', {
			project_id: firma.id, section_id: section.id, priority: 1, due_date: date(0),
			labels: ['regnskab'], description: 'Se "bilag 7" & kvittering_a'
		});
		await add('Under', { project_id: firma.id, parent_id: main.id, due_date: date(1) });
		const under = await add('Under, færdig', { project_id: firma.id, parent_id: main.id });
		await call('POST', `/tasks/${under.id}/complete`);
		await add('For sent', { due_date: date(-2), priority: 2 });
		await add('Endnu senere', { due_date: date(-9), labels: ['Regnskab', 'hus'] });
		await add('Ingen dato', { priority: 3 });
		await add('Trukket op foran', { sort_order: 0.5 });
		await add('Om to uger', { due_date: date(14) });
		await add('SpeedAdmin opsætning', { due_date: date(3), due_time: '09:30' });
		await add('Hver uge', { due_date: date(5), recurrence_rule: 'FREQ=WEEKLY' });
		await add('Om en måned', { due_date: date(30), description: '100% sikkert' });
		await add('Bos opgave', { project_id: firma.id, assignee_id: bo.me.id, due_date: date(2) });
		await add('Min egen', { project_id: firma.id, assignee_id: me.id });
		const later = await add('Udsat', { due_date: date(0) });
		await call('POST', `/tasks/${later.id}/snooze`, { until: new Date(Date.now() + DAY).toISOString() });
		for (const name of ['Betalt regning', 'Købt brød']) {
			const done = await add(name, { due_date: date(0) });
			await call('POST', `/tasks/${done.id}/complete`);
		}
		await add('I et arkiveret projekt', { project_id: gemt.id, due_date: date(0) });
		await call('PATCH', `/projects/${gemt.id}`, { archived: true });
		await call('POST', `/tasks/${main.id}/comments`, { body: 'Husk moms' });
		await call('POST', `/tasks/${main.id}/reminders`, {
			remind_at: new Date(Date.now() + DAY).toISOString()
		});

		const long = await call('POST', '/notes', { body: `# Lang note\n\n${'æblegrød '.repeat(90)}` });
		const filed = await call('POST', '/notes', {
			body: `# Møde\n\nSe [[Lang note]], #hjem og [opgaven](/opgave/${main.id})`,
			project_id: firma.id
		});
		await call('PATCH', `/notes/${long.id}`, { pinned: true });
		const away = await call('POST', '/notes', { body: '# Gammel æblekage' });
		await call('POST', '/notes/bulk', { ids: [away.id], archived: true });
		// The clock is in whole seconds, and the pinned one must not also be the newest.
		await new Promise((r) => setTimeout(r, 1100));
		const shared = await bo.call('POST', '/notes', { body: '# Fra Bo' });
		await bo.call('POST', `/notes/${shared.id}/shares`, { user_id: me.id, role: 'viewer' });

		const saved = await call('POST', '/filters', { name: 'Haster', query: 'overdue | (today & p1)' });
		const labels = (await call('GET', '/labels')).labels;

		const filters = [
			'today', 'i dag', '!today', 'overdue', 'no date', '!no date', 'p1 | p2', '7 days', '2 uger',
			'0 days', '7 days & !@regnskab', '@REGNSKAB', '@findes ikke', '#hjem', '#økonomi 100%',
			'#Økonomi 100%, @hus', '!(today | overdue)', 'assigned to: me', 'assigned to: Bo',
			'tildelt: bo@lokal.dk', '!assigned to: me', 'assigned to: ingen', 'assigned', '!assigned',
			'recurring', 'completed', 'completed & today', '!completed & færdig', 'subtask',
			'!subtask & p1', date(3), `!${date(3)}`, 'regn', 'REGN', 'årsregn', '100%', 'kvittering_a',
			'a_mi', '"bilag 7"', 'p5', '3651 days', 'imorgen, igar', '!!today', '((today))',
			// And the ones it cannot read.
			'', '&', 'today &', '(today', 'today)', '#', '@', 'assigned to:', 'today & | p1',
			'('.repeat(40) + 'today' + ')'.repeat(40), Array(150).fill('p1').join('&')
		];
		const paths = [
			'/auth/me', '/projects', '/projects?archived=true', `/projects/${firma.id}`,
			`/projects/${gemt.id}`, `/projects/${firma.id}/sections`, `/projects/${hjem.id}/sections`,
			'/project-groups', `/project-groups/${group.id}`, '/people', '/labels', '/filters',
			`/filters/${saved.id}/tasks`,
			...filters.map((f) => `/filters/preview?query=${encodeURIComponent(f)}`),
			'/today', '/upcoming', '/upcoming?days=14', '/upcoming?days=99', '/delegated', '/all-tasks',
			'/tasks', '/tasks?limit=3', '/tasks?completed=include', '/tasks?completed=only&limit=200',
			`/tasks?project_id=${firma.id}`, `/tasks?project_id=${firma.id}&completed=include`,
			`/tasks?parent_id=${main.id}&completed=include`, `/tasks?section_id=${section.id}`,
			`/tasks?due_from=${date(-3)}&due_before=${date(4)}&limit=500`, '/tasks?top_level=true',
			'/tasks?no_date=true', '/tasks?priority=1', '/tasks?assignee_id=me',
			`/tasks?assignee_id=${bo.me.id}`, `/tasks?label_id=${labels[0].id}`, '/tasks?q=regnskab',
			`/tasks/${main.id}`, `/tasks/${under.id}`, `/tasks/${main.id}/comments`,
			`/tasks/${under.id}/comments`, `/tasks/${main.id}/reminders`,
			'/notes', '/notes?archived=1', `/notes?project=${firma.id}`, `/notes?project=${hjem.id}`,
			'/notes?q=note', '/notes?q=aeblegroed', '/notes?q=æble', '/notes?q=lang%20grød', '/notes?q=intet',
			`/notes/${long.id}`, `/notes/${filed.id}`, `/notes/${away.id}`, `/notes/${shared.id}`,
			`/notes/linking/task/${main.id}`, '/notes/linking/project/Hjem',
			`/notes/linking/note/${encodeURIComponent('Lang note')}`,
			...['aarhus', 'århus', 'Admin', 'regnskab', 'speed admin', 'økonomi', 'okonomi', 'bilag',
				'købt', 'koebt', '.', ''].map((q) => `/search?q=${encodeURIComponent(q)}`)
		];

		const copy = await fetchCopy(call);
		const wrong = [];
		for (const path of paths) {
			const [theirs, ours] = [
				// `read_only` says who may write, and nothing in the copy can be written in.
				await call('GET', path).then(
					(got) => (got?.read_only ? (({ read_only: _, ...rest }) => rest)(got) : got),
					(e) => ({ refused: e.status })
				),
				(() => {
					try {
						return answer(copy, path);
					} catch {
						return { refused: 422 };
					}
				})()
			];
			try {
				expect(ours, path).toEqual(theirs);
			} catch (e) {
				wrong.push(e.message);
			}
		}
		expect(wrong.join('\n\n')).toBe('');

		// Who is in a project, without who else could be: that is for sharing it.
		const members = await call('GET', `/projects/${firma.id}/members`);
		expect(answer(copy, `/projects/${firma.id}/members`).members).toEqual(members.members);

		// What is not in the copy is not known, which is not the same as not there.
		for (const path of ['/tasks/findes-ikke', '/notes/findes-ikke', '/projects/findes-ikke',
			'/projects/findes-ikke/sections', '/gmail', '/tasks/quick-add/preview?text=a']) {
			expect(answer(copy, path), path).toBeUndefined();
		}
	} finally {
		await admin('DELETE', `/users/${me.id}`);
		await admin('DELETE', `/users/${bo.me.id}`);
		await context.dispose();
		await bo.context.dispose();
	}
});

/** Waits until the device's own copy is complete and holds this task or note. */
const copied = (page, store, id) =>
	expect
		.poll(() =>
			page.evaluate(
				([store, id]) =>
					new Promise((resolve) => {
						const req = indexedDB.open('verdande');
						// Asked before the app has made it. Looking must not make an empty
						// one in its place, which the app would then take for its own.
						req.onupgradeneeded = () => req.transaction.abort();
						req.onerror = () => resolve(false);
						req.onsuccess = () => {
							const tx = req.result.transaction([store, 'about']);
							const row = tx.objectStore(store).get(id);
							const state = tx.objectStore('about').get('state');
							tx.oncomplete = () => {
								req.result.close();
								resolve(!!state.result?.whole && !!row.result);
							};
						};
					}),
				[store, id]
			)
		)
		.toBe(true);

const pill = (page) => page.locator('.netstatus');
const menu = (page) => page.getByRole('navigation', { name: 'Hovedmenu' });
const body = (page) => page.getByRole('textbox', { name: 'Notens tekst' });

test.describe('med service worker', () => {
	// The rest of the suite blocks the worker (see playwright.config.js). In a browser
	// it is what opens the app with no network; the iOS app carries itself.
	test.use({ serviceWorkers: 'allow' });

	/**
	 * The whole of it, in the order it happens to somebody: the app is opened with no
	 * network, everything can be read — also what has never been opened on this device —
	 * nothing pretends to be saved, and when the network is back the page catches up
	 * with what others have done, without being reloaded.
	 */
	test('alt kan læses uden net, og siden indhenter det forsømte bagefter', async ({
		page, context, request
	}) => {
		const call = client(request);
		const project = await call('POST', '/projects', { name: 'Uden net' });
		const task = await call('POST', '/tasks', {
			content: 'Læst i flyet', description: 'Række 12', project_id: project.id, due_date: date(0)
		});
		await call('POST', `/tasks/${task.id}/comments`, { body: 'God tur' });
		const note = await call('POST', '/notes', { body: '# Pakkeliste\n\nPas og oplader' });

		await page.goto('/');
		await expect(menu(page)).toBeVisible();
		await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, {
			timeout: 15000
		});
		await copied(page, 'tasks', task.id);
		await copied(page, 'notes', note.id);

		await context.setOffline(true);
		await page.reload();
		await expect(pill(page)).toContainText('Ingen forbindelse · hentet');
		await expect(page.getByText('Læst i flyet')).toBeVisible();

		// A page this browser has never been on.
		await menu(page).getByRole('link', { name: 'Uden net' }).click();
		await expect(page.getByRole('heading', { name: 'Uden net' })).toBeVisible();
		await page.getByText('Læst i flyet').click();
		await expect(page.getByLabel('Beskrivelse')).toHaveValue('Række 12');
		await expect(page.getByLabel('Beskrivelse')).toHaveJSProperty('readOnly', true);
		await expect(page.getByText('God tur')).toBeVisible();
		await page.keyboard.press('Escape');

		// What is written stays in the field, and is not said to have been saved.
		const field = page.getByLabel('Ny opgave');
		await field.fill('Skrevet uden net');
		await field.press('Enter');
		await expect(page.locator('.toast')).toContainText('Ingen forbindelse til serveren');
		await expect(field).toHaveValue('Skrevet uden net');
		await field.fill('');

		// The palette finds things in the copy as well.
		await page.keyboard.press('Meta+k');
		await page.keyboard.type('flyet');
		await expect(page.getByRole('dialog').getByText('Læst i flyet')).toBeVisible();
		await page.keyboard.press('Escape');

		await page.goto('/noter');
		await page.getByRole('button', { name: /Pakkeliste/ }).first().click();
		await expect(body(page)).toContainText('Pas og oplader');
		await expect(body(page)).toHaveAttribute('contenteditable', 'false');

		// Meanwhile, somewhere else.
		await call('PATCH', `/notes/${note.id}`, { body: '# Pakkeliste\n\nPas, oplader og tandbørste' });
		await context.setOffline(false);
		await expect(pill(page)).toHaveCount(0, { timeout: 15000 });
		await expect(body(page)).toContainText('tandbørste');
		await expect(body(page)).toHaveAttribute('contenteditable', 'true');

		await call('DELETE', `/notes/${note.id}`);
		await call('DELETE', `/projects/${project.id}`);
	});
});

/**
 * Text already on its way when the network goes is not lost and not locked: it stays
 * in the note and is saved when there is somewhere to save it.
 */
test('det, der var skrevet i en note, da nettet gik, bliver gemt bagefter', async ({
	page, context, request
}) => {
	const call = client(request);
	const note = await call('POST', '/notes', { body: '# Midt i en sætning\n\nFørst' });
	await page.goto(`/noter?note=${note.id}`);
	await expect(body(page)).toContainText('Først');

	await context.setOffline(true);
	await body(page).getByText('Først').click();
	await page.keyboard.press('End');
	await page.keyboard.type(' og siden');
	await expect(pill(page)).toBeVisible();
	await page.waitForTimeout(1200); // The pause that saves has passed, with no luck.
	await expect(body(page)).toHaveAttribute('contenteditable', 'true');

	// Leaving it asks first, and "no" means the text is still there.
	page.once('dialog', (d) => d.dismiss());
	await menu(page).getByRole('link', { name: 'I dag' }).click();
	await expect(body(page)).toContainText('Først og siden');

	await context.setOffline(false);
	await expect
		.poll(async () => (await call('GET', `/notes/${note.id}`)).body, { timeout: 15000 })
		.toContain('Først og siden');
	await call('DELETE', `/notes/${note.id}`);
});

/**
 * Two ways of not being there that are not "no network". A proxy that answers for a
 * server that is down, and a line so bad that nothing ever arrives: both are met with
 * the copy, and neither by an error or an endless wait.
 */
for (const [how, answerWith] of [
	['en proxy svarer for en server, der er nede', (r) =>
		r.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' })],
	['svaret aldrig kommer', () => {}]
]) {
	test(`kopien bruges, når ${how}`, async ({ page, request }) => {
		const call = client(request);
		const project = await call('POST', '/projects', { name: 'Bag en proxy' });
		const task = await call('POST', '/tasks', { content: 'Stadig her', project_id: project.id });
		await page.goto('/');
		await expect(menu(page)).toBeVisible();
		await copied(page, 'tasks', task.id);

		await page.route('**/api/v1/**', answerWith);
		await menu(page).getByRole('link', { name: 'Bag en proxy' }).click();
		await expect(page.getByText('Stadig her')).toBeVisible({ timeout: 8000 });
		await expect(pill(page)).toContainText('Ingen forbindelse');

		await page.unroute('**/api/v1/**');
		await expect(pill(page)).toHaveCount(0, { timeout: 15000 });
		await call('DELETE', `/projects/${project.id}`);
	});
}

/** The promise the plain text on the device rests on. */
test('intet ligger tilbage på enheden, når man har logget ud', async ({
	browser, request, playwright, baseURL
}) => {
	const admin = client(request);
	const ida = await newAccount(playwright, baseURL, admin, 'Asta');
	const note = await ida.call('POST', '/notes', { body: '# Hemmeligt' });
	const context = await browser.newContext({ storageState: await ida.context.storageState() });
	try {
		const page = await context.newPage();
		const trouble = watchForTrouble(page);
		await page.goto('/noter');
		await copied(page, 'notes', note.id);

		await page.getByRole('button', { name: /Log ud/ }).click();
		await page.getByRole('button', { name: /Tryk igen for at logge ud/ }).click();
		await expect(page.getByRole('button', { name: 'Log ind', exact: true })).toBeVisible();

		const left = await page.evaluate(
			() =>
				new Promise((resolve) => {
					const req = indexedDB.open('verdande');
					req.onsuccess = () => {
						const names = [...req.result.objectStoreNames];
						const tx = req.result.transaction(names);
						const rows = names.map((n) => [n, tx.objectStore(n).getAll()]);
						tx.oncomplete = () => resolve(JSON.stringify(rows.map(([n, r]) => [n, r.result])));
					};
				})
		);
		// What kind of server it is may stay: the sign-in page asks.
		expect(left).not.toContain('Hemmeligt');
		expect(left).not.toContain('Asta');
		expect(left).not.toContain(ida.me.id);
		expect(trouble).toEqual([]);
	} finally {
		await context.close();
		await admin('DELETE', `/users/${ida.me.id}`);
		await ida.context.dispose();
	}
});

/**
 * The app finds out by itself that the server is back — also when the thing that
 * keeps the copy has got stuck. It used to be the same loop that did both: an answer
 * that stopped half way left it waiting for ever, and the app said "no connection"
 * until somebody quit it and opened it again.
 */
for (const [what, breakIt] of [
	['et svar gik i stå halvvejs', () => {
		const real = window.fetch;
		window.fetch = (input, init) =>
			String(input?.url ?? input).includes('/api/v1/sync')
				? Promise.resolve(new Response(new ReadableStream({}), { status: 200 }))
				: real(input, init);
	}],
	['kopien ikke kan læses', () => {
		IDBDatabase.prototype.transaction = () => {
			throw new DOMException('Connection to Indexed Database server lost', 'UnknownError');
		};
	}],
	['kopien aldrig svarer', () => {
		const real = IDBDatabase.prototype.transaction;
		IDBDatabase.prototype.transaction = function (...args) {
			const tx = real.apply(this, args);
			// Requests are made and nobody is told how they went.
			for (const name of ['oncomplete', 'onabort', 'onerror']) {
				Object.defineProperty(tx, name, { set() {}, get: () => null });
			}
			return tx;
		};
	}]
]) {
	test(`appen opdager selv, at nettet er tilbage, når ${what}`, async ({ page, request }) => {
		test.setTimeout(90_000);
		const call = client(request);
		const task = await call('POST', '/tasks', { content: 'Før og efter' });
		await page.goto('/');
		await expect(menu(page)).toBeVisible();
		await copied(page, 'tasks', task.id);

		await page.evaluate(breakIt);
		// Something changes, so the loop is at work when the server goes.
		await call('PATCH', `/tasks/${task.id}`, { content: 'Midt i det' });
		await page.waitForTimeout(3000);

		await page.route('**/api/v1/**', (r) =>
			r.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' })
		);
		await menu(page).getByRole('link', { name: 'Kommende' }).click();
		await expect(page.locator('.netstatus.lost')).toBeVisible({ timeout: 25_000 });

		// Nobody touches anything.
		await page.unroute('**/api/v1/**');
		await expect(pill(page)).toHaveCount(0, { timeout: 15_000 });
		await menu(page).getByRole('link', { name: 'I dag' }).click();
		await expect(page.getByRole('heading', { name: 'I dag', level: 1 })).toBeVisible();
		await call('DELETE', `/tasks/${task.id}`);
	});
}
