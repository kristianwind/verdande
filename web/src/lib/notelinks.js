/**
 * Adresser i en note, mens den redigeres.
 *
 * I filen er en adresse bare tekst, og det bliver den ved med at være: `<a>` findes
 * kun på skærmen, og htmlToMarkdown læser teksten i den. Derfor kan et link heller
 * aldrig vise én adresse og føre til en anden.
 *
 * Hvad der er en adresse, afgøres ét sted, i linkify.js, som opgaverne også bruger.
 */
import { linkify } from './linkify.js';

const isLink = (node) => node.nodeName === 'A' && !node.classList.contains('notelink');
const isRun = (node) => node.nodeType === Node.TEXT_NODE || isLink(node);

/** Kode er kode, og et notelink er allerede et link. */
const closed = (node) =>
	node.nodeType !== Node.ELEMENT_NODE || /^(CODE|PRE|BUTTON|A)$/.test(node.nodeName);

/** Tekst og links, der står op ad hinanden, og som derfor skal læses som ét. */
function* runs(root) {
	let run = [];
	for (const child of [...root.childNodes]) {
		if (isRun(child)) {
			run.push(child);
			continue;
		}
		if (run.length) yield run;
		run = [];
		if (!closed(child)) yield* runs(child);
	}
	if (run.length) yield run;
}

const textOf = (run) => run.map((n) => n.textContent).join('');

/** Hvor i en tekst adresserne står. */
function wanted(text) {
	let at = 0;
	const out = [];
	for (const piece of linkify(text)) {
		if (piece.href) out.push({ start: at, end: at + piece.text.length, href: piece.href });
		at += piece.text.length;
	}
	return out;
}

/** Hvor de links står, der er der nu. */
function present(run) {
	let at = 0;
	const out = [];
	for (const node of run) {
		const end = at + node.textContent.length;
		if (isLink(node)) out.push({ start: at, end, href: node.getAttribute('href'), node });
		at = end;
	}
	return out;
}

const same = (a, b) => a.start === b.start && a.end === b.end && a.href === b.href;

function* texts(node) {
	if (node.nodeType === Node.TEXT_NODE) yield node;
	else for (const child of node.childNodes) yield* texts(child);
}

/** Tekstknuden, der rummer tegn nummer `offset`. `after` vælger den næste på en grænse. */
function pointAt(nodes, offset, after = false) {
	let at = 0;
	let last = null;
	for (const node of nodes) {
		for (const text of texts(node)) {
			const end = at + text.length;
			if (after ? offset < end : offset <= end) return [text, offset - at];
			last = [text, text.length];
			at = end;
		}
	}
	return last;
}

function rangeOf(run, start, end) {
	const range = document.createRange();
	range.setStart(...pointAt(run, start, true));
	range.setEnd(...pointAt(run, end));
	return range;
}

function offsetIn(run, container, offset) {
	if (!run.some((n) => n.contains(container))) return null;
	const range = document.createRange();
	range.setStartBefore(run[0]);
	range.setEnd(container, offset);
	return range.toString().length;
}

/** Gennem browserens egne kommandoer, så ⌘Z stadig virker på det, der lige er skrevet. */
function byCommand(range, href) {
	const selection = window.getSelection();
	selection.removeAllRanges();
	selection.addRange(range);
	if (href) document.execCommand('createLink', false, href);
	else document.execCommand('unlink');
}

const unwrap = (a) => a.replaceWith(...a.childNodes);

/** Direkte i dokumentet. Til når editoren har mistet fokus: en kommando ville tage det
 *  tilbage. */
function byHand(range, href, node) {
	if (!href) return unwrap(node);
	const inner = range.extractContents();
	inner.querySelectorAll('a').forEach(unwrap);
	const a = document.createElement('a');
	a.href = href;
	a.append(inner);
	range.insertNode(a);
	for (const beside of [a.previousSibling, a.nextSibling]) {
		if (beside && isLink(beside) && !beside.textContent) beside.remove();
	}
}

/**
 * Browseren skriver mellemrummet efter et link som et hårdt mellemrum. Flytter linket sig,
 * står det tilbage midt i en sætning, så det gøres almindeligt først. Lige langt, så
 * fortryd stadig rammer de rigtige tegn.
 */
function soften(run) {
	run.forEach((node, i) => {
		if (i && !isLink(node) && /^\u00a0\S/.test(node.data)) node.replaceData(0, 1, ' ');
	});
}

/** Den første ting, der ikke passer, eller null. */
function mismatch(root) {
	for (const run of runs(root)) {
		const want = wanted(textOf(run));
		const have = present(run);
		const wrong = have.find((h) => !want.some((w) => same(w, h)));
		if (wrong) return { run, ...wrong, href: null };
		const missing = want.find((w) => !have.some((h) => same(w, h)));
		if (missing) return { run, ...missing };
	}
	return null;
}

/**
 * Gør adresserne i `root` til links, og links, der ikke længere er en adresse, til
 * tekst. Teksten selv ændres aldrig, og markøren bliver stående.
 *
 * @param {Element} root
 * @param {{ typing?: boolean, caret?: boolean }} how  `typing`: editoren har fokus, og
 *   ændringen skal kunne fortrydes. `caret`: sæt markøren tilbage bagefter.
 */
export function linkUp(root, { typing = false, caret = typing } = {}) {
	const selection = window.getSelection();
	// Et loft, så en browser, der svarer uventet på en kommando, ikke holder os her.
	for (let i = 0; i < 200; i++) {
		const fix = mismatch(root);
		if (!fix) return;
		const { run, start, end, href, node } = fix;
		const parent = run[0].parentNode;
		const before = run[0].previousSibling;
		const ends = [
			[selection?.anchorNode, selection?.anchorOffset],
			[selection?.focusNode, selection?.focusOffset]
		];
		const held = ends.map(([n, o]) => (n ? offsetIn(run, n, o) : null));

		soften(run);
		(typing ? byCommand : byHand)(rangeOf(run, start, end), href, node);

		if (!caret || !ends[0][0]) continue;
		const now = [];
		let next = before ? before.nextSibling : parent.firstChild;
		for (; next && isRun(next); next = next.nextSibling) now.push(next);
		const [anchor, focus] = held.map((offset, k) =>
			offset === null ? ends[k] : pointAt(now, offset)
		);
		if (anchor?.[0]?.isConnected && focus?.[0]?.isConnected) {
			selection.setBaseAndExtent(...anchor, ...focus);
		}
	}
}

/** Adressen, et link fører til lige nu, også når der er rettet i det, siden det blev lavet. */
export function hrefOf(link) {
	const run = [link];
	while (run[0].previousSibling && isRun(run[0].previousSibling)) run.unshift(run[0].previousSibling);
	while (run.at(-1).nextSibling && isRun(run.at(-1).nextSibling)) run.push(run.at(-1).nextSibling);
	const { start, end } = present(run).find((h) => h.node === link);
	return wanted(textOf(run)).find((w) => w.start < end && w.end > start)?.href ?? null;
}
