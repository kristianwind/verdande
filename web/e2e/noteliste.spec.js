import { test, expect } from '@playwright/test';
import { watchForTrouble } from './trouble.js';

/** Notelisten: det nyeste åbent, resten foldet sammen pr. måned og år. */

// En fast dag, ellers flytter noterne gruppe med kalenderen.
const NU = '2026-12-29T12:00:00+01:00';
const NOTER = [
	['Fra i dag', '2026-12-29T09:15:00+01:00'],
	['Fra i går', '2026-12-28T16:58:00+01:00'],
	['Fra i søndags', '2026-12-27T10:00:00+01:00'],
	['Tidligt i december', '2026-12-10T10:00:00+01:00'],
	['Midt i november', '2026-11-15T10:00:00+01:00'],
	['Først i november', '2026-11-02T10:00:00+01:00'],
	['Fra marts', '2026-03-04T10:00:00+01:00'],
	['Fra sidste år', '2025-06-07T10:00:00+02:00']
];
const lavet = new Map();

const grupper = (page) =>
	page
		.locator('h3.group')
		.evaluateAll((hs) => hs.map((h) => h.textContent.trim().replace(/\s+/g, ' ')));
const raekker = (page) => page.locator('.notes .row strong').allTextContents();
const gruppe = (page, navn) => page.locator('h3.group').getByRole('button', { name: navn });

test.beforeEach(async ({ page }) => {
	for (const [titel] of NOTER) {
		const res = await page.request.post('/api/v1/notes', {
			data: { body: `# ${titel}\nhemmelig tekst` }
		});
		lavet.set((await res.json()).id, titel);
	}
	const datoer = new Map(NOTER);
	// Kun prøvens egne noter, med de datoer, prøven handler om. Alle prøver deler database.
	await page.route(/\/api\/v1\/notes(\?.*)?$/, async (route) => {
		if (route.request().method() !== 'GET') return route.fallback();
		const res = await route.fetch();
		const json = await res.json();
		json.notes = json.notes
			.filter((n) => lavet.has(n.id))
			.map((n) => ({
				...n,
				created_at: datoer.get(lavet.get(n.id)),
				updated_at: datoer.get(lavet.get(n.id))
			}));
		await route.fulfill({ response: res, json });
	});
	await page.clock.setFixedTime(NU);
	await page.goto('/noter');
	await expect(page.locator('.notes .row').first()).toBeVisible();
});

test.afterEach(async ({ page }) => {
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	for (const id of lavet.keys()) await page.request.delete(`/api/v1/notes/${id}`);
	lavet.clear();
});

test('det nyeste står åbent, og ældre noter er foldet sammen @forms', async ({ page }) => {
	const trouble = watchForTrouble(page);
	// Tre fra den seneste uge, og fyldt op til fem.
	expect(await grupper(page)).toEqual([
		'Seneste 5',
		'November 2026 1',
		'Tidligere i 2026 1',
		'2025 1'
	]);
	expect(await raekker(page)).toEqual(NOTER.slice(0, 5).map(([t]) => t));
	expect(await page.locator('.notes .row .when').allTextContents()).toEqual([
		'09.15',
		'i går',
		'søn.',
		'10. dec.',
		'15. nov.'
	]);
	await expect(page.locator('.notes aside')).not.toContainText('hemmelig');

	// Foldet ud, og det huskes. At folde det seneste sammen gør ikke.
	await gruppe(page, /^2025/).click();
	await expect(page.locator('.notes .row')).toHaveCount(6);
	await gruppe(page, /^Seneste/).click();
	expect(await raekker(page)).toEqual(['Fra sidste år']);
	await page.reload();
	await expect(page.locator('.notes .row')).toHaveCount(6);
	await expect(gruppe(page, /^2025/)).toHaveAttribute('aria-expanded', 'true');
	await gruppe(page, /^2025/).click();
	await expect(page.locator('.notes .row')).toHaveCount(5);
	expect(trouble).toEqual([]);
});

test('den åbne note kan altid ses, også i en foldet gruppe', async ({ page }) => {
	await gruppe(page, /^Tidligere i 2026/).click();
	await page.locator('.notes .row', { hasText: 'Fra marts' }).click();
	await gruppe(page, /^Tidligere i 2026/).click();
	await expect(page.locator('.notes .row.on')).toHaveText(/Fra marts/);

	// Åbnes en anden, er gruppen foldet helt sammen.
	await page.locator('.notes .row', { hasText: 'Fra i dag' }).click();
	expect(await raekker(page)).toEqual(NOTER.slice(0, 5).map(([t]) => t));
});

test('en markering med skift tager ikke noter med, der er foldet sammen', async ({ page }) => {
	await gruppe(page, /^2025/).click();
	await page.locator('.notes .row', { hasText: 'Midt i november' }).click();
	await page.locator('.notes .row', { hasText: 'Fra sidste år' }).click({ modifiers: ['Shift'] });
	// De to, der kan ses. Ikke de to i de foldede grupper imellem.
	await expect(page.locator('.notes .row.picked strong')).toHaveText([
		'Midt i november',
		'Fra sidste år'
	]);
	await expect(page.locator('.picked-bar')).toContainText('2');
});

test('sorteret efter navn er der et bogstav pr. gruppe, og alt står åbent', async ({ page }) => {
	await page.locator('.order select').selectOption('title');
	expect(await grupper(page)).toEqual(['F 6', 'M 1', 'T 1']);
	await expect(page.locator('.notes .row')).toHaveCount(NOTER.length);
});
