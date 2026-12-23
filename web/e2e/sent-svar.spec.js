import { test, expect } from '@playwright/test';

/**
 * Et svar, der kommer for sent, tager ikke opgaverne fra den side, man er nået til.
 *
 * Meldt fra brug: en opgave, der lige var oprettet i et projekt, var væk, og en
 * anden med den. Alle sider deler én liste, og et sent svar til den forrige side
 * skrev hen over den. Opgaverne var på serveren hele tiden.
 */

const vent = (ms) => new Promise((faerdig) => setTimeout(faerdig, ms));
const menu = (page) => page.getByRole('navigation', { name: 'Hovedmenu' });

// Databasen er fælles for alle prøver, og de næste leder efter »I dag« i menuen og efter
// den første opgave på siden. Det, der bliver lavet her, tages derfor væk igen, også når
// en prøve fejler.
const lavet = [];
test.afterEach(async ({ page }) => {
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	for (const sti of lavet.splice(0)) {
		expect((await page.request.delete(sti)).ok(), sti).toBe(true);
	}
});

async function nytProjekt(page, name) {
	const res = await page.request.post('/api/v1/projects', { data: { name } });
	const { id } = await res.json();
	lavet.push(`/api/v1/projects/${id}`);
	return id;
}

async function nyOpgave(page, text, project_id) {
	const res = await page.request.post('/api/v1/tasks/quick-add', { data: { text, project_id } });
	expect(res.status()).toBe(201);
	return (await res.json()).id;
}

/** Holder svarene på en adresse tilbage, til prøven slipper dem. */
async function holdTilbage(page, adresse) {
	let slip;
	const slap = new Promise((ok) => (slip = ok));
	const stat = { hentet: 0, svaret: 0 };
	await page.route(adresse, async (route) => {
		// Hentet nu og udleveret senere: et gammelt svar og ikke bare et langsomt.
		const response = await route.fetch();
		stat.hentet++;
		await slap;
		await route.fulfill({ response });
		stat.svaret++;
	});
	return { stat, slip };
}

test('et sent svar til I dag tømmer ikke det projekt, man har åbnet', async ({ page }) => {
	const id = await nytProjekt(page, 'Sent svar');
	await nyOpgave(page, 'Skifte kodeord i morgen kl 11 mind mig', id);

	const idag = await holdTilbage(page, /\/api\/v1\/today/);
	await page.goto('/');
	await menu(page).getByRole('link', { name: 'Sent svar' }).click();
	const opgave = page.getByRole('main').getByText('Skifte kodeord');
	await expect(opgave).toBeVisible();

	idag.slip();
	await expect.poll(() => idag.stat.svaret).toBeGreaterThan(0);
	await vent(300);
	await expect(opgave).toBeVisible();
});

test('et sent svar fra ét projekt lægger sig ikke over det næste', async ({ page }) => {
	const a = await nytProjekt(page, 'Sent svar A');
	const b = await nytProjekt(page, 'Sent svar B');
	await nyOpgave(page, 'hører til A', a);
	await nyOpgave(page, 'hører til B', b);

	await page.goto('/');
	const langsom = await holdTilbage(page, new RegExp(`/api/v1/tasks\\?.*project_id=${a}`));
	await menu(page).getByRole('link', { name: 'Sent svar A' }).click();
	await expect.poll(() => langsom.stat.hentet).toBeGreaterThan(0);
	await menu(page).getByRole('link', { name: 'Sent svar B' }).click();
	const main = page.getByRole('main');
	await expect(main.getByText('hører til B')).toBeVisible();

	langsom.slip();
	await expect.poll(() => langsom.stat.svaret).toBeGreaterThan(0);
	await vent(300);
	await expect(main.getByText('hører til B')).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Sent svar B', level: 1 })).toBeVisible();
	await expect(main.getByText('hører til A')).toHaveCount(0);
});

test('en opgave skrevet, før I dag er hentet, bliver stående', async ({ page }) => {
	const idag = await holdTilbage(page, /\/api\/v1\/today/);
	await page.goto('/');
	await expect.poll(() => idag.stat.hentet).toBeGreaterThan(0);

	const indbakke = (await (await page.request.get('/api/v1/projects')).json()).projects.find(
		(p) => p.is_inbox
	);
	const id = await nyOpgave(page, 'skrevet imens i dag', indbakke.id);
	lavet.push(`/api/v1/tasks/${id}`);
	const opgave = page.getByRole('main').getByText('skrevet imens');
	await expect(opgave).toBeVisible();

	// Svaret er fra før opgaven og ved ikke, at den findes.
	idag.slip();
	await expect.poll(() => idag.stat.svaret).toBeGreaterThan(0);
	await vent(300);
	await expect(opgave).toBeVisible();
});
