<script>
	/** I dag: what is overdue, and what is due today. */
	import { api } from '$lib/api.js';
	import { connectivity } from '$lib/connectivity.svelte.js';
	import { app, clockOf } from '$lib/stores.svelte.js';
	import TaskRow from '$lib/components/TaskRow.svelte';
	import QuickAdd from '$lib/components/QuickAdd.svelte';
	import { t, tag } from '$lib/i18n.svelte.js';
	import { humanMessage } from '$lib/api.js';

	let loaded = $state(false);

	// The local date, not the server's: "today" is a question about where the
	// person is standing.
	const isoToday = (() => {
		const now = new Date();
		return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
			now.getDate()
		).padStart(2, '0')}`;
	})();


	/**
	 * Dagens plan, dér hvor man kigger, når man starter dagen.
	 *
	 * Hentet og ikke regnet forfra: det er den samme tekst, beskeden i morges bar.
	 * En plan, der siger noget andet, når man kigger på den, end den sagde, da den
	 * kom, er værre end begge dele hver for sig — og en model pr. sidevisning er
	 * dyr for noget, der ikke har ændret sig.
	 *
	 * Lukket for i dag frem for slettet. Kortet er en påmindelse, ikke en opgave,
	 * og den, der har læst den, skal kunne få den af vejen uden at miste den —
	 * derfor står lukningen i localStorage med dagens dato og ikke på kontoen.
	 */
	let plan = $state(null);
	let planBusy = $state(false);
	let planError = $state('');
	const DISMISS_KEY = 'verdande:plan-dismissed';

	let dismissed = $state(
		typeof localStorage !== 'undefined' && localStorage.getItem(DISMISS_KEY) === isoToday
	);

	function dismissPlan() {
		dismissed = true;
		try {
			localStorage.setItem(DISMISS_KEY, isoToday);
		} catch {
			// Privat vindue; kortet er væk til næste indlæsning.
		}
	}

	async function makePlan() {
		if (planBusy) return;
		planBusy = true;
		planError = '';
		try {
			// Stille: man står og kigger på den. En besked om noget, man har foran
			// sig, er den slags, der lærer folk at ignorere klokken.
			const made = await api.planNow({ silent: true });
			plan = { ...plan, plan: made.plan, plan_at: made.plan_at };
			dismissed = false;
		} catch (e) {
			planError = humanMessage(e);
		} finally {
			planBusy = false;
		}
	}

	$effect(() => {
		api
			.planSettings()
			.then((p) => (plan = p))
			.catch(() => {
				// Et kort, der ikke kunne hentes, må ikke stå i vejen for listen.
			});
	});

	const planMade = $derived(
		plan?.plan_at
			? new Date(plan.plan_at * 1000).toLocaleTimeString(tag(), {
					hour: '2-digit',
					minute: '2-digit'
				})
			: ''
	);

	async function load() {
		await app.showTasks(
			() => api.today(),
			(data) => [...data.overdue, ...data.today]
		);
		loaded = true;
	}

	$effect(() => {
		connectivity.restored; // Loaded again when the server is back.
		load();
	});

	// Derived from the store by *date*, not from the ids that came back with the
	// first request. Filtering against a captured list would mean a task added
	// through quick add — which is pushed into the store, not into that list —
	// never appeared until a reload, which is exactly the moment the interface has
	// to feel immediate.
	//
	// `placed`: a task that is open is filed where it was when it was opened. See
	// the store.
	let liveOverdue = $derived(
		app.tasks.filter((task) => {
			const at = app.placed(task);
			return !at.completed && at.due_date && at.due_date < isoToday;
		})
	);
	let liveToday = $derived(
		app.tasks.filter((task) => {
			const at = app.placed(task);
			return !at.completed && at.due_date === isoToday;
		})
	);

	/**
	 * What has an hour, in the order of the hours; and what only has the day.
	 *
	 * Two different kinds of thing in one list: the first happens whether or not you
	 * get to it, the second is done when there is room. Mixed, the ten o'clock call
	 * was the fourth line down, under three errands.
	 */
	let timed = $derived(
		liveToday
			.filter((task) => app.placed(task).due_datetime)
			.sort((a, b) =>
				clockOf(app.placed(a).due_datetime).localeCompare(clockOf(app.placed(b).due_datetime))
			)
	);
	let untimed = $derived(liveToday.filter((task) => !app.placed(task).due_datetime));
	let count = $derived(liveOverdue.length + liveToday.length);

	/**
	 * Everything overdue, given today's date. The hour is kept: "ring kl. 10" is
	 * still a ten o'clock call.
	 *
	 * With a way back, because it touches a whole list in one press and the dates it
	 * replaces are written nowhere else.
	 */
	async function moveToToday() {
		const before = liveOverdue.map((task) => ({
			id: task.id,
			date: task.due_date,
			time: task.due_datetime ? clockOf(task.due_datetime) : ''
		}));
		await Promise.all(before.map((was) => app.reschedule(was.id, isoToday)));

		// Only the ones that went. A task in a project you may only read is refused,
		// and that has already been said by the time this is.
		const moved = before.filter((was) => app.get(was.id)?.due_date === isoToday);
		if (!moved.length) return;
		app.toast(t('view.movedToToday', { n: moved.length }), {
			action: t('task.undo'),
			onaction: () => moved.forEach((was) => app.reschedule(was.id, was.date, was.time))
		});
	}

	let date = $derived(
		new Date().toLocaleDateString(tag(), {
			weekday: 'long',
			day: 'numeric',
			month: 'long'
		})
	);
</script>

<div class="view">
	<header class="top">
		<h1><span class="tile" aria-hidden="true">{new Date().getDate()}</span>{t('nav.today')}</h1>
		<p>
			{date}{#if loaded && count}{' · '}{count === 1
					? t('view.taskCountOne')
					: t('view.taskCount', { n: count })}{/if}
		</p>
	</header>

	<QuickAdd />

	{#if plan?.plan && !dismissed}
		<!-- Teksten som den blev sendt, og klokkeslættet den blev lavet: en plan fra
		     klokken syv er en anden slags oplysning klokken fire end klokken otte. -->
		<section class="plan">
			<header>
				<h2>{t('ai.plan')}</h2>
				{#if planMade}<span class="made">{t('ai.planMade', { time: planMade })}</span>{/if}
				<button class="close" onclick={dismissPlan} aria-label={t('ai.planDismiss')}>×</button>
			</header>
			<p>{plan.plan}</p>
			<button class="again" onclick={makePlan} disabled={planBusy}>
				{planBusy ? t('ai.thinking') : t('ai.planAgain')}
			</button>
		</section>
	{:else if plan && !plan.plan && (liveToday.length || liveOverdue.length)}
		<!-- Ingen plan i dag: enten er beskeden slået fra, eller også er timen ikke
		     kommet endnu. Knappen frem for ingenting, så den, der har slået
		     morgenbeskeden fra, stadig kan bede om planen. Kun når der er noget at
		     lægge en plan om — en tom dag har ikke brug for en knap. -->
		<p class="planask">
			<button class="again" onclick={makePlan} disabled={planBusy}>
				{planBusy ? t('ai.thinking') : t('ai.planMake')}
			</button>
			{#if planError}<span class="planerror">{planError}</span>{/if}
		</p>
	{/if}

	{#if liveOverdue.length}
		<section>
			<div class="list-head">
				<h2 class="overdue">{t('view.overdue')}</h2>
				<button class="move" onclick={moveToToday}>{t('view.moveToToday')}</button>
			</div>
			{#each liveOverdue as task (task.id)}
				<TaskRow {task} place />
			{/each}
		</section>
	{/if}

	{#if timed.length}
		<section>
			<h2 class="list-head">{t('view.schedule')}</h2>
			{#each timed as task (task.id)}
				<div class="timed">
					<time datetime={clockOf(app.placed(task).due_datetime)}
						>{new Date(app.placed(task).due_datetime).toLocaleTimeString(tag(), {
							hour: '2-digit',
							minute: '2-digit'
						})}</time
					>
					<div class="what"><TaskRow {task} place day={isoToday} clock={false} /></div>
				</div>
			{/each}
		</section>
	{/if}

	<section>
		{#if untimed.length && (timed.length || liveOverdue.length)}
			<h2 class="list-head">{timed.length ? t('view.restOfDay') : t('nav.today')}</h2>
		{/if}
		{#each untimed as task (task.id)}
			<TaskRow {task} place day={isoToday} />
		{/each}

		{#if loaded && !liveToday.length && !liveOverdue.length}
			<!-- An empty Today is the goal, not a failure state. It should feel
			     like finishing, not like something is missing. -->
			<p class="clear">
				<span class="rune" aria-hidden="true">ᚹ</span>
				{t('view.nothingMoreToday')}
			</p>
		{/if}
	</section>
</div>

<style>
	.view {
		max-width: var(--content-max);
		margin: 0 auto;
		padding: var(--s6) var(--s4) var(--s8);
	}

	header {
		margin-bottom: var(--s5);
	}

	/* Kortet ligger mellem feltet og listen: under det, man skriver i, og over det,
	   man skal se på. Dæmpet frem for fremhævet — det er en påmindelse om, hvad
	   dagen indeholder, ikke en opgave, der skal laves. */
	.plan {
		margin: 0 0 var(--s5);
		padding: var(--s3);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		background: var(--surface-raised, var(--surface));
	}

	.plan header {
		display: flex;
		align-items: baseline;
		gap: var(--s2);
		margin: 0 0 var(--s2);
	}

	.plan h2 {
		font-size: var(--text-sm);
		margin: 0;
	}

	.plan .made {
		color: var(--ink-faint);
		font-size: var(--text-xs);
	}

	.plan .close {
		margin-left: auto;
		border: none;
		background: none;
		color: var(--ink-faint);
		cursor: pointer;
		line-height: 1;
		font-size: var(--text-md);
	}

	/* Linjeskift bevaret: planen er to-tre linjer, og de er skrevet som linjer. */
	.plan p {
		margin: 0 0 var(--s2);
		font-size: var(--text-sm);
		line-height: 1.6;
		white-space: pre-line;
	}

	.again {
		border: none;
		background: none;
		padding: 0;
		font: inherit;
		font-size: var(--text-xs);
		color: var(--accent);
		cursor: pointer;
	}

	.again:disabled {
		color: var(--ink-faint);
		cursor: default;
	}

	.planask {
		margin: 0 0 var(--s5);
	}

	.planerror {
		margin-left: var(--s2);
		font-size: var(--text-xs);
		color: var(--ink-muted);
	}

	h1 {
		display: flex;
		align-items: center;
		gap: var(--s3);
		font-size: var(--text-2xl);
		letter-spacing: -0.02em;
	}

	.tile {
		width: 30px;
		height: 30px;
		flex: none;
		display: grid;
		place-items: center;
		border-radius: 8px;
		background: var(--accent);
		color: var(--accent-ink);
		font-size: 14px;
		font-weight: 700;
		letter-spacing: 0;
	}

	.top p {
		margin: var(--s1) 0 0 calc(30px + var(--s3));
		color: var(--ink-faint);
		font-size: var(--text-base);
	}

	/* The first letter only: `capitalize` would also have a go at "December". */
	.top p::first-letter {
		text-transform: uppercase;
	}

	section {
		margin-top: var(--s5);
	}

	div.list-head {
		justify-content: space-between;
	}

	.list-head h2 {
		font: inherit;
		letter-spacing: inherit;
	}

	h2.overdue {
		color: var(--p1);
	}

	.move {
		color: var(--accent);
		font-size: var(--text-xs);
	}

	.move:hover {
		text-decoration: underline;
	}

	/* The hour in a column of its own, where the eye can run down it. */
	.timed {
		display: flex;
		align-items: flex-start;
	}

	.timed time {
		flex: none;
		width: 3.25rem;
		padding: var(--s2) 0 0 var(--s2);
		font-size: var(--text-sm);
		line-height: calc(var(--text-base) * 1.45);
		color: var(--ink-faint);
		font-variant-numeric: tabular-nums;
	}

	.what {
		flex: 1;
		min-width: 0;
	}

	/* The date sits under the title on a phone, where the tile is not drawn: the
	   title is the large one the system's own apps open with. */
	@media (max-width: 820px) {
		.tile {
			display: none;
		}

		.top p {
			margin-left: 0;
		}
	}

	.clear {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: var(--s3);
		padding: var(--s8) var(--s4);
		color: var(--ink-faint);
		font-size: var(--text-sm);
	}

	.rune {
		font-size: var(--text-2xl);
		color: var(--accent);
		opacity: 0.5;
	}
</style>
