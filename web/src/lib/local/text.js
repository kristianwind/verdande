/**
 * Comparing text the way the server does, so a search with no network finds what
 * the same search finds with one. Each has its counterpart in Go, named beside it.
 */

/** store.FoldDanish: what somebody types when they have no æ, ø or å. */
export const foldDanish = (s) =>
	s.replace(/[øØ]/g, 'o').replace(/[æÆ]/g, 'ae').replace(/[åÅ]/g, 'aa');

/** SQLite's own lower(): A to Z and nothing else. */
export const asciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** SQLite's LIKE: % is anything, _ is one character, A to Z whichever case. */
export function like(text, pattern) {
	const source = asciiLower(pattern)
		.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		.replace(/%/g, '.*')
		.replace(/_/g, '.');
	return new RegExp(`^${source}$`, 'su').test(asciiLower(text));
}

/** store.SearchTerms: letters and digits, sixteen words at most. */
export const searchTerms = (query) =>
	(query.slice(0, 512).match(/[\p{L}\p{Nd}]+/gu) ?? []).slice(0, 16);
