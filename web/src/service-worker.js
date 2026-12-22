/// <reference types="@sveltejs/kit" />
/* global self, caches, fetch, Response */

/**
 * verdande's service worker: Web Push, and the app itself kept on the device.
 *
 * It keeps the program and not the data. The shell is here so the app opens with no
 * network; what it then shows comes from the copy in IndexedDB (see lib/local), which
 * the app reads itself — the iOS app has no service worker, and it has to work there
 * too. An earlier version kept the API's answers here instead, and so could show only
 * the lists somebody had happened to open.
 *
 * The exception is files: a picture seen once is kept and shown again without a
 * network, because an <img> asks for itself and never comes past the app.
 *
 * Writes are never touched here — they go straight to the network, and api.js
 * retries them across a short drop.
 */
import { build, files, version } from '$service-worker';

// Versioned, so a deploy's worth of new hashed assets lands in a fresh cache and the
// old one is dropped on activate — the app can never be served half of two builds.
const SHELL = `verdande-shell-${version}`;
// Not versioned: the files do not belong to a build. Cleared on sign-out.
const FILES = 'verdande-files';

// The shell: every hashed build asset, the static files, and the SPA fallback so a
// navigation can be answered from the cache when the network cannot answer it.
const SHELL_ASSETS = [...build, ...files, '/'];

self.addEventListener('install', (event) => {
	event.waitUntil(
		(async () => {
			const cache = await caches.open(SHELL);
			await cache.addAll(SHELL_ASSETS);
			// Take over at the next opportunity rather than waiting for every tab to
			// close — paired with clients.claim below and the versioned cache, a deploy
			// reaches the user on their next load.
			await self.skipWaiting();
		})()
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			for (const key of await caches.keys()) {
				// Drop old shell versions, and the cache of answers there used to be.
				if (key !== SHELL && key !== FILES) await caches.delete(key);
			}
			await self.clients.claim();
		})()
	);
});

const isAsset = (pathname) => build.includes(pathname) || files.includes(pathname);

self.addEventListener('fetch', (event) => {
	const { request } = event;

	// Writes go to the network, full stop — the app retries them itself, and a cached
	// write is a promise this cannot keep. Cross-origin is none of our business.
	if (request.method !== 'GET') return;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin) return;

	// Hashed build assets and static files never change for a given URL: cache-first,
	// so a repeat load and an offline load are both instant.
	if (isAsset(url.pathname)) {
		event.respondWith(cacheFirst(request, SHELL));
		return;
	}

	if (url.pathname.startsWith('/api/v1/attachments/')) {
		event.respondWith(networkFirst(request, FILES));
		return;
	}

	// A navigation (reload, or opening the app): the live page when there is one, the
	// cached shell when there is not — so the app opens through a drop instead of
	// showing the browser's dinosaur.
	if (request.mode === 'navigate') {
		event.respondWith(navigate(request));
		return;
	}
});

async function cacheFirst(request, cacheName) {
	const cache = await caches.open(cacheName);
	const hit = await cache.match(request);
	if (hit) return hit;
	const res = await fetch(request);
	if (res.ok) cache.put(request, res.clone());
	return res;
}

async function networkFirst(request, cacheName) {
	const cache = await caches.open(cacheName);
	try {
		const res = await fetch(request);
		// Only a real answer is worth keeping — a 401 or a 500 must not overwrite the
		// last good copy, or an expired session would be served back offline as fact.
		if (res.ok) cache.put(request, res.clone());
		return res;
	} catch (err) {
		const hit = await cache.match(request);
		if (hit) return hit;
		throw err;
	}
}

async function navigate(request) {
	try {
		return await fetch(request);
	} catch {
		const cache = await caches.open(SHELL);
		const shell = await cache.match('/');
		return shell ?? Response.error();
	}
}

// Sign-out asks for the files to be let go: the next person on this browser must not
// find the last one's pictures sitting in it.
self.addEventListener('message', (event) => {
	if (event.data?.type === 'clear-files') {
		event.waitUntil(caches.delete(FILES));
	}
});

// --- Web Push (unchanged in behaviour, moved here from the old static/sw.js) --------

self.addEventListener('push', (event) => {
	let payload = {};
	try {
		payload = event.data ? event.data.json() : {};
	} catch {
		// A push whose body is not our JSON still deserves to be shown: browsers show
		// their own "site updated in the background" notice otherwise, which looks like
		// a bug in the app.
		payload = { title: 'verdande', body: event.data ? event.data.text() : '' };
	}

	const title = payload.title || 'verdande';
	// Mærket på appens ikon — i Dock'en på en Mac, på proceslinjen på en pc.
	//
	// Sat her, fordi det her er det eneste, der kører, når appen ikke er åben: det
	// er netop dér, et tal på ikonet er det, der siger, at der er noget nyt. Tallet
	// kommer med beskeden frem for at blive talt op her; en service-worker husker
	// ingenting mellem to opvågninger, så et mærke, den selv talte, ville kun kunne
	// gå opad.
	//
	// Kan browseren ikke sætte mærker, sker der ingenting. Det er ikke en fejl at
	// melde om: beskeden selv kom frem, og den er hovedsagen.
	if (typeof payload.unread === 'number' && 'setAppBadge' in self.navigator) {
		self.navigator.setAppBadge(payload.unread).catch(() => {});
	}
	event.waitUntil(
		self.registration.showNotification(title, {
			body: payload.body || '',
			icon: '/icon.svg',
			badge: '/icon.svg',
			// The tag collapses repeats: five comments on one task should replace each
			// other rather than stack into five separate notifications.
			tag: payload.tag || payload.url || 'verdande',
			data: { url: payload.url || '/' }
		})
	);
});

self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const target = event.notification.data?.url || '/';

	event.waitUntil(
		(async () => {
			const clientList = await self.clients.matchAll({
				type: 'window',
				includeUncontrolled: true
			});

			// Focus a tab that already has the app open rather than opening a second one.
			// Somebody with the app pinned does not want a new tab per reminder.
			for (const client of clientList) {
				if (new URL(client.url).origin === self.location.origin) {
					await client.focus();
					if ('navigate' in client) await client.navigate(target);
					return;
				}
			}
			await self.clients.openWindow(target);
		})()
	);
});
