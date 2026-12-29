import { test, expect } from '@playwright/test';
import { watchForTrouble } from './trouble.js';

/** Adresser i noter: links på skærmen, almindelig tekst i filen. */

const tekst = (page) => page.getByRole('textbox', { name: 'Notens tekst' });
const links = (page) => page.locator('.page a[href]');
const lavet = [];

test.afterEach(async ({ page }) => {
	for (const id of lavet.splice(0)) await page.request.delete(`/api/v1/notes/${id}`);
});

async function aabnNy(page, body) {
	const { id } = await (await page.request.post('/api/v1/notes', { data: { body } })).json();
	lavet.push(id);
	// Ingen prøve her må hente noget ude fra nettet.
	await page.context().route(/^https?:\/\/[^/]*\.example/, (r) =>
		r.fulfill({ contentType: 'text/html', body: 'ude' })
	);
	await page.goto(`/noter?note=${id}`);
	await expect(tekst(page)).toBeVisible();
	return id;
}

const gemt = async (page, id) =>
	(await (await page.request.get(`/api/v1/notes/${id}`)).json()).body;

const hrefs = (page) => links(page).evaluateAll((as) => as.map((a) => a.getAttribute('href')));

/** Markøren for enden af noten. */
const tilSlut = (page) =>
	tekst(page).evaluate((root) => {
		root.focus();
		getSelection().selectAllChildren(root.lastElementChild);
		getSelection().collapseToEnd();
	});

const indsaet = (page, text) =>
	tekst(page).evaluate((root, text) => {
		const clipboardData = new DataTransfer();
		clipboardData.setData('text/plain', text);
		root.dispatchEvent(
			new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
		);
	}, text);

test('adresser i en note er links, og filen er den samme @forms', async ({ page }) => {
	const body = [
		'# Se https://titel.example',
		'Læs (https://a.example/x?a=1&b=2), www.b.example. og fil.txt',
		'**https://fed.example** og ~~https://slet.example~~',
		'https://c.example/*stjerne*/x',
		'[navn](https://d.example/y)',
		'`https://kode.example`',
		'- [ ] https://punkt.example',
		'https://e.example/"onmouseover="alert(1)',
		'[[https://note.example]]',
		'https:// og www...',
		'```',
		'curl https://blok.example',
		'```',
		'slut'
	].join('\n');
	const id = await aabnNy(page, body);
	expect(await hrefs(page)).toEqual([
		'https://titel.example',
		'https://a.example/x?a=1&b=2',
		'https://www.b.example',
		'https://fed.example',
		'https://slet.example',
		'https://c.example/*stjerne*/x',
		'https://d.example/y',
		'https://punkt.example',
		'https://e.example/"onmouseover="alert(1)'
	]);
	await expect(page.locator('.page strong a')).toHaveText('https://fed.example');
	expect(await page.locator('.page [onmouseover]').count()).toBe(0);

	await tilSlut(page);
	await page.keyboard.type('!');
	await expect.poll(() => gemt(page, id)).toBe(`${body}!`);
});

test('en adresse bliver et link, mens der skrives @forms', async ({ page }) => {
	const trouble = watchForTrouble(page);
	const id = await aabnNy(page, '# Links\nSe');
	await tilSlut(page);
	await page.keyboard.type(' https://a.example/et');
	await expect(links(page)).toHaveCount(0);
	await page.keyboard.type(' og');
	await expect(links(page)).toHaveText(['https://a.example/et']);

	await page.keyboard.type(' www.b.example');
	await page.keyboard.press('Enter');
	await expect(links(page)).toHaveCount(2);
	await page.keyboard.type('næste');
	await expect
		.poll(() => gemt(page, id))
		.toBe('# Links\nSe https://a.example/et og www.b.example\nnæste');

	// Den sidste adresse har intet mellemrum efter sig. Den bliver et link, når noten forlades.
	await page.keyboard.type(' https://c.example');
	await tekst(page).evaluate((root) => root.blur());
	await expect(links(page)).toHaveCount(3);
	expect(await hrefs(page)).toEqual([
		'https://a.example/et',
		'https://www.b.example',
		'https://c.example'
	]);
	await expect
		.poll(() => gemt(page, id))
		.toBe('# Links\nSe https://a.example/et og www.b.example\nnæste https://c.example');
	expect(trouble).toEqual([]);
});

test('indsatte adresser bliver links med det samme, og ⌘Z tager dem ud @forms', async ({ page }) => {
	const id = await aabnNy(page, '# Links\nSe');
	await tilSlut(page);
	await page.keyboard.type('x ');
	await indsaet(page, 'https://a.example/1 og\nhttps://b.example/2');
	expect(await hrefs(page)).toEqual(['https://a.example/1', 'https://b.example/2']);
	await page.keyboard.type(' slut');
	await expect
		.poll(() => gemt(page, id))
		.toBe('# Links\nSex https://a.example/1 og\nhttps://b.example/2 slut');

	for (let i = 0; i < 12; i++) await page.keyboard.press('ControlOrMeta+z');
	await expect(tekst(page)).not.toContainText('example');
	await expect(tekst(page)).toContainText('Links');
});

test('rettes adressen, følger linket med @forms', async ({ page }) => {
	const id = await aabnNy(page, '# Links\nhttps://a.example');
	await tilSlut(page);
	await page.keyboard.type('/mere og');
	await expect(links(page)).toHaveText(['https://a.example/mere']);
	expect(await hrefs(page)).toEqual(['https://a.example/mere']);
	await expect.poll(() => gemt(page, id)).toBe('# Links\nhttps://a.example/mere og');

	// Et mellemrum midt i adressen: resten er ikke længere en del af den.
	await links(page).evaluate((a) => {
		const text = a.firstChild.nodeType === 3 ? a.firstChild : a.firstChild.firstChild;
		getSelection().collapse(text, 'https://a.example'.length);
	});
	await page.keyboard.type(' x');
	await expect(links(page)).toHaveText(['https://a.example']);
	await expect.poll(() => gemt(page, id)).toBe('# Links\nhttps://a.example x/mere og');
});

test('et klik åbner adressen i en ny fane, og en markering gør ikke @forms', async ({ page }) => {
	await aabnNy(page, '# Links\nhttps://a.example/en-lang-adresse');
	const [fane] = await Promise.all([page.waitForEvent('popup'), links(page).click()]);
	await expect(fane).toHaveURL('https://a.example/en-lang-adresse');
	await fane.close();
	await expect(page).toHaveURL(/\/noter/);

	let aabnet = 0;
	page.on('popup', () => aabnet++);
	const box = await links(page).boundingBox();
	const y = box.y + box.height / 2;
	const traek = async (fra) => {
		await page.mouse.move(box.x + fra, y);
		await page.mouse.down();
		await page.mouse.move(box.x + fra + 85, y, { steps: 5 });
		await page.mouse.up();
	};
	await traek(40);
	expect(await page.evaluate(() => getSelection().toString().length)).toBeGreaterThan(3);
	// Helt ude ved linjens start markerer Chromium på Linux ingenting, heller ikke i
	// almindelig tekst. Et træk er stadig ikke et klik.
	await traek(5);
	await page.waitForTimeout(300);
	expect(aabnet).toBe(0);
});
