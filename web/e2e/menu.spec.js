import { test, expect } from '@playwright/test';

/**
 * Menuens overskrifter hører til det, der står under dem.
 *
 * Meldt fra brug: »overskrifter/mapper har for meget luft til underpunkterne«. Der
 * var 41 px ned til mappens første projekt og 44 px op til gruppen før, så
 * overskriften svævede midt imellem to grupper. Det er forholdet mellem de to
 * afstande, der gør en overskrift til en overskrift, og det er det, der måles her.
 */

const GRUPPER = [
	{ id: 'g1', name: 'Arbejde', color: 'blue', sort_order: 1, collapsed: false },
	{ id: 'g2', name: 'Hjemme', color: 'green', sort_order: 2, collapsed: false }
];

const PROJEKTER = [
	['p1', 'Kunder', 'g1', 3],
	['p2', 'Lancering', 'g1', 0],
	['p3', 'Haven', 'g2', 2]
];

/** En konto med to mapper og uden en etiket i brug. */
async function medMapper(page, grupper = GRUPPER) {
	await page.route(/\/api\/v1\/projects(\?.*)?$/, async (route) => {
		if (route.request().method() !== 'GET') return route.continue();
		const res = await route.fetch();
		const body = await res.json();
		const inbox = body.projects.find((p) => p.is_inbox);
		const lavet = PROJEKTER.map(([id, name, group_id, open_count], i) => ({
			...inbox,
			id,
			name,
			group_id,
			open_count,
			is_inbox: false,
			role: 'owner',
			color: 'blue',
			sort_order: i + 1
		}));
		await route.fulfill({ json: { ...body, projects: [inbox, ...lavet] } });
	});
	await page.route(/\/api\/v1\/project-groups(\?.*)?$/, async (route) => {
		if (route.request().method() !== 'GET') return route.continue();
		await route.fulfill({ json: { groups: grupper } });
	});
	await page.route(/\/api\/v1\/labels(\?.*)?$/, (route) =>
		route.fulfill({ json: { labels: [{ id: 'l1', name: 'gammel', task_count: 0 }] } })
	);
	await page.goto('/');
	const menu = page.getByRole('navigation', { name: 'Hovedmenu' });
	await expect(menu.getByRole('link', { name: 'Haven' })).toBeVisible();
	return menu;
}

const midte = (locator) =>
	locator.evaluate((el) => {
		const box = el.getBoundingClientRect();
		return { y: box.top + box.height / 2, h: box.height };
	});

/** Hvor selve teksten begynder, uanset hvilken boks den står i. */
const tekstkant = (locator, ord) =>
	locator.evaluate((el, ord) => {
		const gang = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		while (gang.nextNode()) {
			const at = gang.currentNode.data.indexOf(ord);
			if (at < 0) continue;
			const range = document.createRange();
			range.setStart(gang.currentNode, at);
			range.setEnd(gang.currentNode, at + ord.length);
			return range.getBoundingClientRect().left;
		}
		return null;
	}, ord);

test('en mappe står tæt på sine egne projekter og langt fra gruppen før', async ({ page }) => {
	const menu = await medMapper(page);
	const [sidste, mappe, forste] = await Promise.all([
		midte(menu.getByRole('link', { name: 'Lancering' })),
		midte(menu.getByRole('heading', { name: 'Hjemme' })),
		midte(menu.getByRole('link', { name: 'Haven' }))
	]);
	const ned = forste.y - mappe.y;
	const op = mappe.y - sidste.y;

	// Ikke mere luft end mellem to projekter, og tydeligt mere over end under.
	expect(ned, `${ned}px ned til første projekt`).toBeLessThanOrEqual(forste.h + 2);
	expect(op - ned, `${op}px op og ${ned}px ned`).toBeGreaterThanOrEqual(10);

	// Navnene begynder i samme kant: visning, sektion, mappe og projekt.
	const kanter = await Promise.all([
		tekstkant(menu.getByRole('link', { name: 'Noter' }), 'Noter'),
		tekstkant(menu.getByRole('heading', { name: 'Projekter' }), 'Projekter'),
		tekstkant(menu.getByRole('heading', { name: 'Hjemme' }), 'Hjemme'),
		tekstkant(menu.getByRole('link', { name: 'Haven' }), 'Haven')
	]);
	expect(Math.max(...kanter) - Math.min(...kanter), `kanterne: ${kanter}`).toBeLessThanOrEqual(1.5);
});

test('pilen viser, at en mappe er foldet, og folder den ud igen', async ({ page }) => {
	const menu = await medMapper(page, [{ ...GRUPPER[0], collapsed: true }, GRUPPER[1]]);
	const sendt = [];
	await page.route('**/api/v1/project-groups/g1', async (route) => {
		const what = route.request().postDataJSON();
		sendt.push(what);
		await route.fulfill({ json: { ...GRUPPER[0], ...what } });
	});

	const mappe = menu.locator('.folder-head').filter({ hasText: 'Arbejde' });
	const aaben = menu.locator('.folder-head').filter({ hasText: 'Hjemme' });

	// Foldet: pilen står der uden en mus over. Åben: først når musen er der.
	await expect(mappe.locator('.chevron')).toHaveCSS('opacity', '1');
	await expect(aaben.locator('.chevron')).toHaveCSS('opacity', '0');
	await aaben.hover();
	await expect(aaben.locator('.chevron')).toHaveCSS('opacity', '1');

	await expect(menu.getByRole('link', { name: 'Kunder' })).toBeHidden();
	await mappe.locator('.fold-arrow').click();
	await expect(menu.getByRole('link', { name: 'Kunder' })).toBeVisible();
	expect(sendt).toEqual([{ collapsed: false }]);
});

test('Etiketter står der ikke, når ingen etiket er i brug', async ({ page }) => {
	const menu = await medMapper(page);
	await expect(menu.getByRole('heading', { name: 'Projekter' })).toBeVisible();
	await expect(menu.getByRole('heading', { name: 'Etiketter' })).toHaveCount(0);
});

test('tandhjulet står ved navnet og fører til indstillingerne', async ({ page }) => {
	const menu = await medMapper(page);
	const gear = menu.getByRole('link', { name: 'Indstillinger' });
	const [hjul, navn] = await Promise.all([midte(gear), midte(menu.locator('.user'))]);
	expect(Math.abs(hjul.y - navn.y)).toBeLessThanOrEqual(1);
	await gear.click();
	await expect(page).toHaveURL(/\/indstillinger/);
});
