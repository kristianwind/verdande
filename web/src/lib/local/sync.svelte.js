/**
 * Keeps this device's copy current, and finds out when the network is back.
 *
 * Both are the same question. Asking what has changed is the cheapest thing there
 * is to ask, and an answer to it says the server can be reached — so while it
 * cannot, this goes on asking.
 */
import { browser } from '$app/environment';
import { api } from '../api.js';
import { connectivity } from '../connectivity.svelte.js';
import { appSession, isNativeApp } from '../platform.js';
import { copy } from './copy.js';

/** After a change, so an evening's typing is not a request per word. */
const SOON_MS = 1500;
/** With nothing heard. The socket says most things sooner. */
const QUIET_MS = 5 * 60_000;
/** Between attempts while the server cannot be reached: the first, and the rest. */
const RETRY_FIRST_MS = 2000;
const RETRY_MS = 10_000;

class Sync {
	/** When the copy was last known to be current, in ms. 0 when there is none. */
	at = $state(0);

	#on = false;
	#running = false;
	#again = false;
	#timer;

	/** Called when it is known who is signed in. */
	async start(user) {
		const server = isNativeApp() ? appSession.server() : '';
		try {
			const state = await copy.start(`${user.id}@${server}`);
			this.at = state.at;
		} catch {
			return; // No database to be had. The app works as it did without one.
		}
		this.#on = true;
		this.run();
	}

	/** Something changed. */
	soon() {
		if (this.#on) this.#in(SOON_MS);
	}

	/** The server did not answer somebody else. */
	probe() {
		if (this.#on) this.#in(RETRY_FIRST_MS);
	}

	/** Signed out: nothing is left, and nothing more is fetched. */
	async stop() {
		this.#on = false;
		clearTimeout(this.#timer);
		this.at = 0;
		await copy.wipe().catch(() => {});
	}

	#in(ms) {
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => this.run(), ms);
	}

	async run() {
		if (!this.#on) return;
		if (this.#running) {
			this.#again = true;
			return;
		}
		this.#running = true;
		clearTimeout(this.#timer);
		let wait = QUIET_MS;
		try {
			await this.#catchUp();
		} catch (e) {
			if (e?.status === 401) {
				await this.stop();
			} else if (e?.code === 'offline') {
				// Once can be a blip. Twice is no connection.
				if (connectivity.status === 'online') {
					connectivity.retrying();
					wait = RETRY_FIRST_MS;
				} else {
					connectivity.lost();
					wait = RETRY_MS;
				}
			}
			// Anything else is the server having trouble, or the disk being full. The
			// copy is as good as it was, and is tried again in its own time.
		} finally {
			this.#running = false;
		}
		if (!this.#on) return;
		if (this.#again && connectivity.status === 'online') wait = SOON_MS;
		this.#again = false;
		this.#in(wait);
	}

	async #catchUp() {
		for (;;) {
			const state = await copy.state();
			// Signed out in another tab.
			if (!state) return;
			const page = await api.sync(state.cursor, state.listsHash);
			if (page.reset) {
				// Without a cursor there is nothing to start over from.
				if (!state.cursor) return;
				await copy.startOver(state);
				continue;
			}
			if ((await copy.apply(state, page)) && !page.more) {
				this.at = Date.now();
				return;
			}
		}
	}
}

export const sync = new Sync();

connectivity.ontrouble = () => sync.probe();

if (browser) {
	window.addEventListener('online', () => sync.run());
	// Asked at once, so the app turns to the copy now and not at the next click.
	window.addEventListener('offline', () => sync.run());
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') sync.run();
	});
}
