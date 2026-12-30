import { test, expect } from '@playwright/test';
import { watchForTrouble } from './trouble.js';

/** Et dobbeltklik på en note åbner den i et vindue inde i appen. */

const lavet = [];
const tekst = (page) => page.getByRole('textbox', { name: 'Notens tekst' });
const vindue = (page) => page.locator('section.editor[role=dialog]');
const raekke = (page, titel) => page.locator('.notes .row').filter({ hasText: titel });

test.beforeEach(async ({ page }) => {
	for (const body of ['# Vindue et\nførste', '# Vindue to\nanden']) {
		const res = await page.request.post('/api/v1/notes', { data: { body } });
		lavet.push((await res.json()).id);
	}
	await page.goto('/noter');
	await expect(raekke(page, 'Vindue et')).toBeVisible();
});

test.afterEach(async ({ page }) => {
	for (const id of lavet.splice(0)) await page.request.delete(`/api/v1/notes/${id}`);
});

const gemt = async (page, id) =>
	(await (await page.request.get(`/api/v1/notes/${id}`)).json()).body;

test('dobbeltklik åbner noten i et vindue, og teksten følger med ud igen @forms', async ({ page }) => {
	const trouble = watchForTrouble(page);
	const id = lavet[0];
	await raekke(page, 'Vindue et').click();
	await expect(tekst(page)).toContainText('første');
	await expect(vindue(page)).toHaveCount(0);

	await raekke(page, 'Vindue et').dblclick();
	await expect(vindue(page)).toBeVisible();
	await expect(tekst(page)).toHaveCount(1);
	await expect(tekst(page)).toContainText('første');

	// Midt på skærmen og over menuen, med plads omkring.
	await expect
		.poll(async () => {
			const box = await vindue(page).boundingBox();
			const { width, height } = page.viewportSize();
			return [
				Math.abs(box.x * 2 + box.width - width) < 2,
				Math.abs(box.y * 2 + box.height - height) < 2,
				box.y > 10
			];
		})
		.toEqual([true, true, true]);
	expect(
		await page.evaluate(() => !!document.elementFromPoint(30, 300).closest('.veil'))
	).toBe(true);

	// En tast, før der er klikket i teksten, må ikke begynde en ny opgave.
	await page.keyboard.press('x');
	await expect(vindue(page)).toBeVisible();

	await tekst(page).locator('p').click();
	await page.keyboard.press('End');
	await page.keyboard.type(' og mere');
	await page.keyboard.press('Escape');
	await expect(vindue(page)).toHaveCount(0);
	await expect(tekst(page)).toContainText('første og mere');
	await expect.poll(() => gemt(page, id)).toBe('# Vindue et\nførste og mere');
	expect(trouble).toEqual([]);
});

test('krydset, et klik udenfor og sletning lukker vinduet @forms', async ({ page }) => {
	await raekke(page, 'Vindue et').dblclick();
	await vindue(page).getByRole('button', { name: 'Luk' }).click();
	await expect(vindue(page)).toHaveCount(0);

	await raekke(page, 'Vindue to').dblclick();
	await expect(tekst(page)).toContainText('anden');
	await page.mouse.click(8, 300);
	await expect(vindue(page)).toHaveCount(0);
	await expect(tekst(page)).toContainText('anden');

	// Et almindeligt klik bliver i ruden.
	await raekke(page, 'Vindue et').click();
	await expect(tekst(page)).toContainText('første');
	await expect(vindue(page)).toHaveCount(0);

	await raekke(page, 'Vindue et').dblclick();
	await expect(vindue(page)).toBeVisible();
	page.once('dialog', (d) => d.accept());
	await vindue(page).getByRole('button', { name: 'Slet', exact: true }).click();
	await expect(vindue(page)).toHaveCount(0);
	await expect(page.locator('.veil')).toHaveCount(0);
	await raekke(page, 'Vindue to').click();
	await expect(tekst(page)).toContainText('anden');
	await expect(vindue(page)).toHaveCount(0);
});

test('vinduet følger højden på appen @forms', async ({ page }) => {
	await raekke(page, 'Vindue et').dblclick();
	await expect(vindue(page)).toBeVisible();
	for (const height of [1400, 600]) {
		await page.setViewportSize({ width: 1200, height });
		// 24 pixels luft foroven og forneden, uanset hvor høj appen er.
		await expect
			.poll(async () => {
				const box = await vindue(page).boundingBox();
				return [Math.round(box.y), Math.round(box.height)];
			})
			.toEqual([24, height - 48]);
		await expect(vindue(page).getByRole('button', { name: 'Gem', exact: true })).toBeInViewport();
	}
});

test('Escape lukker det øverste først', async ({ page }) => {
	await raekke(page, 'Vindue et').dblclick();
	await expect(tekst(page)).toContainText('første');

	await vindue(page).getByRole('button', { name: 'Del', exact: true }).click();
	await expect(page.locator('.sharepanel')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.locator('.sharepanel')).toHaveCount(0);
	await expect(vindue(page)).toBeVisible();

	await tekst(page).evaluate((root) => {
		root.lastElementChild.innerHTML =
			'<img alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="width:80px;height:80px">';
	});
	await page.locator('.page img').click();
	await expect(page.locator('.lightbox')).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page.locator('.lightbox')).toHaveCount(0);
	await expect(vindue(page)).toBeVisible();

	await page.keyboard.press('Escape');
	await expect(vindue(page)).toHaveCount(0);
});

test('på en telefon er der intet vindue', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await raekke(page, 'Vindue et').dblclick();
	await expect(tekst(page)).toContainText('første');
	await expect(vindue(page)).toHaveCount(0);
	await page.getByRole('button', { name: '‹ Noter' }).click();
	await expect(raekke(page, 'Vindue et')).toBeVisible();
});

/** En iPad: berøring, ingen mus, og begge retninger. */
test.describe('på en tablet', () => {
	test.use({ hasTouch: true, isMobile: true, viewport: { width: 820, height: 1180 } });

	for (const [navn, viewport] of [
		['højkant', { width: 820, height: 1180 }],
		['tværs', { width: 1180, height: 820 }]
	]) {
		test(`to tryk viser noten i fuld skærm på ${navn} @forms`, async ({ page }) => {
			await page.setViewportSize(viewport);
			const et = raekke(page, 'Vindue et');
			// Kun klik, som på en iPad: ingen dblclick at læne sig op ad.
			await page.evaluate(() =>
				window.addEventListener('dblclick', (e) => e.stopImmediatePropagation(), true)
			);

			await et.tap();
			await expect(tekst(page)).toContainText('første');
			await expect(vindue(page)).toHaveCount(0);

			// Farven går under stjernen og arkivknappen, og de kan ses på den.
			const linje = page.locator('.rowline.on');
			const maal = await linje.evaluate((el) => {
				const box = el.getBoundingClientRect();
				const stjerne = el.querySelector('.star');
				const s = stjerne.getBoundingClientRect();
				return {
					med: s.left >= box.left && s.right <= box.right,
					fyldt: getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)',
					synlig: getComputedStyle(stjerne).color === getComputedStyle(el.querySelector('strong')).color
				};
			});
			expect(maal).toEqual({ med: true, fyldt: true, synlig: true });

			// To tryk med god tid imellem er to tryk.
			await page.waitForTimeout(600);
			await et.tap();
			await page.waitForTimeout(600);
			await expect(vindue(page)).toHaveCount(0);

			await et.tap();
			await et.tap();
			await expect(vindue(page)).toBeVisible();
			await expect
				.poll(() => vindue(page).boundingBox())
				.toEqual({ x: 0, y: 0, ...viewport });
			await expect(tekst(page)).toContainText('første');
			await expect(vindue(page).getByRole('button', { name: 'Gem', exact: true })).toBeInViewport();

			await vindue(page).getByRole('button', { name: 'Luk' }).tap();
			await expect(vindue(page)).toHaveCount(0);
			await expect(raekke(page, 'Vindue to')).toBeVisible();
		});
	}

	test('to hurtige tryk på hver sin note er ikke et dobbeltklik', async ({ page }) => {
		await raekke(page, 'Vindue et').tap();
		await raekke(page, 'Vindue to').tap();
		await expect(tekst(page)).toContainText('anden');
		await expect(vindue(page)).toHaveCount(0);
	});
});
