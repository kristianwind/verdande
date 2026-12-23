import { test, expect } from '@playwright/test';

/**
 * En opgave, man har skrevet, er der også bagefter.
 *
 * Meldt fra brug: en ny opgave i et projekt var væk, også efter en genindlæsning.
 * Listen stoppede ved 200, uden at sige det, og var færdige opgaver vist, talte de
 * med og stod forrest.
 */

let projekt;
test.beforeEach(async ({ page }) => {
	const res = await page.request.post('/api/v1/projects', { data: { name: 'Langt projekt' } });
	projekt = (await res.json()).id;
});
test.afterEach(async ({ page }) => {
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	expect((await page.request.delete(`/api/v1/projects/${projekt}`)).ok()).toBe(true);
});

test('en ny opgave bliver stående i et projekt med mange færdige', async ({ page }) => {
	const mor = await page.request.post('/api/v1/tasks', {
		data: { content: 'Gammelt arbejde', project_id: projekt, due_date: '2025-01-02' }
	});
	const { id } = await mor.json();
	for (let n = 0; n < 205; n += 41) {
		await Promise.all(
			Array.from({ length: 41 }, (_, i) =>
				page.request.post('/api/v1/tasks', {
					data: { content: `Gammel ${n + i}`, project_id: projekt, parent_id: id, due_date: '2025-01-02' }
				})
			)
		);
	}
	// Færdiggør den øverste, og alle dens underopgaver følger med.
	expect((await page.request.post(`/api/v1/tasks/${id}/complete`)).ok()).toBe(true);

	await page.addInitScript(() => localStorage.setItem('verdande:completed', 'show'));
	await page.goto(`/projekt/${projekt}`);
	await page.getByRole('button', { name: 'Ny opgave' }).first().click();
	await page.locator('[data-quickadd]').fill('Skifte kodeord i morgen kl 11');
	await page.keyboard.press('Enter');
	await expect(page.getByText('Skifte kodeord', { exact: true })).toBeVisible();

	await page.reload();
	await expect(page.getByText('Gammelt arbejde')).toBeVisible();
	await expect(page.getByText('Skifte kodeord', { exact: true })).toBeVisible();
});

test('kan en opgave i en sektion ikke gemmes, kommer teksten tilbage i feltet', async ({ page }) => {
	await page.request.post(`/api/v1/projects/${projekt}/sections`, { data: { name: 'Uge 1' } });
	await page.goto(`/projekt/${projekt}`);
	await page.route('**/api/v1/tasks/quick-add', (route) =>
		route.fulfill({ status: 500, json: { code: 'internal_error', error: 'nej' } })
	);
	await page.locator('.add-task-open').click();
	const felt = page.locator('.add-task input');
	await felt.fill('Ring til banken i morgen');
	await felt.press('Enter');
	await expect(felt).toHaveValue('Ring til banken i morgen');

	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await felt.press('Enter');
	await expect(page.getByText('Ring til banken', { exact: true })).toBeVisible();
});
