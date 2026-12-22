<script>
	/**
	 * Calendars somebody only has an address to: webcal and .ics, as many as they like.
	 *
	 * Its own panel and not a part of Google's. It needs no account and no registration,
	 * so it is where somebody who just wants a calendar in here should land — and it
	 * used to stand at the foot of a panel that began by asking for an OAuth client.
	 */
	import { api, humanMessage } from '$lib/api.js';
	import { app } from '$lib/stores.svelte.js';
	import { calendarFailure } from '$lib/calendars.js';
	import { plural, t, tag } from '$lib/i18n.svelte.js';

	let { subscriptions = $bindable([]) } = $props();

	let addresses = $state('');
	/** The address being read, for the button: several take a while. */
	let reading = $state('');
	/** What was refused, as { url, why }. It stays in the field to be put right. */
	let refused = $state([]);
	let fetching = $state(false);

	async function reload() {
		subscriptions = (await api.getCalendar()).subscriptions ?? [];
	}

	async function add(event) {
		event.preventDefault();
		const urls = [...new Set(addresses.split(/\s+/).filter(Boolean))];
		if (!urls.length || reading) return;
		refused = [];
		const failed = [];
		// One at a time, so they end up in the order they were written and each gets a
		// colour the others do not have.
		for (const url of urls) {
			reading = url;
			try {
				await api.subscribeCalendar(url, '');
			} catch (e) {
				failed.push({ url, why: e.fields?.url ? calendarFailure(e.fields.url) : humanMessage(e) });
			}
		}
		reading = '';
		refused = failed;
		addresses = failed.map((f) => f.url).join('\n');
		await reload().catch((e) => app.toast(humanMessage(e)));
	}

	async function change(sub, what) {
		const was = $state.snapshot(sub);
		Object.assign(sub, what);
		try {
			Object.assign(sub, await api.updateSubscription(sub.id, what));
		} catch (e) {
			Object.assign(sub, was);
			app.toast(humanMessage(e));
		}
	}

	function rename(sub, field) {
		const name = field.value.trim();
		if (!name || name === sub.name) field.value = sub.name;
		else change(sub, { name });
	}

	async function remove(sub) {
		if (!confirm(t('int.unsubscribeQuestion', { name: sub.name }))) return;
		try {
			await api.unsubscribeCalendar(sub.id);
			await reload();
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	async function fetchNow() {
		fetching = true;
		try {
			const { events } = await api.syncCalendar();
			await reload();
			app.toast(
				events
					? plural(events, 'int.calendarFetchedOne', 'int.calendarFetchedMany')
					: t('int.calendarNothingNew')
			);
		} catch (e) {
			app.toast(humanMessage(e));
		} finally {
			fetching = false;
		}
	}

	const when = (stamp) =>
		new Date(stamp).toLocaleString(tag(), { dateStyle: 'short', timeStyle: 'short' });
</script>

{#if subscriptions.length}
	<ul class="subs-list">
		{#each subscriptions as sub (sub.id)}
			<li class:off={!sub.shown}>
				<div class="line">
					<input
						type="checkbox"
						checked={sub.shown}
						aria-label={t('int.showCalendar', { name: sub.name })}
						onchange={(e) => change(sub, { shown: e.currentTarget.checked })}
					/>
					<input
						type="color"
						value={sub.colour || '#7f7f7f'}
						aria-label={t('int.calendarColour', { name: sub.name })}
						onchange={(e) => change(sub, { colour: e.currentTarget.value })}
					/>
					<input
						class="name"
						value={sub.name}
						maxlength="120"
						aria-label={t('int.calendarName')}
						onchange={(e) => rename(sub, e.currentTarget)}
						onkeydown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
					/>
					<button class="danger" onclick={() => remove(sub)}>{t('int.unsubscribe')}</button>
				</div>
				<span class="url mono">{sub.url}</span>
				{#if sub.error}
					<span class="bad">
						{calendarFailure(sub.error)}
						{sub.last_sync_at ? t('int.calendarShownFrom', { when: when(sub.last_sync_at) }) : ''}
					</span>
				{:else}
					<span class="fetched">
						{sub.last_sync_at
							? t('int.calendarLastSync', { when: when(sub.last_sync_at) })
							: t('int.calendarNeverSynced')}
					</span>
				{/if}
			</li>
		{/each}
	</ul>
{/if}

<form onsubmit={add}>
	<div class="field">
		<label for="calendar-url">{t('int.subscriptionURL')}</label>
		<textarea
			id="calendar-url"
			class="mono"
			rows="3"
			bind:value={addresses}
			placeholder="webcal://…"
			autocapitalize="off"
			autocomplete="off"
			spellcheck="false"
		></textarea>
		{#each refused as { url, why } (url)}
			<p class="error"><span class="which">{url}</span> {why}</p>
		{/each}
	</div>
	<div class="row">
		<button class="primary" type="submit" disabled={!!reading || !addresses.trim()}>
			{reading ? t('int.subscribing') : t('int.subscribe')}
		</button>
		{#if subscriptions.length}
			<button class="secondary" type="button" onclick={fetchNow} disabled={fetching}>
				{fetching ? t('int.fetching') : t('int.fetchNow')}
			</button>
		{/if}
	</div>
</form>

<style>
	form {
		display: flex;
		flex-direction: column;
		gap: var(--s4);
	}

	/* A subscription address is one word with nothing to break at, so it cannot wrap on
	   its own — and the widest element on a page sets the width of the page, not of its
	   own line. Hence `anywhere`, plus `min-width: 0` so what holds it is allowed to be
	   narrower than its content in the first place. */
	.subs-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
	}

	.subs-list li {
		display: flex;
		flex-direction: column;
		gap: var(--s1);
		min-width: 0;
		padding: var(--s3) 0;
		border-top: 1px solid var(--line);
	}

	.line {
		display: flex;
		align-items: center;
		gap: var(--s2);
		min-width: 0;
	}

	.off .name {
		color: var(--ink-muted);
	}

	/* It reads as the calendar's name and turns out to be a field when it is pointed at. */
	.name {
		flex: 1;
		min-width: 0;
		padding: var(--s1) var(--s2);
		border: 1px solid transparent;
		border-radius: var(--radius);
		background: none;
		color: var(--ink);
		font-size: var(--text-md);
		font-weight: 500;
	}

	.name:hover {
		border-color: var(--line);
	}

	.name:focus {
		border-color: var(--accent);
		background: var(--surface-sunken);
		outline: none;
	}

	input[type='color'] {
		flex: none;
		width: 22px;
		height: 22px;
		padding: 0;
		border: none;
		border-radius: var(--radius-full);
		background: none;
		cursor: pointer;
	}

	input[type='color']::-webkit-color-swatch-wrapper {
		padding: 2px;
	}

	input[type='color']::-webkit-color-swatch {
		border: none;
		border-radius: var(--radius-full);
	}

	input[type='color']:focus-visible {
		outline: 2px solid var(--accent);
	}

	.url,
	.fetched,
	.bad,
	.which {
		font-size: var(--text-xs);
		overflow-wrap: anywhere;
		max-width: 100%;
	}

	.url,
	.fetched {
		color: var(--ink-muted);
	}

	.bad {
		color: var(--danger);
	}

	.which {
		font-family: var(--font-mono);
	}

	textarea {
		resize: vertical;
		overflow-wrap: anywhere;
	}
</style>
