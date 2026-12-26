/**
 * Lægger en ny udgave af en note ind i editoren, mens nogen står i den.
 *
 * En note, en anden skriver i, skal kunne skifte tekst, uden at den, der læser eller
 * skriver, bliver flyttet. At sætte `innerHTML` på det hele sender markøren til
 * begyndelsen og taber markeringen. Derfor udskiftes kun de blokke, der er blevet
 * anderledes, og står markøren i en af dem, sættes den tilbage ved den samme tekst.
 */
import { htmlToMarkdown } from './richtext.js';

const BLOCK = /^(P|H[1-6]|UL|OL|LI|PRE|BLOCKQUOTE|DIV)$/;

/** Hvad en blok bliver til i filen. To blokke, der bliver til det samme, er ens. */
const written = (node) => htmlToMarkdown({ childNodes: [node] });

/** Kopiér-knappen i en kodeblok er ikke tekst. */
const skipped = (node) => node.nodeType === 1 && node.classList.contains('copy');

/** Teksten i rækkefølge, med ét tegn for hver blok, der begynder. */
function* pieces(node) {
	if (node.nodeType === 3) return yield { node, text: node.data };
	if (skipped(node)) return;
	if (node.nodeType === 1 && BLOCK.test(node.tagName)) yield { node, text: '\n' };
	for (const child of node.childNodes) yield* pieces(child);
}

const textOf = (nodes) => {
	let text = '';
	for (const node of nodes) for (const piece of pieces(node)) text += piece.text;
	return text;
};

/** Hvor langt inde i `nodes` et punkt i dokumentet ligger, eller null uden for dem. */
function offsetOf(nodes, container, offset) {
	if (!nodes.some((n) => n.contains(container))) return null;
	const range = document.createRange();
	range.setStartBefore(nodes[0]);
	range.setEnd(container, offset);
	return textOf([range.cloneContents()]).length;
}

/** Det omvendte: punktet, der ligger så langt inde. */
function pointAt(nodes, offset) {
	let at = 0;
	let found = null;
	for (const node of nodes) {
		for (const piece of pieces(node)) {
			const isText = piece.node.nodeType === 3;
			if (isText && offset <= at + piece.text.length) {
				return [piece.node, Math.max(0, offset - at)];
			}
			at += piece.text.length;
			// En tom blok har ingen tekst at stå i; så er det blokken selv.
			if (!isText && at <= offset) found = [piece.node, 0];
			if (at > offset) return found ?? [piece.node, 0];
		}
	}
	return found;
}

/** Den samme plads i den nye tekst: det, der stod omkring markøren, gør det stadig. */
export function follow(offset, before, after) {
	const least = Math.min(before.length, after.length);
	let head = 0;
	while (head < least && before[head] === after[head]) head++;
	if (offset <= head) return offset;
	let tail = 0;
	while (tail < least - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
	if (offset >= before.length - tail) return after.length - (before.length - offset);
	return Math.min(offset, after.length - tail);
}

/**
 * @param {HTMLElement} editor
 * @param {string} html  den nye udgave, som markdownToHtml tegner den
 */
export function revise(editor, html) {
	// En skabelon er sovende: et billede i den hentes først, når det sættes ind.
	const template = document.createElement('template');
	template.innerHTML = html;

	const old = [...editor.childNodes];
	const fresh = [...template.content.childNodes];
	// Tomme linjer sidst i noten bliver ikke gemt, så de er her og ikke i den nye
	// udgave. Den, der lige har trykket retur, står i en af dem.
	while (old.length > 1 && written(old.at(-1)) === '') old.pop();
	while (fresh.length > 1 && written(fresh.at(-1)) === '') fresh.pop();

	const was = old.map(written);
	const is = fresh.map(written);
	let head = 0;
	while (head < old.length && head < fresh.length && was[head] === is[head]) head++;
	let tail = 0;
	while (
		tail < old.length - head &&
		tail < fresh.length - head &&
		was.at(-1 - tail) === is.at(-1 - tail)
	) {
		tail++;
	}
	const out = old.slice(head, old.length - tail);
	const into = fresh.slice(head, fresh.length - tail);
	if (!out.length && !into.length) return;

	const selection = window.getSelection();
	const held =
		out.length && selection?.rangeCount
			? [
					offsetOf(out, selection.anchorNode, selection.anchorOffset),
					offsetOf(out, selection.focusNode, selection.focusOffset)
				]
			: [null, null];
	const kept = [
		[selection?.anchorNode, selection?.anchorOffset],
		[selection?.focusNode, selection?.focusOffset]
	];
	const before = textOf(out);

	const next = out.length ? out.at(-1).nextSibling : (old[head] ?? old.at(-1)?.nextSibling ?? null);
	for (const node of out) node.remove();
	for (const node of into) editor.insertBefore(node, next);

	if (held[0] === null && held[1] === null) return;
	const after = textOf(into);
	const around = into.length ? into : [...editor.childNodes].slice(Math.max(0, head - 1), head + 1);
	const [anchor, focus] = held.map((offset, i) =>
		offset === null ? kept[i] : pointAt(around, into.length ? follow(offset, before, after) : Infinity)
	);
	if (anchor?.[0] && focus?.[0]) selection.setBaseAndExtent(...anchor, ...focus);
}
