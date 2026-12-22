/**
 * The saved-filter language, for when there is no server to ask.
 *
 * The counterpart of internal/filterquery, which compiles the same text to SQL.
 * local.spec.js runs the same expressions through both and compares what they
 * select: change one, and it fails until the other has followed.
 *
 * SQL has three answers, not two, and it shows. "!today" leaves out a task with no
 * date, because whether nothing equals today is unknown, and so is the opposite of
 * that. `null` below is that third answer.
 */
import { asciiLower, like } from './text.js';

const MAX_TOKENS = 200;
const MAX_DEPTH = 32;

/** What a filter that cannot be read is answered with. The server's own shape. */
export class FilterError extends Error {}

const not = (a) => (a === null ? null : !a);
const and = (a, b) => (a === false || b === false ? false : a === null || b === null ? null : true);
const or = (a, b) => (a === true || b === true ? true : a === null || b === null ? null : false);

/** Compares only when there is something to compare. */
const known = (value, test) => (value === undefined || value === '' ? null : test(value));

function tokenize(query) {
	const out = [];
	for (const [text] of query.matchAll(/[&|,!()]|[^&|,!()]+/g)) {
		if (text.trim()) out.push(text.trim());
	}
	return out;
}

/**
 * Reads an expression into a test.
 *
 * `about` is what is not in the text: `me`, `projects`, `labels` and `people` as the
 * copy holds them, and `day(n)`, the date n days from today where the person is.
 */
export function compileFilter(query, about) {
	const tokens = tokenize(query);
	if (!tokens.length) throw new FilterError('filteret er tomt');
	if (tokens.length > MAX_TOKENS) throw new FilterError('filteret er for langt');
	let at = 0;
	let depth = 0;

	const either = () => {
		let left = both();
		while (tokens[at] === '|' || tokens[at] === ',') {
			at++;
			const [a, b] = [left, both()];
			left = (task) => or(a(task), b(task));
		}
		return left;
	};
	const both = () => {
		let left = term();
		while (tokens[at] === '&') {
			at++;
			const [a, b] = [left, term()];
			left = (task) => and(a(task), b(task));
		}
		return left;
	};
	const term = () => {
		if (at >= tokens.length) throw new FilterError('filteret slutter midt i et udtryk');
		if (++depth > MAX_DEPTH) throw new FilterError('filteret har for mange niveauer');
		try {
			const token = tokens[at++];
			if (token === '!') {
				const inner = term();
				return (task) => not(inner(task));
			}
			if (token === '(') {
				const inner = either();
				if (tokens[at] !== ')') throw new FilterError('der mangler en afsluttende parentes');
				at++;
				return inner;
			}
			if (token === ')') throw new FilterError('uventet )');
			if ('&|,'.includes(token)) {
				throw new FilterError(`"${token}" står hvor der skulle stå et søgeord`);
			}
			return atom(token, about);
		} finally {
			depth--;
		}
	};

	const test = either();
	if (at < tokens.length) throw new FilterError(`kunne ikke læse "${tokens[at]}"`);
	return (task) => test(task) === true;
}

const bare = (s) => s.trim().replace(/^"+|"+$/g, '').trim();

function atom(text, about) {
	const lower = text.toLowerCase();
	const due = (test) => (task) => known(task.due_date, test);
	/** A date is either there or not, so "between" never comes out unknown. */
	const between = (from, to) => (task) =>
		!!task.due_date && task.due_date >= from && task.due_date <= to;

	if (lower.startsWith('#')) return project(bare(text.slice(1)), about);
	if (lower.startsWith('@')) return label(bare(text.slice(1)), about);
	if (lower.startsWith('assigned to:') || lower.startsWith('tildelt:')) {
		return assignee(bare(text.slice(text.indexOf(':') + 1)), about);
	}

	switch (lower) {
		case 'assigned':
		case 'tildelt':
			return (task) => !!task.assignee_id;
		case 'no date':
		case 'ingen dato':
		case 'no due date':
			return (task) => !task.due_date;
		case 'overdue':
		case 'forsinket':
		case 'over due':
			return (task) => !!task.due_date && task.due_date < about.day(0);
		case 'today':
		case 'i dag':
		case 'idag':
			return due((d) => d === about.day(0));
		case 'tomorrow':
		case 'i morgen':
		case 'imorgen':
			return due((d) => d === about.day(1));
		case 'yesterday':
		case 'i går':
		case 'igar':
			return due((d) => d === about.day(-1));
		case 'recurring':
		case 'gentagen':
		case 'gentagne':
			return (task) => !!task.recurrence_rule;
		case 'completed':
		case 'færdig':
		case 'afsluttet':
			return (task) => task.completed;
		case 'subtask':
		case 'underopgave':
			return (task) => !!task.parent_id;
	}

	if (/^p[1-4]$/.test(lower)) return (task) => task.priority === Number(lower[1]);

	const span = /^(\d+)\s+(days|dage|day|dag|weeks|uger|week|uge)$/.exec(lower);
	if (span && Number(span[1]) <= 3650) {
		const days = Number(span[1]) * (/^(w|u)/.test(span[2]) ? 7 : 1);
		return between(about.day(0), about.day(days));
	}

	if (isDate(lower)) return due((d) => d === lower);

	return (task) => like(task.content, `%${text}%`) || like(task.description ?? '', `%${text}%`);
}

function isDate(s) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
	const d = new Date(`${s}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function project(name, about) {
	if (!name) throw new FilterError('#: der mangler et projektnavn');
	const wanted = asciiLower(name);
	const ids = new Set(
		about.projects.filter((p) => asciiLower(p.name) === wanted).map((p) => p.id)
	);
	return (task) => ids.has(task.project_id);
}

/** Labels are personal: a word that is only somebody else's label is not one here. */
function label(name, about) {
	if (!name) throw new FilterError('@: der mangler et etiketnavn');
	const wanted = asciiLower(name);
	if (!about.labels.some((l) => asciiLower(l.name) === wanted)) return () => false;
	return (task) => (task.labels ?? []).some((l) => asciiLower(l) === wanted);
}

function assignee(who, about) {
	if (!who) throw new FilterError('assigned to: der mangler et navn');
	const lower = who.toLowerCase();
	if (lower === 'me' || lower === 'mig') {
		return (task) => known(task.assignee_id, (id) => id === about.me.id);
	}
	if (['none', 'ingen', 'nobody'].includes(lower)) return (task) => !task.assignee_id;
	const wanted = asciiLower(who);
	const ids = new Set(
		about.people
			.filter((p) => asciiLower(p.name) === wanted || asciiLower(p.email ?? '') === wanted)
			.map((p) => p.id)
	);
	return (task) => known(task.assignee_id, (id) => ids.has(id));
}
