/**
 * Keeps this device's copy current.
 *
 * Whether the server can be reached is not decided here. It was, and then a copy that
 * had got stuck kept the whole app from finding out that the network was back; see
 * connectivity.svelte.js.
 */
import { browser } from '$app/environment';
import { api } from '../api.js';
import { connectivity, inTime } from '../connectivity.svelte.js';
import { appSession, isNativeApp } from '../platform.js';
import { copy } from './copy.js';

/** After a change, so an evening's typing is not a request per word. */
const SOON_MS = 1500;
/** With nothing heard. The socket says most things sooner. */
const QUIET_MS = 5 * 60_000;
/** After an attempt that failed though the server is there. Doubled each time. */
const RETRY_MS = 10_000;
/** For writing down one part of an answer. */
const WRITE_MS = 30_000;

class Sync {
	/** When the copy was last known to be current, in ms. 0 when there is none. */
	at = $state(0);

	#on = false;
	#running = false;
	#again = false;
	#failed = 0;
	#timer;

	/** Called when it is known who is signed in. */
	async start(user) {
		const server = isNativeApp() ? appSession.server() : '';
		try {
			const state = await inTime(copy.start(`${user.id}@${server}`), WRITE_MS);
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
		// Run again when the server is back; see the foot of this file.
		if (!this.#on || connectivity.isLost) return;
		if (this.#running) {
			this.#again = true;
			return;
		}
		this.#running = true;
		clearTimeout(this.#timer);
		let wait = QUIET_MS;
		try {
			await this.#catchUp();
			this.#failed = 0;
		} catch (e) {
			if (e?.status === 401) {
				await this.stop();
			} else if (e?.code === 'offline') {
				// Only a doubt. It is settled by asking the server something small.
				connectivity.retrying();
			} else if (!e?.status) {
				// Not the server: the disk is full, or the database has gone away.
				copy.reconnect();
			}
			// The copy is as good as it was, and is tried again.
			wait = Math.min(RETRY_MS * 2 ** this.#failed++, QUIET_MS);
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
			const state = await inTime(copy.state(), WRITE_MS);
			// Signed out in another tab.
			if (!state) return;
			const page = await api.sync(state.cursor, state.listsHash);
			if (page.reset) {
				// Without a cursor there is nothing to start over from.
				if (!state.cursor) return;
				await inTime(copy.startOver(state), WRITE_MS);
				continue;
			}
			if ((await inTime(copy.apply(state, page), WRITE_MS)) && !page.more) {
				this.at = Date.now();
				return;
			}
		}
	}
}

export const sync = new Sync();

connectivity.onback = () => sync.run();

if (browser) {
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') sync.run();
	});
}
