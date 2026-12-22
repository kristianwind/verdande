<script>
	/**
	 * One task.
	 *
	 * The checkbox is the component's whole reason for existing, so it gets the
	 * care: a square that fills, a checkmark that draws itself, and then the row
	 * fading out. The animation runs to completion locally *before* the row is
	 * removed from the list, because a row that vanishes the instant it is clicked
	 * feels like a mis-click rather than an accomplishment.
	 *
	 * The title leads and everything else stands back: which project it is in goes
	 * under it, and what it is tagged with and when it is due go to the far side,
	 * in the quiet ink. Opened, the row *becomes* the task — see TaskDetail.
	 */
	import { app, projectName } from '$lib/stores.svelte.js';
	import { colorVar } from '$lib/colors.js';
	import TaskDetail from './TaskDetail.svelte';
	import { t, tag } from '$lib/i18n.svelte.js';
	import { repeatLabel } from '$lib/when.js';
	import { linkify } from '$lib/linkify.js';

	let {
		task,
		onedit,
		/**
		 * Whether to say which project it is in, for a list whose rows come from
		 * everywhere. Inside a project it is left out, where it would be the heading
		 * repeated on every row — and the Inbox is never named, because "not filed
		 * anywhere yet" is what a row with no project already says.
		 */
		place = false,
		/** The date the heading above already gives, so the row need not repeat it. */
		day = '',
		/** Off where the list has a column for the time itself: see Tidsplan. */
		clock = true,
		/** Off where there is no room to: a card on a board opens at the side. */
		unfolds = true
	} = $props();

	let project = $derived.by(() => {
		if (!place) return null;
		const found = app.projectById(task.project_id);
		return found && !found.is_inbox ? found : null;
	});

	$effect(() => {
		if (unfolds) return app.rowMounted(task.id);
	});

	let opened = $derived(unfolds && app.detailInline && app.detailId === task.id);

	let repeats = $derived(repeatLabel(task.recurrence_rule, task.recurrence_text));

	let leaving = $state(false);

	const priorityLabel = (p) => (p === 4 ? t('task.noPriority') : t('task.priority', { n: p }));

	async function toggle() {
		if (task.completed) {
			app.reopen(task.id);
			return;
		}
		leaving = true;
		// Matches the fade below. The store's own update is optimistic, so the
		// only thing being waited on here is the animation.
		setTimeout(() => app.complete(task.id), 320);
	}

	function dueLabel(date) {
		if (!date) return null;
		const today = new Date();
		const due = new Date(date + 'T00:00:00');
		const days = Math.round((due - new Date(today.toDateString())) / 86400000);

		if (days === 0) return { text: t('task.today'), tone: 'today' };
		if (days === 1) return { text: t('task.tomorrow'), tone: 'soon' };
		if (days === -1) return { text: t('task.yesterday'), tone: 'overdue' };
		if (days < 0) return { text: t('task.overdue', { n: Math.abs(days) }), tone: 'overdue' };
		if (days < 7)
			return {
				text: due.toLocaleDateString(tag(), { weekday: 'long' }),
				tone: 'soon'
			};
		return {
			text: due.toLocaleDateString(tag(), { day: 'numeric', month: 'short' }),
			tone: 'later'
		};
	}

	// Only when it is somebody else's: see app.assigneeOf.
	let assignee = $derived(app.assigneeOf(task));
	let due = $derived(task.due_date === day && day ? null : dueLabel(task.due_date));
	let time = $derived(
		clock && task.due_datetime
			? new Date(task.due_datetime).toLocaleTimeString(tag(), {
					hour: '2-digit',
					minute: '2-digit'
				})
			: null
	);

	// Snoozed while its time is still ahead. Greys the row and adds a "slumret til"
	// mark, so a parked task reads as set-aside rather than forgotten.
	let snoozed = $derived(task.snoozed_until && new Date(task.snoozed_until) > new Date());
	let snoozedLabel = $derived.by(() => {
		if (!snoozed) return null;
		const at = new Date(task.snoozed_until);
		const midnight = new Date();
		midnight.setHours(0, 0, 0, 0);
		const days = Math.round((new Date(at.toDateString()) - midnight) / 86400000);
		const clock = at.toLocaleTimeString(tag(), { hour: '2-digit', minute: '2-digit' });
		if (days <= 0) return clock;
		if (days === 1) return t('task.tomorrow') + ' ' + clock;
		return at.toLocaleDateString(tag(), { day: 'numeric', month: 'short' }) + ' ' + clock;
	});
</script>

<div
	class="row"
	class:leaving
	class:completed={task.completed}
	class:snoozed
	class:opened
	data-priority={task.priority}
>
	{#if opened}
		<TaskDetail
			{task}
			inline
			onclose={() => app.closeDetail()}
			oncomplete={() => {
				app.closeDetail();
				toggle();
			}}
		/>
	{:else}
		<button
			class="check"
			class:checked={task.completed || leaving}
			onclick={toggle}
			aria-label={task.completed ? t('task.reopen') : t('task.complete')}
			title={priorityLabel(task.priority)}
		>
			<svg viewBox="0 0 24 24" aria-hidden="true">
				<path class="tick" d="M6 12.5l4 4 8-8.5" />
			</svg>
		</button>

		<!-- A URL pasted into the title or the description is clickable, without the
		     text ever having been anything but plain text. The link is a real <a>, which
		     an <a> in a <button> may not be — so the body is a role=button rather than a
		     button, and each link stops its click from also opening the task. Clicking
		     any plain text still opens it. -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="body"
			role="button"
			tabindex="0"
			onclick={() => (onedit ? onedit(task) : app.openDetail(task.id))}
			onkeydown={(e) => {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					onedit ? onedit(task) : app.openDetail(task.id);
				}
			}}
		>
			<span class="text">
				<span class="content"
					>{#each linkify(task.content) as run}{#if run.href}<a
								class="tlink"
								href={run.href}
								target="_blank"
								rel="noopener noreferrer"
								onclick={(e) => e.stopPropagation()}>{run.text}</a
							>{:else}{run.text}{/if}{/each}</span
				>
				{#if task.description}
					<span class="description"
						>{#each linkify(task.description) as run}{#if run.href}<a
									class="tlink"
									href={run.href}
									target="_blank"
									rel="noopener noreferrer"
									onclick={(e) => e.stopPropagation()}>{run.text}</a
								>{:else}{run.text}{/if}{/each}</span
					>
				{/if}

				{#if project || assignee || snoozed || repeats || task.subtask_count || task.attachment_count}
					<span class="meta">
						{#if project}
							<span class="place">
								<span class="dot" style="background: {colorVar(project.color)}" aria-hidden="true"
								></span>
								{projectName(project)}
							</span>
						{/if}
						{#if assignee}
							<!-- First in the row, because "who" changes what the rest of the line
							     means: a date on somebody else's task is their deadline, not
							     yours. The hand-off arrow marks it as delegated — out of your
							     hands and into theirs — so a list reads at a glance as which are
							     yours to do and which you are waiting on. -->
							<span class="assignee" title={t('task.delegatedTo', { name: assignee.name })}>
								<svg class="handoff" viewBox="0 0 24 24" aria-hidden="true">
									<path d="M13 5l7 7-7 7" />
									<path d="M20 12H4" />
								</svg>
								<span class="face" style="background: {assignee.avatar_color}">
									{assignee.name[0]?.toUpperCase() ?? '?'}
								</span>
								{assignee.name}
							</span>
						{/if}
						{#if snoozed}
							<span class="snooze-mark" title={t('task.snoozedUntil', { when: snoozedLabel })}>
								<svg viewBox="0 0 24 24" aria-hidden="true">
									<path d="M4 6h8l-8 8h8" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
								</svg>
								{snoozedLabel}
							</span>
						{/if}
						{#if repeats}
							<span class="repeat" title={t('task.repeats', { rule: repeats })}>
								<svg viewBox="0 0 24 24" aria-hidden="true">
									<path d="M17 2l4 4-4 4" />
									<path d="M3 11V9a4 4 0 014-4h14" />
									<path d="M7 22l-4-4 4-4" />
									<path d="M21 13v2a4 4 0 01-4 4H3" />
								</svg>
								{repeats}
							</span>
						{/if}
						<!-- What is underneath, said as a fraction rather than a total: "3" tells
						     you there is something there, "1/3" tells you whether there is
						     anything left to do, which is the question the list is for. -->
						{#if task.subtask_count}
							<span
								class="badge"
								class:all-done={task.subtask_done === task.subtask_count}
								title={t('task.subtasks', { done: task.subtask_done ?? 0, total: task.subtask_count })}
							>
								<svg viewBox="0 0 24 24" aria-hidden="true">
									<path d="M9 6h11" />
									<path d="M9 12h11" />
									<path d="M9 18h11" />
									<path d="M4 6l1 1 2-2" />
									<path d="M4 12l1 1 2-2" />
									<path d="M4 18l1 1 2-2" />
								</svg>
								{task.subtask_done ?? 0}/{task.subtask_count}
							</span>
						{/if}
						{#if task.attachment_count}
							<span class="badge" title={t('task.attachments', { n: task.attachment_count })}>
								<svg viewBox="0 0 24 24" aria-hidden="true">
									<path
										d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"
									/>
								</svg>
								{task.attachment_count}
							</span>
						{/if}
					</span>
				{/if}
			</span>

			{#if due || time || task.labels?.length || (task.priority > 1 && task.priority < 4)}
				<span class="side">
					{#each task.labels ?? [] as label}
						<span class="label">{label}</span>
					{/each}
					<!-- Priority 1 is the red edge on the box. The two below it are said in
					     two quiet characters: they were a colour of ring each, and a list of
					     orange and blue rings shouted louder than anything written in it. -->
					{#if task.priority > 1 && task.priority < 4}
						<span class="prio" title={priorityLabel(task.priority)}>P{task.priority}</span>
					{/if}
					{#if due || time}
						<span class="due" data-tone={due?.tone ?? 'today'}>
							{#if due}{due.text}{/if}{#if due && time}&nbsp;{/if}{#if time}{time}{/if}
						</span>
					{/if}
				</span>
			{/if}
		</div>
	{/if}
</div>

<style>
	.row {
		display: flex;
		gap: var(--s3);
		align-items: flex-start;
		padding: var(--s2);
		border-radius: var(--radius);
		container-type: inline-size;
		transition:
			opacity var(--medium) var(--ease),
			transform var(--medium) var(--ease);
	}

	/* Hover only where there is a real pointer. On a touch screen a :hover on the tap
	   target makes iOS spend the first tap applying the hover and only open on the
	   second — the "double-tap" on iPhone. With no hover to apply, the first tap opens
	   the task. The rounded corners are on the row itself, so the highlight is a
	   rounded box like a note in the list. */
	@media (hover: hover) {
		.row:hover {
			background: var(--surface);
		}
	}

	/* Opened, the row is the card: it brings its own padding and its own ground, and
	   stands a little proud of the list it is still part of. */
	.row.opened {
		display: block;
		container-type: normal;
		padding: 0;
		margin: var(--s3) 0;
		background: none;
		cursor: default;
	}

	/* The exit: a short lift and fade, so completing something reads as the task
	   leaving rather than as the list glitching. */
	.row.leaving {
		opacity: 0;
		transform: translateX(6px);
	}

	.row.completed .content {
		color: var(--ink-faint);
		text-decoration: line-through;
		text-decoration-color: var(--ink-faint);
	}

	/* Parked, not gone: dimmed so it reads as set aside, but still there and still
	   readable. The checkbox and the snooze mark keep their weight, so it can be
	   woken or ticked off without peering at it. */
	.row.snoozed .content,
	.row.snoozed .description,
	.row.snoozed .meta {
		opacity: 0.5;
	}
	.snooze-mark {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		color: var(--ink-muted);
		opacity: 1;
	}
	.snooze-mark svg {
		width: 12px;
		height: 12px;
	}

	.check {
		flex: none;
		width: var(--check-size);
		height: var(--check-size);
		margin-top: 2px;
		border: 1.5px solid var(--check-line);
		border-radius: var(--radius-check);
		display: grid;
		place-items: center;
		transition:
			border-color var(--fast) var(--ease),
			background var(--fast) var(--ease),
			transform var(--fast) var(--ease);
	}

	/* Only the first priority colours the box, and only its edge. Red is reserved
	   for it, so one red square in a list is the thing the eye goes to. */
	.row[data-priority='1'] .check {
		border-color: var(--p1);
	}

	.check:hover {
		border-color: var(--accent);
		transform: scale(1.08);
	}

	.check.checked {
		background: var(--accent);
		border-color: var(--accent);
	}

	.check svg {
		width: 13px;
		height: 13px;
		fill: none;
		stroke: var(--accent-ink);
		stroke-width: 2.5;
		stroke-linecap: round;
		stroke-linejoin: round;
	}

	/* The checkmark draws itself rather than appearing. 18 is a little over the
	   path length, which keeps it fully hidden before the animation starts. */
	.tick {
		stroke-dasharray: 18;
		stroke-dashoffset: 18;
		transition: stroke-dashoffset var(--medium) var(--ease-out);
	}

	.check.checked .tick {
		stroke-dashoffset: 0;
	}

	.body {
		flex: 1;
		display: flex;
		align-items: baseline;
		gap: 2px var(--s4);
		text-align: left;
		min-width: 0;
		cursor: pointer;
		border-radius: var(--radius-sm);
	}

	.text {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: 1px;
		min-width: 0;
	}

	/* The far side: what it is tagged with and when. Faint, and it gives way before
	   the title does — a label may be cut short, a title may not. */
	.side {
		flex: 0 1 auto;
		max-width: 45%;
		display: flex;
		align-items: baseline;
		justify-content: flex-end;
		gap: var(--s3);
		min-width: 0;
		font-size: var(--text-xs);
		color: var(--ink-faint);
	}

	.body:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}

	.content {
		color: var(--ink);
		line-height: 1.45;
		overflow-wrap: anywhere;
	}

	/* A real link, so it can be middle-clicked, copied and previewed. Its own click
	   is stopped from bubbling, so opening the page does not also open the task. */
	.tlink {
		color: var(--accent);
		text-decoration: underline;
		text-decoration-thickness: 1px;
		text-underline-offset: 2px;
		overflow-wrap: anywhere;
	}

	.tlink:hover {
		text-decoration-thickness: 2px;
	}

	.description {
		font-size: var(--text-sm);
		color: var(--ink-muted);
		display: -webkit-box;
		-webkit-line-clamp: 1;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}

	.meta {
		display: flex;
		flex-wrap: wrap;
		gap: 2px var(--s3);
		align-items: center;
		font-size: var(--text-xs);
		color: var(--ink-faint);
	}

	.place {
		display: inline-flex;
		align-items: center;
		gap: 5px;
	}

	.dot {
		width: 7px;
		height: 7px;
		border-radius: var(--radius-full);
		flex: none;
	}

	.due {
		white-space: nowrap;
		flex: none;
	}

	.prio {
		flex: none;
	}

	.due[data-tone='overdue'] {
		color: var(--p1);
	}
	.due[data-tone='today'] {
		color: var(--ink-muted);
	}

	.repeat {
		display: inline-flex;
		align-items: center;
		gap: 3px;
	}

	.repeat svg {
		width: 11px;
		height: 11px;
		fill: none;
		stroke: currentColor;
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
	}

	.assignee {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		color: var(--ink-muted);
	}

	/* The delegation mark: an arrow leaving, in the accent so the chip reads as
	   handed-off rather than as just another name. */
	.handoff {
		width: 12px;
		height: 12px;
		fill: none;
		stroke: var(--accent);
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
		flex: none;
	}

	.face {
		width: 14px;
		height: 14px;
		border-radius: var(--radius-full);
		display: inline-grid;
		place-items: center;
		font-size: 9px;
		font-weight: 560;
		color: #fff;
		flex: none;
	}

	/* A mark, not a chip: it sits in the same row as the date and the labels and
	   must not out-shout them. The task's own text is the thing being read. */
	.badge {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		color: var(--ink-faint);
		flex: none;
	}

	.badge svg {
		width: 12px;
		height: 12px;
		fill: none;
		stroke: currentColor;
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
	}

	/* Everything underneath is closed. Worth saying, because "3/3" and "1/3" are
	   the two answers you actually look for and only one of them is good news. */
	.badge.all-done {
		color: var(--accent);
	}

	.label {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	/* A narrow row has no far side: it goes under the title. Measured on the row and
	   not on the window, since a card on a board is as narrow as a phone is. */
	@container (max-width: 480px) {
		.body {
			flex-wrap: wrap;
			gap: 1px var(--s3);
		}

		/* Its parts join the row directly, so the project and the date can share a
		   line where there is room for both. */
		.text {
			display: contents;
		}

		.content,
		.description {
			flex: 0 0 100%;
		}

		.side {
			max-width: 100%;
			justify-content: flex-start;
			flex-wrap: wrap;
		}
	}
</style>
