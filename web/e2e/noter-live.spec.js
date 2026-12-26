import { test, expect } from '@playwright/test';
import { USER } from './user.js';
import { watchForTrouble } from './trouble.js';

/**
 * Afkrydsningslister i noter, og to i den samme note.
 */

const tekst = (page) => page.getByRole('textbox', { name: 'Notens tekst' });
const lavet = [];

test.afterEach(async ({ page }) => {
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	for (const id of lavet.splice(0)) await page.request.delete(`/api/v1/notes/${id}`);
});

async function nyNote(page, body) {
	const res = await page.request.post('/api/v1/notes', { data: { body } });
	const { id } = await res.json();
	lavet.push(id);
	return id;
}

const gemt = async (page, id) =>
	(await (await page.request.get(`/api/v1/notes/${id}`)).json()).body;

const aaben = async (page, id) => {
	await page.goto(`/noter?note=${id}`);
	await expect(tekst(page)).toBeVisible();
};

/** Trykker på boksen, som ligger i renden til venstre for teksten. */
async function kryds(page, tekst_) {
	const li = page.locator('.page li.check').filter({ hasText: tekst_ }).last();
	const box = await li.boundingBox();
	await page.mouse.click(box.x - 16, box.y + 12);
}

/** Markøren for enden af en tekst i noten. */
const markoerEfter = (page, ord) =>
	tekst(page).evaluate((root, ord) => {
		root.focus();
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) {
			const at = walker.currentNode.data.indexOf(ord);
			if (at < 0) continue;
			getSelection().collapse(walker.currentNode, at + ord.length);
			return;
		}
		throw new Error(`${ord} står der ikke`);
	}, ord);

/** En, noten er delt med, i sin egen browser. Kontoen laves én gang. */
async function medlaeser(page, browser, baseURL, id, role) {
	const email = 'live@noter.dk';
	const deling = () =>
		page.request.post(`/api/v1/notes/${id}/shares`, { data: { email, role } });
	const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
	const login = { email, password: USER.password };
	if (!(await context.request.post('/api/v1/auth/login', { data: login })).ok()) {
		const { link } = await (await page.request.post('/api/v1/users', { data: { email } })).json();
		const res = await context.request.post('/api/v1/auth/signup', {
			data: {
				token: new URL(link).searchParams.get('token'),
				name: 'Live',
				password: USER.password,
				timezone: 'Europe/Copenhagen',
				locale: 'da'
			}
		});
		expect(res.ok()).toBe(true);
	}
	expect((await deling()).ok()).toBe(true);
	const deres = await context.newPage();
	await aaben(deres, id);
	return { context, page: deres };
}

test('en afkrydsningsliste skrives, krydses af og gemmes som Markdown @forms', async ({ page }) => {
	const trouble = watchForTrouble(page);
	const id = await nyNote(page, '# Indkøb');
	await aaben(page, id);
	await markoerEfter(page, 'Indkøb');
	await page.keyboard.press('Enter');
	await page.keyboard.type('[ ] mælk');
	await page.keyboard.press('Enter');
	await page.keyboard.type('brød');
	await expect(page.locator('.page li.check')).toHaveText(['mælk', 'brød']);

	await kryds(page, 'mælk');
	await expect.poll(() => gemt(page, id)).toBe('# Indkøb\n- [x] mælk\n- [ ] brød');

	// Retur efter et punkt med kryds giver et uden.
	await markoerEfter(page, 'mælk');
	await page.keyboard.press('Enter');
	await page.keyboard.type('ost');
	await expect.poll(() => gemt(page, id)).toBe('# Indkøb\n- [x] mælk\n- [ ] ost\n- [ ] brød');

	// Retur på et tomt punkt er vejen ud af listen.
	await markoerEfter(page, 'brød');
	await page.keyboard.press('Enter');
	await page.keyboard.press('Enter');
	await page.keyboard.type('Husk poser');
	await expect.poll(() => gemt(page, id)).toBe(
		'# Indkøb\n- [x] mælk\n- [ ] ost\n- [ ] brød\nHusk poser'
	);

	await page.reload();
	await expect(page.locator('.page li.check[data-done=true]')).toHaveText(['mælk']);
	await kryds(page, 'mælk');
	await expect.poll(() => gemt(page, id)).toContain('- [ ] mælk');
	expect(trouble).toEqual([]);
});

test('knappen laver linjer om til en afkrydsningsliste og tilbage @forms', async ({ page }) => {
	const id = await nyNote(page, '# Pakke\nsko\ntelt\n\n- pande\n- gryde');
	await aaben(page, id);
	const knap = page.locator('.toolbar').getByRole('button', { name: 'Afkrydsningsliste' });

	await tekst(page).evaluate((root) => {
		root.focus();
		const [a, b] = root.querySelectorAll('p');
		getSelection().setBaseAndExtent(a.firstChild, 0, b.firstChild, 4);
	});
	await knap.click();
	await expect(page.locator('.page li.check')).toHaveText(['sko', 'telt']);
	await expect(knap).toHaveAttribute('aria-pressed', 'true');

	// Et punkt i en almindelig liste får en boks, uden at listen bliver taget ned.
	await markoerEfter(page, 'pande');
	await knap.click();
	await expect
		.poll(() => gemt(page, id))
		.toBe('# Pakke\n- [ ] sko\n- [ ] telt\n\n- [ ] pande\n- gryde');

	// Tastaturet kan det samme: kryds, og væk igen.
	await page.keyboard.press('ControlOrMeta+Shift+U');
	await expect.poll(() => gemt(page, id)).toContain('- [x] pande');
	await page.keyboard.press('ControlOrMeta+Shift+L');
	await expect.poll(() => gemt(page, id)).toMatch(/telt\n\n+pande\n+- gryde$/);
});

test('det, en anden skriver, dukker op, og markøren bliver stående @forms', async ({
	page,
	browser,
	baseURL
}) => {
	const trouble = watchForTrouble(page);
	const id = await nyNote(page, '# Fælles\n- [ ] mælk\n- [ ] brød\nTil sidst');
	await aaben(page, id);
	const anden = await medlaeser(page, browser, baseURL, id, 'editor');

	// Kristians markør står midt i en linje, den anden ændrer.
	await markoerEfter(page, 'brø');
	await markoerEfter(anden.page, 'brød');
	await anden.page.keyboard.type(' og smør');
	await expect(page.locator('.page li').nth(1)).toHaveText('brød og smør');
	await page.keyboard.type('XX');
	await expect(anden.page.locator('.page li').nth(1)).toHaveText('brøXXd og smør');

	// Et kryds ses med det samme, begge veje.
	await kryds(anden.page, 'mælk');
	await expect(page.locator('.page li').first()).toHaveAttribute('data-done', 'true');
	await kryds(page, 'mælk');
	await expect(anden.page.locator('.page li').first()).toHaveAttribute('data-done', 'false');

	// Titlen i listen følger med.
	await markoerEfter(anden.page, 'Fælles');
	await anden.page.keyboard.type(' indkøb');
	await expect(page.locator('.row strong', { hasText: 'Fælles indkøb' })).toBeVisible();
	expect(trouble).toEqual([]);
	await anden.context.close();
});

test('to skriver på samme tid, og ingen af dem mister noget @forms', async ({ page, browser, baseURL }) => {
	const id = await nyNote(page, '# Møde\nforan\nmidt\nbagved');
	await aaben(page, id);
	const anden = await medlaeser(page, browser, baseURL, id, 'editor');

	await markoerEfter(page, 'foran');
	await markoerEfter(anden.page, 'bagved');
	const mit = ' et to tre fire fem seks syv otte ni ti elleve tolv';
	const deres = ' en anden sætning skrevet samtidig nede i bunden af noten';
	await Promise.all([
		page.keyboard.type(mit, { delay: 60 }),
		anden.page.keyboard.type(deres, { delay: 60 })
	]);
	const helt = `# Møde\nforan${mit}\nmidt\nbagved${deres}`;
	await expect.poll(() => gemt(page, id)).toBe(helt);
	for (const p of [page, anden.page]) {
		await expect(p.locator('.page p')).toHaveText([`foran${mit}`, 'midt', `bagved${deres}`]);
	}
	await anden.context.close();
});

test('en gemning, der er undervejs, tager det andet med og ikke omvendt', async ({
	page,
	browser,
	baseURL
}) => {
	const id = await nyNote(page, '# Langsom\nen\nto');
	await aaben(page, id);
	const anden = await medlaeser(page, browser, baseURL, id, 'editor');

	// Hver gemning herfra er halvandet sekund om det, og der skrives videre imens.
	await page.route(`**/api/v1/notes/${id}`, async (route) => {
		if (route.request().method() === 'PATCH') await new Promise((ok) => setTimeout(ok, 1500));
		await route.continue();
	});
	await markoerEfter(page, 'en');
	await page.keyboard.type(' A');
	await page.waitForRequest((r) => r.method() === 'PATCH');
	await markoerEfter(anden.page, 'to');
	await anden.page.keyboard.type(' B');
	await page.keyboard.type(' C');
	await expect.poll(() => gemt(page, id)).toBe('# Langsom\nen A C\nto B');
	await expect(page.locator('.page p')).toHaveText(['en A C', 'to B']);
	await anden.context.close();
});

test('en, der kun må læse, ser ændringerne og kan ikke skrive', async ({
	page,
	browser,
	baseURL
}) => {
	const id = await nyNote(page, '# Læses\n- [ ] mælk');
	await aaben(page, id);
	const anden = await medlaeser(page, browser, baseURL, id, 'viewer');
	await expect(tekst(anden.page)).toHaveAttribute('contenteditable', 'false');
	await expect(anden.page.getByText('Kun læsning')).toBeVisible();
	await kryds(anden.page, 'mælk');
	await expect(anden.page.locator('.page li')).toHaveAttribute('data-done', 'false');
	await kryds(page, 'mælk');
	await expect(anden.page.locator('.page li')).toHaveAttribute('data-done', 'true');

	// Delingen tages tilbage, og noten går væk fra skærmen.
	const { shares } = await (await page.request.get(`/api/v1/notes/${id}/shares`)).json();
	await page.request.delete(`/api/v1/notes/${id}/shares/${shares[0].user.id}`);
	await expect(anden.page.getByText('ikke længere delt med dig')).toBeVisible();
	await expect(tekst(anden.page)).toHaveCount(0);
	await anden.context.close();
});

test('en ny note fra en anden skærm kommer på listen af sig selv', async ({ page }) => {
	await page.goto('/noter');
	await expect(page.getByRole('button', { name: 'Ny note' })).toBeVisible();
	await page.waitForTimeout(500);
	const id = await nyNote(page, 'Skrevet på telefonen');
	const row = page.locator('.row', { hasText: 'Skrevet på telefonen' });
	await expect(row).toBeVisible();
	await page.request.delete(`/api/v1/notes/${id}`);
	await expect(row).toHaveCount(0);
});

test('en ny udgave tegnes, som var noten lige åbnet @forms', async ({ page }) => {
	const udgaver = [
		'# A\nen\nto',
		'# A\nen\n\n- [ ] x\n  - [x] y\n- z\nto',
		'- [x] x\n- z',
		'# B\n```sh\nls -la\n```\n> citat\n> - punkt\nslut',
		'# B\n```sh\nls -la\ncd\n```\n> citat\nslut **fed** og [[Link]]',
		'',
		'1. en\n2. to\n\ntekst',
		'1. en\n2. to\n3. tre\n\ntekst\ntekst\ntekst',
		'tekst\ntekst'
	];
	const id = await nyNote(page, 'start');
	await aaben(page, id);
	const nu = () => tekst(page).evaluate((root) => root.innerHTML);
	const live = [];
	for (const body of udgaver) {
		const foer = await nu();
		await page.request.patch(`/api/v1/notes/${id}`, { data: { body } });
		await expect.poll(nu).not.toBe(foer);
		live.push(await nu());
	}
	for (const [i, body] of udgaver.entries()) {
		await page.request.patch(`/api/v1/notes/${id}`, { data: { body } });
		await aaben(page, id);
		expect(live[i], body).toBe(await nu());
	}
});
