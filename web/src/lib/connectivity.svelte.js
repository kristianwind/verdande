/**
 * Connectivity, as the app experiences it — not as the browser reports it.
 *
 * Two lengths of trouble, and they are handled differently. A short drop — a few
 * seconds of lost Wi-Fi, a tunnel, a base station handing over — is ridden out: a
 * save is tried again until it goes through, and the interface says "reconnecting"
 * rather than reverting the change under the user's hands (see api.js). A real
 * outage is read through: lists and notes come from this device's own copy (see
 * local/), and nothing can be changed until the server is back.
 *
 * `navigator.onLine` is only a hint — it goes false when the machine has no route,
 * but it stays true for a dead gateway or a server that is down, so it cannot be
 * the source of truth. It is used to stop waiting, never to decide that all is well.
 */
import { untrack } from 'svelte';
import { browser } from '$app/environment';

/**
 * How long a save goes on trying before the drop counts as an outage.
 *
 * Fifteen seconds is long enough for a handover or a tunnel and short enough that a
 * real outage fails while the user is still looking at what they did.
 */
export const RIDE_OUT_MS = 15_000;

class Connectivity {
	/** 'online' — every recent request reached the server.
	 *  'retrying' — a request failed on the network and is being retried.
	 *  'lost' — the server cannot be reached; what is shown is this device's copy. */
	status = $state('online');

	/** Lost for longer than a drop lasts, so there is no use starting on a change.
	 *  Later than 'lost' on purpose: a field that locks itself in the middle of a
	 *  sentence for a two-second handover is worse than the handover. */
	out = $state(false);

	/** Goes up each time the server is back after having been lost. Read by whatever
	 *  shows something that may have been fetched from the copy. */
	restored = $state(0);

	/** When the trouble began, in ms; 0 while there is none. */
	since = 0;
	/** Told when trouble begins. Somebody has to keep asking whether it is over, and
	 *  the pages only ask when they are clicked. */
	ontrouble = () => {};
	#seen = false;
	#timer;

	/** The status, asked without being told when it changes. For the request layer:
	 *  pages call that from effects, and a page that came to depend on the status
	 *  through it would load again each time it moved. */
	get isLost() {
		return untrack(() => this.status === 'lost');
	}

	/** A request reached the server. The network is up, whatever it was doing. */
	reachable() {
		const was = this.status;
		this.#seen = true;
		this.since = 0;
		clearTimeout(this.#timer);
		this.status = 'online';
		this.out = false;
		if (was === 'lost') this.restored++;
	}

	/** A request failed on the network and is about to be tried again. */
	retrying() {
		this.#trouble();
		if (this.status !== 'lost') this.status = 'retrying';
	}

	/** The server cannot be reached. */
	lost() {
		this.#trouble();
		this.status = 'lost';
		// Opened with no network: nothing is under way that could be ridden out.
		if (!this.#seen) this.out = true;
	}

	#trouble() {
		if (this.since) return;
		this.since = Date.now();
		this.ontrouble();
		this.#timer = setTimeout(() => (this.out = this.status !== 'online'), RIDE_OUT_MS);
	}
}

export const connectivity = new Connectivity();

if (browser) {
	// The OS lost its link: say so at once rather than waiting for the next request
	// to fail. It does not, on its own, mean the server is unreachable — but with no
	// route there is nothing a save can do but wait, and the honest thing is to show
	// it waiting.
	window.addEventListener('offline', () => connectivity.retrying());
}

/**
 * Sleeps for `ms`, but wakes early the moment the OS reports a link again — so a
 * retry that is biding its time does not sit out the last two seconds of a blip
 * that has already ended.
 */
export function sleepOrOnline(ms) {
	return new Promise((resolve) => {
		let timer;
		const done = () => {
			clearTimeout(timer);
			if (browser) window.removeEventListener('online', done);
			resolve();
		};
		timer = setTimeout(done, ms);
		if (browser) window.addEventListener('online', done, { once: true });
	});
}
