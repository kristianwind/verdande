/**
 * This device's own copy of what the account can see, in IndexedDB.
 *
 * It is there so the app can be read with no network. The server's word is still
 * the one that counts: api.js asks it first and comes here only when it cannot be
 * reached. See answer.js for how a question is answered, and sync.svelte.js for how
 * the copy is kept current.
 *
 * It lies here as plain text, notes included, for as long as somebody is signed in,
 * and `wipe` takes all of it. That was a decision (December 2026) and not an
 * oversight: a key kept beside what it locks protects nothing.
 *
 * Everything is best effort. A browser that will not give us a database — private
 * windows, a full disk — gives an app that works as it did before there was a copy.
 */
import { answer } from './answer.js';

const NAME = 'verdande';
const VERSION = 1;
/** How many answers `keep` holds on to. */
const KEPT = 40;

let opening;

function open() {
	opening ??= new Promise((resolve, reject) => {
		const req = indexedDB.open(NAME, VERSION);
		req.onupgradeneeded = () => {
			const db = req.result;
			for (const name of ['tasks', 'notes']) {
				db.createObjectStore(name, { keyPath: 'id' }).createIndex('round', 'round');
			}
			db.createObjectStore('about');
			db.createObjectStore('kept', { keyPath: 'path' });
		};
		req.onsuccess = () => {
			const db = req.result;
			// Another tab with a newer build wants to change the shape. Holding on
			// would leave it waiting for as long as this one is open.
			db.onversionchange = () => {
				db.close();
				opening = undefined;
			};
			db.onclose = () => (opening = undefined);
			resolve(db);
		};
		req.onerror = () => reject(req.error);
	});
	opening.catch(() => (opening = undefined));
	return opening;
}

const value = (req) =>
	new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});

/**
 * A transaction, on a new connection if the one there is has died.
 *
 * Safari drops the connection of an app that has been away for long, and does not
 * always say so: the next transaction throws, and so would every one after it.
 */
async function begin(mode, stores) {
	const db = await open();
	try {
		return db.transaction(stores, mode);
	} catch {
		opening = undefined;
		db.close();
		return (await open()).transaction(stores, mode);
	}
}

/** Runs `work` in one transaction: all of it is written, or none of it. */
async function within(mode, stores, work) {
	const tx = await begin(mode, stores);
	const finished = new Promise((resolve, reject) => {
		tx.oncomplete = resolve;
		tx.onabort = tx.onerror = () => reject(tx.error);
	});
	const result = work(Object.fromEntries(stores.map((s) => [s, tx.objectStore(s)]))).catch((e) => {
		// Otherwise what was written before it went wrong would stay.
		try {
			tx.abort();
		} catch {
			// Already over, which is why it failed.
		}
		throw e;
	});
	// Both awaited together, so a failure inside is not also an unhandled one.
	const [out] = await Promise.all([result, finished]);
	return out;
}

/**
 * Where the copy has got to.
 *
 *   owner   whose it is: the account, and in the app also which server
 *   cursor  what to ask `since`; null when starting from nothing
 *   round   goes up each time it starts over. Rows from an older round are what did
 *           not come back, and are swept when the new one is complete
 *   filling a round is under way
 *   whole   there has been a complete one, so the copy may answer
 *   at      when it was last known to be current
 */
const same = (a, b) =>
	!!a && !!b && a.owner === b.owner && a.cursor === b.cursor && a.round === b.round;

/** The last thing read out, so a page does not read ten thousand rows three times. */
let held = null;

export const copy = {
	/** Lets go of a connection that has stopped answering. The next question gets a new
	 *  one; what is there stays there. */
	reconnect() {
		opening = undefined;
	},

	async state() {
		return within('readonly', ['about'], ({ about }) => value(about.get('state')));
	},

	/** Makes sure the copy belongs to `owner`, throwing out anybody else's. */
	async start(owner) {
		const found = await copy.state();
		if (found?.owner === owner) return found;
		await copy.wipe();
		const state = {
			owner, cursor: null, round: 1, filling: true, whole: false, listsHash: '', at: 0
		};
		await within('readwrite', ['about'], ({ about }) => value(about.put(state, 'state')));
		return state;
	},

	/**
	 * Writes one part of an answer, and how far it goes, together.
	 *
	 * Only if the copy still is where it was when the question was asked. Two tabs
	 * share it, and somebody may have signed out in the meantime: an answer that
	 * comes late is dropped, and the loop asks again from wherever the copy is now.
	 */
	async apply(asked, page) {
		return within('readwrite', ['tasks', 'notes', 'about'], async ({ tasks, notes, about }) => {
			const state = await value(about.get('state'));
			if (!same(state, asked)) return false;

			for (const [store, rows, gone] of [
				[tasks, page.tasks, page.gone.tasks],
				[notes, page.notes, page.gone.notes]
			]) {
				for (const row of rows) store.put({ id: row.id, round: state.round, row });
				for (const id of gone) store.delete(id);
			}
			const next = { ...state, cursor: page.cursor };
			if (page.lists) about.put(page.lists, 'lists');
			if (page.lists_hash) next.listsHash = page.lists_hash;
			if (!page.more) {
				if (state.filling) {
					sweep(tasks, state.round);
					sweep(notes, state.round);
				}
				Object.assign(next, { filling: false, whole: true, at: Date.now() });
			}
			about.put(next, 'state');
			return true;
		});
	},

	/** Starts over, keeping what is here until the new round is complete. */
	async startOver(asked) {
		return within('readwrite', ['about'], async ({ about }) => {
			const state = await value(about.get('state'));
			if (!same(state, asked)) return false;
			about.put({ ...state, cursor: null, round: state.round + 1, filling: true }, 'state');
			return true;
		});
	},

	/** What the server would have said, or undefined when the copy cannot tell. */
	async answer(path) {
		const state = await copy.state();
		if (!state?.whole) return undefined;
		if (!held || !same(held.state, state)) {
			held = {
				state,
				...(await within('readonly', ['tasks', 'notes', 'about', 'kept'], async (s) => {
					const [tasks, notes, lists, setup] = await Promise.all([
						value(s.tasks.getAll()),
						value(s.notes.getAll()),
						value(s.about.get('lists')),
						value(s.kept.get('/auth/setup'))
					]);
					return {
						tasks: tasks.map((r) => r.row),
						notes: notes.map((r) => r.row),
						lists,
						notesOnly: setup?.body?.edition === 'notes'
					};
				}))
			};
		}
		// Copied, because what comes out of here goes into state that is changed in
		// place, and the next page must not find it changed.
		const said = answer(held, path);
		return said && structuredClone(said);
	},

	/**
	 * Holds on to the last answer to a question the copy itself cannot answer — the
	 * calendar, the bell.
	 */
	async keep(path, body) {
		await within('readwrite', ['about', 'kept'], async ({ about, kept }) => {
			// What kind of server this is belongs to nobody. The rest does, and is not
			// written once whoever it belonged to has signed out.
			if (path !== '/auth/setup' && !(await value(about.get('state')))) return;
			kept.put({ path, body, at: Date.now() });
			const all = await value(kept.getAll());
			const old = all.sort((a, b) => b.at - a.at).slice(KEPT);
			for (const { path: p } of old) if (p !== '/auth/setup') kept.delete(p);
		});
	},

	async kept(path) {
		const found = await within('readonly', ['kept'], ({ kept }) => value(kept.get(path)));
		return found?.body;
	},

	/**
	 * Everything, gone. Signing out is not finished before this is.
	 *
	 * Except what kind of server this is, which is asked before anybody has signed in
	 * and belongs to none of them.
	 */
	async wipe() {
		held = null;
		const all = ['tasks', 'notes', 'about', 'kept'];
		await within('readwrite', all, async (stores) => {
			const setup = await value(stores.kept.get('/auth/setup'));
			for (const name of all) stores[name].clear();
			if (setup) stores.kept.put(setup);
		});
		held = null;
	}
};

function sweep(store, round) {
	const req = store.index('round').openCursor(IDBKeyRange.upperBound(round, true));
	req.onsuccess = () => {
		const at = req.result;
		if (!at) return;
		at.delete();
		at.continue();
	};
}
