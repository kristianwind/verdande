/**
 * What the server would have said, worked out from the copy on this device.
 *
 * One function: a path in, the same JSON out — or `undefined` for a question the
 * copy cannot answer, and then the caller says there is no connection. It never
 * guesses: a task that is not in the copy is not "not found", it is not known.
 *
 * Nothing here reads a clock, a database or the network, so local.spec.js can ask
 * the server and this the same questions and compare the answers whole.
 */
import { FilterError, compileFilter } from './filter.js';
import { foldDanish, like, searchTerms } from './text.js';

/** How much of a note a list carries. `previewChars` in notes_handlers.go. */
const PREVIEW = 400;
/** `allTasksCap` in views_handlers.go. */
const ALL_TASKS = 2000;

/** Today where the person is, not where the device or the server is. */
function dayIn(timezone, now, offset = 0) {
	let date;
	try {
		date = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone || 'UTC' }).format(now);
	} catch {
		date = new Date(now).toISOString().slice(0, 10);
	}
	// Moved as a date and never as a time: a day is not always 24 hours long.
	const day = new Date(`${date}T00:00:00Z`);
	day.setUTCDate(day.getUTCDate() + offset);
	return day.toISOString().slice(0, 10);
}

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const at = (iso) => (iso ? Date.parse(iso) : 0);

/** `order` in store/tasks.go: put aside last, no date last, then date and priority. */
function inOrder(tasks, now) {
	const asleep = (t) => (at(t.snoozed_until) > now ? 1 : 0);
	return [...tasks].sort(
		(a, b) =>
			asleep(a) - asleep(b) ||
			(a.due_date ? 0 : 1) - (b.due_date ? 0 : 1) ||
			compare(a.due_date ?? '', b.due_date ?? '') ||
			a.priority - b.priority ||
			a.sort_order - b.sort_order ||
			at(a.created_at) - at(b.created_at) ||
			compare(a.id, b.id)
	);
}

/** `OpenFirst` in store/tasks.go: a limit cuts off history, not what is left to do. */
const openFirst = (tasks, now) =>
	inOrder(tasks, now).sort((a, b) =>
		a.completed && b.completed
			? at(b.completed_at) - at(a.completed_at)
			: Number(a.completed) - Number(b.completed)
	);

const newestDone = (tasks) =>
	[...tasks].sort(
		(a, b) => at(b.completed_at) - at(a.completed_at) || compare(b.id, a.id)
	);

/** A task as a list has it, without what only the open one shows. */
function row(task) {
	const { comments: _c, attachments: _a, reminders: _r, ...rest } = task;
	return rest;
}

/** A note as a list has it. See `briefly` in notes_handlers.go. */
function brief(note) {
	const { links: _l, ...rest } = note;
	const preview = [...note.body].slice(0, PREVIEW).join('');
	return { ...rest, body: '', ...(preview ? { preview } : {}) };
}

function whole(note) {
	const { shared_with_me: _s, owner: _o, ...rest } = note;
	return rest;
}

const limit = (raw, standard, max) => {
	const n = /^\d+$/.test(raw ?? '') ? Number(raw) : 0;
	return n > 0 ? Math.min(n, max) : standard;
};

/**
 * Answers one GET.
 *
 * `copy` is `{ tasks, notes, lists, notesOnly }`, `path` what api.js was about to
 * ask for. Throws a FilterError for a filter that cannot be read, which the server
 * also refuses.
 */
export function answer(copy, path, now = Date.now()) {
	const url = new URL(path, 'http://local');
	const q = url.searchParams;
	const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
	const route = parts.map((p, i) => (i === 1 && !WORDS.has(p) ? ':id' : p)).join('/');
	const handler = ROUTES[route] ?? ROUTES[parts.slice(0, 2).join('/') + '/*'];
	if (!handler) return undefined;
	if (copy.notesOnly && TASK_ROUTES.test(route)) return undefined;
	return handler(new View(copy, now), q, parts);
}

/** True for a path `answer` has an answer to, without working it out. */
export function answerable(path) {
	const [first, second, ...rest] = path.split('?')[0].split('/').filter(Boolean);
	const parts = [first, second && !WORDS.has(second) ? ':id' : second, ...rest].filter(Boolean);
	return !!(ROUTES[parts.join('/')] ?? ROUTES[parts.slice(0, 2).join('/') + '/*']);
}

/** Second parts of a path that are words and not ids. */
const WORDS = new Set(['me', 'preview', 'linking', 'quick-add', 'import']);
const TASK_ROUTES = /^(tasks|today|upcoming|delegated|all-tasks|filters|labels|projects\/:id\/sections)/;

class View {
	constructor(copy, now) {
		Object.assign(this, copy.lists);
		this.copy = copy;
		this.now = now;
		this.archived = new Set(this.projects.filter((p) => p.archived).map((p) => p.id));
	}

	day(offset = 0) {
		return dayIn(this.me.timezone, this.now, offset);
	}

	task(id) {
		return this.copy.tasks.find((t) => t.id === id);
	}

	/** Open tasks that pass the test, in the order every list has. */
	open(test) {
		return inOrder(
			this.copy.tasks.filter((t) => !t.completed && test(t)),
			this.now
		).map(row);
	}

	filtered(query, max) {
		const people = [...this.people, ...Object.values(this.members).flat()].map((p) => ({
			...p,
			id: p.id ?? p.user_id
		}));
		const test = compileFilter(query, { ...this, people, day: (n) => this.day(n) });
		const finished = /completed|færdig|afsluttet/i.test(query);
		return {
			tasks: openFirst(
				this.copy.tasks.filter((t) => (finished || !t.completed) && test(t)),
				this.now
			)
				.slice(0, max)
				.map(row)
		};
	}

	/** Words anywhere in the text, or a label. The arms of `Search` in ListTasks. */
	found(query) {
		const terms = searchTerms(query).map(plain);
		if (!terms.length) return () => true;
		const label = `%${query.trim().toLowerCase()}%`;
		return (t) => {
			const text = plain(`${t.content} ${t.description ?? ''}`);
			return terms.every((w) => text.includes(w)) || (t.labels ?? []).some((l) => like(l, label));
		};
	}

	/** Pinned first, then the last one touched. */
	notes(test) {
		return this.copy.notes
			.filter(test)
			.sort((a, b) => Number(b.pinned) - Number(a.pinned) || at(b.updated_at) - at(a.updated_at));
	}
}

const plain = (s) => foldDanish(s.toLowerCase());

/** `scoreNote` in store/notes.go: a word in the title is what the note is about. */
function score(note, terms) {
	const count = (text, word) => text.split(word).length - 1;
	const title = plain(note.title);
	const body = plain(note.body);
	let sum = 0;
	for (const term of terms) {
		const inTitle = count(title, term);
		const inBody = count(body, term);
		if (!inTitle && !inBody) return 0;
		sum += 10 * Math.min(inTitle, 3) + Math.min(inBody, 5);
	}
	return sum;
}

function searchNotes(view, query) {
	const terms = searchTerms(query).map(plain);
	if (!terms.length) return [];
	return view.copy.notes
		.map((note) => ({ note, score: score(note, terms) }))
		.filter((f) => f.score)
		.sort((a, b) => b.score - a.score || at(b.note.updated_at) - at(a.note.updated_at))
		.slice(0, 50)
		.map((f) => f.note);
}

const ROUTES = {
	'auth/me': (v) => v.me,
	projects: (v, q) => ({
		projects: v.projects.filter((p) => q.get('archived') === 'true' || !p.archived)
	}),
	'projects/:id': (v, _q, [, id]) => v.projects.find((p) => p.id === id),
	'projects/:id/sections': (v, _q, [, id]) =>
		v.projects.some((p) => p.id === id)
			? { sections: v.sections.filter((s) => s.project_id === id) }
			: undefined,
	// Who is in it. Who else it could be shared with, and who has been invited, is
	// for changing it, and that needs the server.
	'projects/:id/members': (v, _q, [, id]) =>
		v.members[id] && { members: v.members[id], candidates: [], pending: [] },
	'project-groups': (v) => ({ groups: v.groups }),
	'project-groups/:id': (v, _q, [, id]) => {
		const group = v.groups.find((g) => g.id === id);
		if (!group) return undefined;
		const open = v.copy.tasks.filter((t) => !t.completed && !t.parent_id);
		return {
			group,
			projects: v.projects
				.filter((p) => p.group_id === id && !p.archived)
				.map((p) => ({ ...p, open_tasks: open.filter((t) => t.project_id === p.id).length })),
			attachments: v.group_files[id] ?? []
		};
	},
	people: (v) => ({ people: v.people }),
	labels: (v) => ({ labels: v.labels }),

	filters: (v) => ({ filters: v.filters }),
	'filters/:id/tasks': (v, q, [, id]) => {
		const filter = v.filters.find((f) => f.id === id);
		return filter && v.filtered(filter.query, limit(q.get('limit'), ALL_TASKS, ALL_TASKS));
	},
	'filters/preview': (v, q) => v.filtered(q.get('query') ?? '', limit(q.get('limit'), ALL_TASKS, ALL_TASKS)),

	today: (v) => {
		const date = v.day();
		const tasks = v.open((t) => t.due_date && t.due_date <= date).slice(0, 500);
		return {
			date,
			overdue: tasks.filter((t) => t.due_date < date),
			today: tasks.filter((t) => t.due_date === date)
		};
	},
	upcoming: (v, q) => {
		const days = limit(q.get('days'), 7, 31);
		const last = v.day(days - 1);
		const tasks = v.open((t) => t.due_date >= v.day() && t.due_date <= last);
		return {
			days: Array.from({ length: days }, (_, i) => v.day(i)).map((date) => ({
				date,
				tasks: tasks.filter((t) => t.due_date === date)
			}))
		};
	},
	delegated: (v, q) => {
		const tasks = v
			.open((t) => t.assignee_id && t.assignee_id !== v.me.id)
			.slice(0, limit(q.get('limit'), ALL_TASKS, ALL_TASKS));
		const ids = [...new Set(tasks.map((t) => t.assignee_id))];
		const people = ids.map((id) => {
			const p = v.people.find((x) => x.id === id) ?? { name: 'Ukendt', avatar_color: '#8a8f98' };
			return {
				user_id: id,
				name: p.name,
				avatar_color: p.avatar_color,
				tasks: tasks.filter((t) => t.assignee_id === id)
			};
		});
		return { people: people.sort((a, b) => compare(a.name.toLowerCase(), b.name.toLowerCase())) };
	},
	'all-tasks': (v) => {
		const tasks = v.open((t) => !t.parent_id && !v.archived.has(t.project_id));
		return { tasks: tasks.slice(0, ALL_TASKS), truncated: tasks.length > ALL_TASKS };
	},

	tasks: (v, q) => {
		const is = (name, value) => !q.get(name) || q.get(name) === value;
		const who = q.get('assignee_id') === 'me' ? v.me.id : q.get('assignee_id');
		const label = v.labels.find((l) => l.id === q.get('label_id'))?.name;
		const found = v.found(q.get('q') ?? '');
		const state = q.get('completed');
		const tasks = v.copy.tasks.filter(
			(t) =>
				(state === 'include' || t.completed === (state === 'only')) &&
				is('project_id', t.project_id) &&
				is('section_id', t.section_id) &&
				is('parent_id', t.parent_id) &&
				is('priority', String(t.priority)) &&
				(!who || t.assignee_id === who) &&
				(!q.get('label_id') || (label !== undefined && t.labels.includes(label))) &&
				(q.get('top_level') !== 'true' || !t.parent_id) &&
				(q.get('no_date') !== 'true' || !t.due_date) &&
				(!q.get('due_before') || (t.due_date && t.due_date <= q.get('due_before'))) &&
				(!q.get('due_from') || (t.due_date && t.due_date >= q.get('due_from'))) &&
				found(t)
		);
		return {
			tasks: (state === 'only'
				? newestDone(tasks)
				: (q.get('parent_id') ? inOrder : openFirst)(tasks, v.now)
			)
				.slice(0, limit(q.get('limit'), ALL_TASKS, ALL_TASKS))
				.map(row)
		};
	},
	'tasks/:id': (v, _q, [, id]) => {
		const task = v.task(id);
		return task && row(task);
	},
	'tasks/:id/comments': (v, _q, [, id]) => {
		const task = v.task(id);
		return task && { comments: task.comments ?? [], attachments: task.attachments ?? [] };
	},
	'tasks/:id/reminders': (v, _q, [, id]) => {
		const task = v.task(id);
		return task && { reminders: task.reminders ?? [] };
	},

	notes: (v, q) => {
		const words = (q.get('q') ?? '').trim();
		if (words) return { notes: searchNotes(v, words).map(brief) };
		const project = q.get('project');
		if (project) return { notes: v.notes((n) => n.project_id === project).map(brief) };
		const archived = !!q.get('archived');
		return { notes: v.notes((n) => !!n.archived_at === archived).map(brief) };
	},
	'notes/:id': (v, _q, [, id]) => {
		const note = v.copy.notes.find((n) => n.id === id);
		return note && whole(note);
	},
	'notes/linking/*': (v, _q, [, , kind, target]) => {
		const id = kind === 'project' ? target.toLowerCase() : target;
		const points = (n) => (n.links ?? []).some((l) => l.kind === kind && l.target_id === id);
		return {
			notes: v.copy.notes
				.filter(points)
				.sort((a, b) => at(b.updated_at) - at(a.updated_at))
				.map((n) => {
					const { links: _l, ...rest } = whole(n);
					return rest;
				})
		};
	},

	search: (v, q) => {
		const query = q.get('q') ?? '';
		if (!query) return { tasks: [], projects: [] };
		const found = v.found(query);
		const tasks = v.copy.notesOnly ? [] : v.copy.tasks.filter(found);
		const words = query.toLowerCase();
		return {
			tasks: inOrder(tasks, v.now)
				.slice(0, limit(q.get('limit'), 40, 100))
				.map(row),
			projects: v.projects.filter(
				(p) =>
					!p.archived &&
					(p.name.toLowerCase().includes(words) || plain(p.name).includes(plain(query)))
			)
		};
	}
};

export { FilterError };
