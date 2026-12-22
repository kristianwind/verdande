<script>
	/**
	 * One task, opened.
	 *
	 * In its own row when there is one (`inline`), so the list stays where it was
	 * and the task is simply more of itself. Opened from somewhere with no row — a
	 * card on a board, the calendar, a search — it is a panel at the side, and on a
	 * phone the whole screen. The contents are the same in all three.
	 *
	 * What a task *has* is shown; what it could have is a row of small icons. A form
	 * with fourteen labelled fields, thirteen of them empty, made opening "køb mælk"
	 * look like filling in an application.
	 *
	 * Text fields save on blur, not on every keystroke. A PATCH per character would
	 * be forty requests for one sentence, and the last one to arrive is not
	 * necessarily the last one sent.
	 */
	import { api, humanMessage } from '$lib/api.js';
	import { connectivity } from '$lib/connectivity.svelte.js';
	import { app, projectName, clockOf } from '$lib/stores.svelte.js';
	import { focusOnMount } from '$lib/focus.js';
	import { t, tag } from '$lib/i18n.svelte.js';
	import { REPEATS, reminderOffsetLabel, repeatLabel, shortDate } from '$lib/when.js';
	import { readList } from '$lib/pastelist.js';

	import { colorVar } from '$lib/colors.js';

	let { task, onclose, oncomplete = undefined, inline = false } = $props();

	/** The parts opened by their icon. One with something in it shows by itself. */
	let shown = $state({});

	let card;

	/**
	 * Closes, keeping what was being typed.
	 *
	 * The fields save when they lose focus, and Escape used to take the panel away
	 * without that ever happening — so the last thing written was the one thing
	 * lost. Leaving the field first makes every way out the same way out.
	 */
	function close() {
		if (card?.contains(document.activeElement)) document.activeElement.blur();
		onclose?.();
	}

	function complete() {
		if (card?.contains(document.activeElement)) document.activeElement.blur();
		if (oncomplete) return oncomplete();
		if (task.completed) app.reopen(task.id);
		else app.complete(task.id);
		onclose?.();
	}

	/**
	 * A click anywhere else puts the card away.
	 *
	 * Both ends of the press have to be outside. Selecting text in the title and
	 * letting go past the edge is a click on whatever contains the two ends, and
	 * the card would close on somebody who was only marking a word.
	 *
	 * Caught on the way down, before anything inside has answered it: a × that
	 * removes its own row is no longer in the card by the time the click has
	 * finished travelling, and would read as a click outside.
	 */
	let pressedInside = false;

	$effect(() => {
		if (!inline) return;
		const down = (event) => (pressedInside = card?.contains(event.target) ?? false);
		const click = (event) => {
			if (!pressedInside && !card?.contains(event.target)) close();
			pressedInside = false;
		};
		window.addEventListener('pointerdown', down, true);
		window.addEventListener('click', click, true);
		return () => {
			window.removeEventListener('pointerdown', down, true);
			window.removeEventListener('click', click, true);
		};
	});

	/**
	 * Keeps a card opened near the bottom in sight while it fills up: the
	 * description, subtasks and comments arrive after it has unfolded, and each one
	 * pushes its lower edge further down. It lets go at the first thing the reader
	 * does, because from then on where the page stands is their business.
	 */
	$effect(() => {
		if (!inline || !card) return;
		const follow = new ResizeObserver(() => card?.scrollIntoView({ block: 'nearest' }));
		const stop = () => follow.disconnect();
		const hands = ['wheel', 'pointerdown', 'keydown', 'touchstart'];
		follow.observe(card);
		for (const h of hands) window.addEventListener(h, stop, { capture: true, passive: true });
		return () => {
			stop();
			for (const h of hands) window.removeEventListener(h, stop, { capture: true });
		};
	});

	let content = $state('');
	let description = $state('');
	let priority = $state(4);
	let dueDate = $state('');
	let dueTime = $state('');
	// Length in minutes, as a string for the field. Only meaningful with a time —
	// see the field below — so it is seeded and shown alongside the clock.
	let duration = $state('');
	let snoozeCustom = $state('');

	const snoozed = $derived(!!task?.snoozed_until && new Date(task.snoozed_until) > new Date());
	const snoozedText = $derived(
		snoozed
			? new Date(task.snoozed_until).toLocaleString(tag(), {
					day: 'numeric',
					month: 'short',
					hour: '2-digit',
					minute: '2-digit'
				})
			: ''
	);

	async function snoozeTo(iso) {
		snoozeCustom = '';
		try {
			await app.snooze(task.id, iso);
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	// Quick picks, in local time, as ISO for the API. This evening is six; the
	// morning ones are nine; next week is the coming Monday.
	const atLocal = (d, h) => {
		d.setHours(h, 0, 0, 0);
		return d.toISOString();
	};
	const thisEvening = () => atLocal(new Date(), 18);
	const tomorrowMorning = () => {
		const d = new Date();
		d.setDate(d.getDate() + 1);
		return atLocal(d, 9);
	};
	const nextWeek = () => {
		const d = new Date();
		d.setDate(d.getDate() + (((8 - d.getDay()) % 7) || 7));
		return atLocal(d, 9);
	};
	let labels = $state('');
	let projectId = $state('');
	let recurrence = $state('');
	let assignee = $state('');

	/** Who the task can be given to. Only ever more than one on a shared project. */
	let members = $state([]);

	let subtasks = $state([]);
	let comments = $state([]);
	let attachments = $state([]);
	let notes = $state([]);
	let reminders = $state([]);

	let newSubtask = $state('');
	let newComment = $state('');
	let newReminder = $state('');
	let posting = $state(false);
	let uploading = $state(false);

	// Re-seeded whenever a different task is opened. Keyed on the id rather than on
	// the object, so a websocket update to the same task does not throw away what
	// somebody is typing.
	let seededId = $state(null);

	$effect(() => {
		if (!task || seededId === task.id) return;
		seededId = task.id;
		shown = {};

		content = task.content;
		description = task.description ?? '';
		priority = task.priority;
		dueDate = task.due_date ?? '';
		dueTime = task.due_datetime ? clockOf(task.due_datetime) : '';
		duration = task.duration_min ? String(task.duration_min) : '';
		labels = (task.labels ?? []).join(', ');
		projectId = task.project_id;
		recurrence = task.recurrence_rule ?? '';
		assignee = task.assignee_id ?? '';

		members = [];
		api.listMembers(task.project_id)
			.then((r) => r.members.length > 1 && (members = r.members))
			.catch(() => {
				// A project you are not the owner of may refuse the member list.
				// Then there is nobody to choose from, which is the same as none.
			});

		subtasks = [];
		comments = [];
		attachments = [];
		notes = [];
		reminders = [];

		const id = task.id;
		api.listTasks({ parent_id: id, completed: 'include' })
			.then((r) => id === seededId && (subtasks = r.tasks))
			.catch(() => {});
		api.listComments(id)
			.then((r) => {
				if (id !== seededId) return;
				comments = r.comments;
				attachments = r.attachments ?? [];
			})
			.catch(() => {});
		api.listReminders(id)
			.then((r) => id === seededId && (reminders = r.reminders))
			.catch(() => {});
		// Quietly, because a task with no notes is the ordinary case and a failure
		// here must not put an error in front of somebody reading a task.
		api.notesLinking('task', id)
			.then((r) => id === seededId && (notes = r.notes ?? []))
			.catch(() => {});
	});

	/**
	 * Sends a patch through the store, so the row behind the drawer updates too.
	 *
	 * `task` can be null by the time this runs. The three fields below save on
	 * blur, and closing the drawer *is* a blur — the input is being unmounted, and
	 * the browser fires blur on the way out. If the task left `app.tasks` in the
	 * same moment (it was completed, it was moved, another browser deleted it),
	 * `app.detailTask` is already null and this is a handler for a task that is no
	 * longer there.
	 *
	 * It threw `Cannot read properties of null` and stopped the page. Nothing to
	 * save is not an error; it is the ordinary end of an edit nobody made.
	 */
	async function save(patch, target = task) {
		if (!target) return;
		await app.update(target.id, patch);
	}

	/**
	 * Saves the title, reading it the way quick add would.
	 *
	 * Typing "i morgen kl. 14" into a title used to leave it as those words. The
	 * same sentence in the quick-add box becomes a date, which made where you
	 * typed it decide what it meant.
	 *
	 * The parse runs on the server — the grammar is Danish and English and lives
	 * there — and is only applied when it actually consumed something. What it
	 * took is said out loud, because a title that edits itself without a word is
	 * worse than one that does nothing.
	 */
	/**
	 * Lader et felt være lige så højt som sin tekst.
	 *
	 * `height: auto` først, og så `scrollHeight`: uden nulstillingen kan feltet kun
	 * vokse, for scrollHeight på et felt, der allerede er for højt, er dets egen
	 * højde.
	 */
	function grow(node, _value) {
		const fit = () => {
			node.style.height = 'auto';
			node.style.height = `${node.scrollHeight}px`;
		};
		fit();
		node.addEventListener('input', fit);
		// Bredden skifter, når ruden gør — og en tekst, der fyldte to linjer, fylder
		// tre på en smallere skærm uden at der er rørt ved den.
		const watch = new ResizeObserver(fit);
		watch.observe(node);
		return {
			// Og når teksten skiftes af programmet: titlen bliver kortere, når datoen
			// er læst ud af den, uden at nogen har skrevet i feltet.
			update: () => queueMicrotask(fit),
			destroy() {
				node.removeEventListener('input', fit);
				watch.disconnect();
			}
		};
	}

	async function saveContent() {
		// Held on to: reading the sentence is a round trip, and by the time it comes
		// back the card may be closed. The words were written on this task.
		const target = task;
		if (!target) return;
		const trimmed = content.trim();
		if (!trimmed || trimmed === target.content) {
			content = target.content;
			return;
		}

		let parsed = null;
		try {
			parsed = await api.quickAddPreview(trimmed);
		} catch {
			// Offline, or the parser refused. Saving the words is still right.
		}

		const patch = { content: trimmed };
		const took = [];
		// Det, der ikke kan stå i en PATCH: alarmen er sin egen række.
		let reminder = null;
		if (parsed && parsed.content && parsed.content !== trimmed) {
			patch.content = parsed.content;
			// Samme felter som hurtig tilføjelse læser, og med de navne serveren
			// sender dem under. Feltet hedder `recurrence_rule`; det læste en gang
			// `parsed.recurrence`, som aldrig findes, så "hver mandag" i en titel
			// forsvandt fra titlen og blev ingen steder.
			if (parsed.due_date) {
				patch.due_date = parsed.due_date;
				took.push(shortDate(parsed.due_date));
			}
			// Parseren fylder altid datoen ud, når den har læst et klokkeslæt, så
			// due_date er sat ovenfor, når due_time er.
			if (parsed.due_time) {
				patch.due_time = parsed.due_time;
				took.push(parsed.due_time);
			}
			if (parsed.priority && parsed.priority < 4) {
				patch.priority = parsed.priority;
				took.push(`P${parsed.priority}`);
			}
			if (parsed.recurrence_rule) {
				patch.recurrence_rule = parsed.recurrence_rule;
				took.push(repeatLabel(parsed.recurrence_rule, parsed.recurrence_text));
			}
			if (parsed.labels?.length) {
				patch.labels = [...new Set([...(target.labels ?? []), ...parsed.labels])];
				took.push(parsed.labels.map((l) => `@${l}`).join(' '));
			}
			if (parsed.project) {
				// Navnet slås op som hurtig tilføjelse gør: uden forskel på store og
				// små bogstaver. Et navn, der ikke findes, siges højt — det er klippet
				// ud af titlen, og uden en besked var ordet bare væk.
				const wanted = parsed.project.toLowerCase();
				const found = app.projects.find((p) => p.name.toLowerCase() === wanted);
				if (!found) {
					app.toast(
						t('task.unknownProject', {
							name: parsed.project,
							where: projectName(app.projectById(target.project_id))
						})
					);
				} else if (found.id !== target.project_id && !target.parent_id) {
					patch.project_id = found.id;
					took.push(`#${found.name}`);
				}
			}
			if (parsed.reminder_at) {
				// Vægurstid i læserens zone, ligesom feltet nedenfor giver den.
				reminder = { remind_at: new Date(parsed.reminder_at).toISOString() };
			} else if (parsed.reminder_offset_min !== undefined && parsed.reminder_offset_min !== null) {
				// En forskydning regnes fra klokkeslættet. Uden et ville rækken aldrig
				// ringe, og intet bagefter ville afsløre det.
				if (patch.due_time || target.due_datetime) {
					reminder = { offset_min: parsed.reminder_offset_min };
				} else {
					app.toast(t('task.alarmNeedsATime'));
				}
			}
		}

		// Alarmen før rettelsen: får opgaven sit klokkeslæt i samme gemning, lægger
		// serveren standardalarmen på — medmindre opgaven allerede har en. Den,
		// der blev skrevet, skal være den, og ikke stå oven på standarden.
		if (reminder) {
			try {
				const created = await api.createReminder(target.id, reminder);
				reminders = [...reminders, created];
				took.push(
					reminder.offset_min !== undefined
						? reminderOffsetLabel(reminder.offset_min)
						: parsed.reminder_at.slice(11)
				);
			} catch (e) {
				app.toast(humanMessage(e));
			}
		}

		await save(patch, target);
		if (seededId !== target.id) return;

		// The fields are seeded once per task so a save cannot overwrite what
		// somebody is typing. That rule has to bend exactly here: this save
		// changed the very fields on screen, and leaving them showing what was
		// typed while the toast reports something else is the worst of both.
		if (took.length) {
			content = patch.content;
			if (patch.due_date) dueDate = patch.due_date;
			if (patch.due_time) dueTime = patch.due_time;
			if (patch.project_id) projectId = patch.project_id;
			if (patch.priority) priority = patch.priority;
			if (patch.recurrence_rule) recurrence = patch.recurrence_rule;
			if (patch.labels) labels = patch.labels.join(', ');
			app.toast(t('detail.readAs', { what: took.join(', ') }));
		}
	}

	async function saveProject() {
		if (projectId === task.project_id) return;
		await save({ project_id: projectId });
	}

	async function saveRecurrence() {
		if (recurrence === (task.recurrence_rule ?? '')) return;
		await save({ recurrence_rule: recurrence });
	}

	async function saveAssignee() {
		if (assignee === (task.assignee_id ?? '')) return;
		await save({ assignee_id: assignee });
	}

	function saveDescription() {
		if (!task || description === (task.description ?? '')) return;
		save({ description });
	}

	function saveLabels() {
		if (!task) return;
		const list = labels
			.split(',')
			.map((l) => l.trim())
			.filter(Boolean);
		if (list.join() === (task.labels ?? []).join()) return;
		save({ labels: list });
	}

	// --- sub-tasks ----------------------------------------------------------------

	/**
	 * En liste indsat i undertask-feltet bliver til undertasks under DEN her opgave.
	 *
	 * Det er den anden halvdel af "enten opgaver eller undertasks": hvor man
	 * indsætter, afgør hvad linjerne bliver, uden at nogen skal vælge noget i en
	 * menu. Indrykning i det indsatte giver stadig et niveau mere, så en liste med
	 * punkter under punkter kommer ind som den stod.
	 *
	 * Som i quick-add vises den, før den oprettes — og af samme grund.
	 */
	let pastedSubtasks = $state([]);

	function onPasteSubtasks(event) {
		const pasted = event.clipboardData?.getData('text/plain') ?? '';
		if (!pasted.includes('\n')) return;
		const rows = readList(pasted);
		if (rows.length < 2) return;
		event.preventDefault();
		pastedSubtasks = rows;
	}

	async function createPastedSubtasks() {
		if (addingPasted) return;
		addingPasted = true;

		// Niveau nul hænger under den åbne opgave; dybere niveauer hænger under den
		// seneste linje ovenfor, som i quick-add.
		const parents = [task.id];
		let made = 0;
		for (const row of pastedSubtasks) {
			const created = await app.quickAdd(row.text, task.project_id, undefined, parents[row.depth]);
			if (!created) break;
			parents[row.depth + 1] = created.id;
			parents.length = row.depth + 2;
			if (row.done) await app.complete(created.id);
			// Kun dem, der hører direkte under den åbne opgave, står i listen her —
			// resten hører under deres egen.
			if (row.depth === 0) subtasks = [...subtasks, created];
			made++;
		}

		addingPasted = false;
		pastedSubtasks = pastedSubtasks.slice(made);
		countSubtasks();
	}

	let addingPasted = $state(false);

	/**
	 * Rækkens tæller, når en undertask er kommet til eller er blevet lukket.
	 *
	 * Tallene bor på FORÆLDEREN og sendes med hver opgave, så listen kan sige
	 * "1/4" uden at åbne noget. Serveren regner dem ud, når opgaverne hentes — den
	 * sender ikke forælderen igen, fordi et barn blev lavet. Så uden det her stod
	 * rækken bagved og sagde 1/2, mens ruden foran viste fire undertasks.
	 *
	 * Samme regel som resten af butikken: en lokal handling slår igennem med det
	 * samme og bliver afstemt bagefter. Næste hentning henter serverens tal.
	 */
	function countSubtasks() {
		app.upsert({
			...task,
			subtask_count: subtasks.length,
			subtask_done: subtasks.filter((s) => s.completed).length
		});
	}

	async function addSubtask(event) {
		event.preventDefault();
		const text = newSubtask.trim();
		if (!text) return;
		newSubtask = '';
		try {
			const created = await api.createTask({
				content: text,
				project_id: task.project_id,
				parent_id: task.id
			});
			subtasks = [...subtasks, created];
			countSubtasks();
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	async function toggleSubtask(subtask) {
		const previous = subtasks;
		subtasks = subtasks.map((s) =>
			s.id === subtask.id ? { ...s, completed: !s.completed } : s
		);
		try {
			const updated = subtask.completed
				? await api.reopenTask(subtask.id)
				: await api.completeTask(subtask.id);
			subtasks = subtasks.map((s) => (s.id === updated.id ? updated : s));
		} catch (e) {
			subtasks = previous;
			app.toast(humanMessage(e));
		}
	}

	async function removeSubtask(subtask) {
		const previous = subtasks;
		subtasks = subtasks.filter((s) => s.id !== subtask.id);
		try {
			await api.deleteTask(subtask.id);
		} catch (e) {
			subtasks = previous;
			app.toast(humanMessage(e));
		}
	}

	// --- comments and files ---------------------------------------------------------

	async function addComment(event) {
		event.preventDefault();
		const body = newComment.trim();
		if (!body) return;
		posting = true;
		try {
			const created = await api.createComment(task.id, body);
			comments = [...comments, created];
			newComment = '';
		} catch (e) {
			app.toast(e.fields?.body ?? humanMessage(e));
		} finally {
			posting = false;
		}
	}

	async function removeComment(comment) {
		if (!confirm(t('detail.deleteComment'))) return;
		const previous = comments;
		comments = comments.filter((c) => c.id !== comment.id);
		try {
			await api.deleteComment(comment.id);
		} catch (e) {
			comments = previous;
			app.toast(humanMessage(e));
		}
	}

	async function upload(event) {
		const file = event.target.files?.[0];
		if (!file) return;
		event.target.value = '';

		uploading = true;
		try {
			attachments = [...attachments, await api.uploadAttachment(task.id, file)];
		} catch (e) {
			app.toast(e.fields?.file ?? humanMessage(e));
		} finally {
			uploading = false;
		}
	}

	async function removeAttachment(attachment) {
		const previous = attachments;
		attachments = attachments.filter((a) => a.id !== attachment.id);
		try {
			await api.deleteAttachment(attachment.id);
		} catch (e) {
			attachments = previous;
			app.toast(humanMessage(e));
		}
	}

	// --- reminders --------------------------------------------------------------------

	async function addReminder(event) {
		event.preventDefault();
		if (!newReminder) return;
		try {
			// The input gives local wall-clock time; the API wants an instant.
			const created = await api.createReminder(task.id, {
				remind_at: new Date(newReminder).toISOString()
			});
			reminders = [...reminders, created];
			newReminder = '';
		} catch (e) {
			app.toast(e.fields?.remind_at ?? humanMessage(e));
		}
	}

	async function removeReminder(reminder) {
		const previous = reminders;
		reminders = reminders.filter((r) => r.id !== reminder.id);
		try {
			await api.deleteReminder(reminder.id);
		} catch (e) {
			reminders = previous;
			app.toast(humanMessage(e));
		}
	}

	function onkeydown(event) {
		if (event.key !== 'Escape' || event.defaultPrevented) return;
		close();
	}

	const kb = (bytes) =>
		bytes < 1024 * 1024
			? `${Math.max(1, Math.round(bytes / 1024))} kB`
			: `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

	const stamp = (iso) =>
		new Date(iso).toLocaleString('da-DK', {
			day: 'numeric',
			month: 'short',
			hour: '2-digit',
			minute: '2-digit'
		});

	/**
	 * Takes the cursor when its icon asked for the field — and not when the field is
	 * only there because the task has something in it, which would steal the title's.
	 */
	function focusIf(node, asked) {
		if (asked) focusOnMount(node);
		return { update: (now) => now && focusOnMount(node) };
	}

	/** Opens or folds one of the parts behind an icon, and puts the cursor in it. */
	function toggle(part) {
		shown = { ...shown, [part]: !shown[part] };
		// A card near the bottom grows past the edge; what was asked for has to be seen.
		if (inline) requestAnimationFrame(() => card?.scrollIntoView({ block: 'nearest' }));
	}

	let project = $derived(app.projectById(projectId));
	let member = $derived(members.find((m) => m.user_id === assignee));

	/** The date the way a person says it, with the time on the end when there is one. */
	let dueText = $derived.by(() => {
		if (!dueDate) return '';
		const day = new Date(dueDate + 'T00:00:00');
		const days = Math.round((day - new Date(new Date().toDateString())) / 86400000);
		const said =
			days === 0
				? t('task.today')
				: days === 1
					? t('task.tomorrow')
					: days === -1
						? t('task.yesterday')
						: day.toLocaleDateString(tag(), { weekday: 'short', day: 'numeric', month: 'short' });
		return dueTime ? `${said} ${dueTime}` : said;
	});
	let late = $derived(
		!!dueDate && new Date(dueDate + 'T00:00:00') < new Date(new Date().toDateString())
	);

	let repeatText = $derived.by(() => {
		if (!recurrence) return '';
		const known = REPEATS.find((o) => o.rule === recurrence);
		return known ? t(known.label) : (task?.recurrence_text ?? t('detail.asWritten'));
	});
</script>

<svelte:window {onkeydown} />

{#if !inline}
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
	<div class="scrim" onclick={close} role="presentation"></div>
{/if}

<!-- A control the browser already does well, wearing the chip's clothes: the real
     <select> lies transparent over it, so the menu, the keyboard and the phone's
     own wheel all still work, and the label is on the thing that is operated. -->
{#snippet pick(icon, text, control, mark)}
	<span class="chip pick" class:bare={!text}>
		{#if mark}{@render mark()}{:else}
			<svg viewBox="0 0 24 24" aria-hidden="true">{@render icon()}</svg>
		{/if}
		{#if text}<span class="said-text">{text}</span>{/if}
		{@render control()}
	</span>
{/snippet}

<aside
	class:card={inline}
	class:drawer={!inline}
	aria-label={t('detail.task')}
	bind:this={card}
	data-priority={priority}
>
	<button class="close" onclick={close} aria-label={t('detail.close')}>
		<svg viewBox="0 0 24 24" aria-hidden="true">
			<path d="M6 6l12 12M18 6L6 18" />
		</svg>
	</button>

	<div class="scroll">
		<div class="head">
			<button
				class="check main"
				class:checked={task.completed}
				onclick={complete}
				aria-label={task.completed ? t('detail.reopen') : t('task.complete')}
			>
				<svg viewBox="0 0 24 24" aria-hidden="true">
					<path d="M6 12.5l4 4 8-8.5" />
				</svg>
			</button>
			<!-- Et felt frem for en linje. En opgavetitel er tit længere end en telefon
			     er bred — "tado°: Your Smart Thermostat needs new batteries" er en
			     almindelig en — og et <input> kan ikke ombryde: det ruller, og så står
			     halvdelen af overskriften uden for kanten. -->
			<textarea
				class="title"
				rows="1"
				readonly={connectivity.out}
				use:focusOnMount
				use:grow={content}
				bind:value={content}
				onblur={saveContent}
				onkeydown={(e) => {
					// Retur gemmer frem for at lave en ny linje. En titel er én linje,
					// uanset hvor mange den fylder på skærmen.
					if (e.key === 'Enter') {
						e.preventDefault();
						e.currentTarget.blur();
					}
				}}
				aria-label={t('detail.text')}
			></textarea>
		</div>

		<div class="rest">
			<textarea
				id="description"
				class="description"
				rows="1"
				readonly={connectivity.out}
				use:grow={description}
				bind:value={description}
				onblur={saveDescription}
				aria-label={t('detail.description')}
				placeholder={t('detail.descriptionPlaceholder')}
			></textarea>

			{#if subtasks.length || pastedSubtasks.length || shown.subtasks}
				<section aria-label={t('detail.subtasks')}>
			{#each subtasks as subtask (subtask.id)}
				<div class="subtask" class:done={subtask.completed}>
					<button
						class="check"
						class:checked={subtask.completed}
						onclick={() => toggleSubtask(subtask)}
						aria-label={subtask.completed ? t('detail.reopen') : t('task.complete')}
					>
						<svg viewBox="0 0 24 24" aria-hidden="true">
							<path d="M6 12.5l4 4 8-8.5" />
						</svg>
					</button>
					<span class="subtask-text">{subtask.content}</span>
					<button class="remove" onclick={() => removeSubtask(subtask)} aria-label={t('detail.delete')}>
						×
					</button>
				</div>
			{/each}

			<form onsubmit={addSubtask}>
				<input
					readonly={connectivity.out}
					bind:value={newSubtask}
					onpaste={onPasteSubtasks}
					use:focusIf={shown.subtasks}
					placeholder={t('detail.addSubtask')}
					aria-label={t('detail.newSubtask')}
				/>
			</form>

			{#if pastedSubtasks.length}
				<div class="pasted" role="group" aria-label={t('task.pastedTitle')}>
					<ul>
						{#each pastedSubtasks as row, i (i)}
							<li style="--depth: {row.depth}" class:done={row.done}>{row.text}</li>
						{/each}
					</ul>
					<div class="pasted-actions">
						<button type="button" disabled={addingPasted} onclick={createPastedSubtasks}>
							{t('task.pastedAdd', { n: String(pastedSubtasks.length) })}
						</button>
						<button type="button" class="plain" onclick={() => (pastedSubtasks = [])}>
							{t('task.pastedCancel')}
						</button>
					</div>
				</div>
			{/if}
				</section>
			{/if}

			{#if attachments.length}
				<section aria-label={t('detail.files')}>
			{#each attachments as attachment (attachment.id)}
				<div class="file">
					<!-- Always a download, never rendered inline: an uploaded SVG shown
					     in place would run its own script on this origin. -->
					<a href={attachment.url} download={attachment.filename}>{attachment.filename}</a>
					<span class="size">{kb(attachment.size)}</span>
					<button class="remove" onclick={() => removeAttachment(attachment)} aria-label={t('detail.delete')}>
						×
					</button>
				</div>
			{/each}

				</section>
			{/if}

			{#if reminders.length || shown.reminders}
				<section aria-label={t('detail.reminders')}>
			{#each reminders as reminder (reminder.id)}
				<div class="reminder">
					<span>{reminder.remind_at
							? stamp(reminder.remind_at)
							: reminderOffsetLabel(reminder.offset_min)}</span>
					{#if reminder.sent}<span class="sent">{t('detail.sent')}</span>{/if}
					<button class="remove" onclick={() => removeReminder(reminder)} aria-label={t('detail.delete')}>
						×
					</button>
				</div>
			{/each}

			<form onsubmit={addReminder}>
				<input
					type="datetime-local"
					bind:value={newReminder}
					aria-label={t('detail.newReminder')}
				/>
				<button class="add" type="submit">{t('detail.add')}</button>
			</form>
				</section>
			{/if}

		<!-- What has been written about this task.
		     The other direction of the same link: a note that mentions a task shows
		     it, and this is the task showing the note. Without it the connection only
		     works if you happen to be reading the note — which is the half nobody
		     needs help with. -->
		{#if notes.length}
			<section class="linked-notes">
				<h3>{t('notes.title')}</h3>
				{#each notes as note (note.id)}
					<a class="linked-note" href="/noter?note={note.id}">
						<strong>{note.title || t('notes.untitled')}</strong>
					</a>
				{/each}
			</section>
		{/if}

			{#if comments.length || shown.comments}
				<section aria-label={t('detail.comments')}>
			{#each comments as comment (comment.id)}
				<article class="comment">
					<span class="avatar" style="background: {comment.user_color}">
						{comment.user_name?.[0]?.toUpperCase() ?? '?'}
					</span>
					<div class="said">
						<span class="who">
							{comment.user_name}
							<span class="when">{stamp(comment.created_at)}</span>
						</span>
						<p>{comment.body}</p>
						{#each comment.attachments ?? [] as attachment (attachment.id)}
							<a class="inline-file" href={attachment.url} download={attachment.filename}>
								{attachment.filename}
							</a>
						{/each}
					</div>
					{#if comment.user_id === app.user?.id}
						<button class="remove" onclick={() => removeComment(comment)} aria-label={t('detail.delete')}>
							×
						</button>
					{/if}
				</article>
			{/each}

			<form onsubmit={addComment}>
				<textarea
					rows="2"
					readonly={connectivity.out}
					bind:value={newComment}
					use:focusIf={shown.comments}
					placeholder={t('detail.writeComment')}
					aria-label={t('detail.newComment')}
				></textarea>
				<button class="add" type="submit" disabled={posting}>{t('detail.post')}</button>
			</form>
				</section>
			{/if}

			<div class="tools">
				<button
					class="chip"
					class:bare={!dueText}
					class:late
					aria-expanded={!!shown.when}
					aria-label={dueText ? `${t('detail.setDate')}: ${dueText}` : t('detail.setDate')}
					title={t('detail.setDate')}
					onclick={() => toggle('when')}
				>
					<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="15" rx="2" /><path d="M4 10h16M9 3v4M15 3v4" /></svg>
					{#if dueText}<span class="said-text">{dueText}</span>{/if}
				</button>

				{#if snoozed}
					<button class="chip" onclick={() => toggle('when')}>
						<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 6h10l-10 12h10" /></svg>
						<span class="said-text">{t('task.snoozedUntil', { when: snoozedText })}</span>
					</button>
				{/if}

				{#snippet flagIcon()}<path d="M6 21V4M6 5h11l-2 4 2 4H6" />{/snippet}
				{#snippet priorityControl()}
					<select
						id="priority"
						aria-label={t('detail.priority')}
						title={t('detail.priority')}
						bind:value={priority}
						onchange={() => save({ priority: Number(priority) })}
					>
						<option value={1}>{t('detail.p1')}</option>
						<option value={2}>P2</option>
						<option value={3}>P3</option>
						<option value={4}>{t('detail.none')}</option>
					</select>
				{/snippet}
				{@render pick(flagIcon, priority < 4 ? `P${priority}` : '', priorityControl)}

				{#snippet repeatIcon()}<path d="M17 2l4 4-4 4" /><path d="M3 11V9a4 4 0 014-4h14" /><path d="M7 22l-4-4 4-4" /><path d="M21 13v2a4 4 0 01-4 4H3" />{/snippet}
				{#snippet repeatControl()}
					<select
						id="repeat"
						aria-label={t('detail.repeats')}
						title={t('detail.repeats')}
						bind:value={recurrence}
						onchange={saveRecurrence}
					>
						{#each REPEATS as option (option.rule)}
							<option value={option.rule}>{t(option.label)}</option>
						{/each}
						<!-- A rule typed as "hver anden tirsdag" has no entry in the list;
						     showing it rather than snapping to the nearest preset is the
						     difference between a menu and a menu that quietly edits. -->
						{#if recurrence && !REPEATS.some((o) => o.rule === recurrence)}
							<option value={recurrence}>{task.recurrence_text ?? t('detail.asWritten')}</option>
						{/if}
					</select>
				{/snippet}
				{@render pick(repeatIcon, repeatText, repeatControl)}

				<button
					class="chip"
					class:bare={!labels.trim()}
					aria-expanded={!!shown.labels}
					aria-label={labels.trim() ? `${t('detail.addLabels')}: ${labels}` : t('detail.addLabels')}
					title={t('detail.addLabels')}
					onclick={() => toggle('labels')}
				>
					<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3h8v8l-9 9-8-8z" /><circle cx="16" cy="7.5" r="1" /></svg>
					{#if labels.trim()}<span class="said-text">{labels}</span>{/if}
				</button>

				{#if members.length > 1}
					{#snippet personIcon()}<circle cx="12" cy="8" r="3.5" /><path d="M5 20c0-4 3-6 7-6s7 2 7 6" />{/snippet}
					{#snippet assigneeControl()}
						<select
							id="assignee"
							aria-label={t('detail.assignee')}
							title={t('detail.assignee')}
							bind:value={assignee}
							onchange={saveAssignee}
						>
							<option value="">{t('detail.none')}</option>
							{#each members as member (member.user_id)}
								<option value={member.user_id}>{member.name}</option>
							{/each}
						</select>
					{/snippet}
					{@render pick(personIcon, member?.name ?? '', assigneeControl)}
				{/if}

				<button
					class="chip bare"
					aria-expanded={!!shown.subtasks}
					aria-label={t('detail.addSubtaskTool')}
					title={t('detail.addSubtaskTool')}
					onclick={() => toggle('subtasks')}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 6h10M10 12h10M10 18h10" /><path d="M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2" /></svg></button
				>
				<button
					class="chip bare"
					aria-expanded={!!shown.reminders}
					aria-label={t('detail.remind')}
					title={t('detail.remind')}
					onclick={() => toggle('reminders')}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 16V11a6 6 0 0112 0v5l1.5 2h-15z" /><path d="M10 21h4" /></svg></button
				>

				<label class="chip bare upload" title={t('detail.attachFile')}>
					<input type="file" onchange={upload} disabled={uploading} aria-label={t('detail.attachFile')} />
					<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21.4 11l-9.2 9.2a6 6 0 01-8.5-8.5l9.2-9.2a4 4 0 015.7 5.7l-9.2 9.2a2 2 0 01-2.9-2.9l8.5-8.4" /></svg>
					{#if uploading}<span class="said-text">{t('detail.uploading')}</span>{/if}
				</label>
				<button
					class="chip bare"
					aria-expanded={!!shown.comments}
					aria-label={t('detail.addComment')}
					title={t('detail.addComment')}
					onclick={() => toggle('comments')}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H10l-4 4v-4H4z" /></svg></button
				>

				{#snippet projectControl()}
					<select
						id="project"
						aria-label={t('detail.project')}
						title={t('detail.project')}
						bind:value={projectId}
						onchange={saveProject}
					>
						{#each app.projects as project (project.id)}
							<option value={project.id}>{projectName(project)}</option>
						{/each}
					</select>
				{/snippet}
				{#snippet projectDot()}
					<span class="dot" style="background: {colorVar(project?.color)}" aria-hidden="true"></span>
				{/snippet}
				<span class="where">
					{@render pick(null, projectName(project), projectControl, projectDot)}
				</span>
			</div>

			{#if shown.when}
				<div class="panel">
					<!--
						Dato og klokkeslæt gemmes sammen, altid.

						Serveren læser de to felter som ét: kommer datoen uden en tid, *ryddes*
						tiden. Så et gem af datoen alene tog klokkeslættet med sig — man rettede
						dagen og mistede timen, uden at noget sagde det.

						Tiden er tom, indtil nogen sætter den. En opgave uden klokkeslæt er det
						almindelige, og et felt, der åbner på 00:00, er et felt, der påstår, at
						noget skal ske ved midnat.
					-->
					<div class="field">
						<label for="due">{t('detail.due')}</label>
						<div class="due">
							<input
								id="due"
								type="date"
								bind:value={dueDate}
								onchange={() => save({ due_date: dueDate, due_time: dueTime })}
							/>
							<input
								type="time"
								aria-label={t('detail.dueTime')}
								bind:value={dueTime}
								disabled={!dueDate}
								onchange={() => save({ due_date: dueDate, due_time: dueTime })}
							/>
							<!-- Length in minutes, and only with a time to hang it on: a duration
							     without a start is a length of nothing, and the calendar has
							     nowhere to draw it. Empty clears it. -->
							<input
								type="number"
								class="dur"
								min="0"
								step="15"
								aria-label={t('detail.duration')}
								placeholder={t('detail.durationShort')}
								bind:value={duration}
								disabled={!dueTime}
								onchange={() =>
									save({ duration_min: duration === '' ? 0 : Math.max(0, Math.round(Number(duration))) })}
							/>
						</div>
					</div>

					<!-- Snooze: park it out of the way until a moment, without touching when it is
					     due. While snoozed the row greys and sinks to the bottom of its list. -->
					<div class="field">
						<span class="field-label">{t('detail.snooze')}</span>
						{#if snoozed}
							<div class="snoozed-now">
								<span>{t('task.snoozedUntil', { when: snoozedText })}</span>
								<button class="snooze-btn" onclick={() => snoozeTo('')}>{t('detail.wake')}</button>
							</div>
						{:else}
							<div class="snooze-row">
								<button class="snooze-btn" onclick={() => snoozeTo(thisEvening())}>{t('detail.thisEvening')}</button>
								<button class="snooze-btn" onclick={() => snoozeTo(tomorrowMorning())}>{t('detail.tomorrow')}</button>
								<button class="snooze-btn" onclick={() => snoozeTo(nextWeek())}>{t('detail.nextWeek')}</button>
								<input
									type="datetime-local"
									class="snooze-custom"
									aria-label={t('detail.snoozeCustom')}
									bind:value={snoozeCustom}
									onchange={() => snoozeCustom && snoozeTo(new Date(snoozeCustom).toISOString())}
								/>
							</div>
						{/if}
					</div>
				</div>
			{/if}

			{#if shown.labels}
				<div class="panel">
					<input
						id="labels"
						aria-label={t('detail.labels')}
						use:focusOnMount
						bind:value={labels}
						onblur={saveLabels}
						placeholder={t('detail.labelsPlaceholder')}
					/>
				</div>
			{/if}
		</div>
	</div>
</aside>

<style>
	/* Den indsatte liste, før den bliver til undertasks. Samme form som i
	   quick-add — det er den samme beslutning, stillet samme sted i forløbet. */
	.pasted {
		margin-top: var(--s2);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		padding: var(--s2);
	}
	.pasted ul {
		list-style: none;
		margin: 0 0 var(--s2);
		padding: 0;
		max-height: 30vh;
		overflow-y: auto;
	}
	.pasted li {
		padding: 2px 0 2px calc(var(--depth) * var(--s4));
		font-size: var(--text-sm);
	}
	.pasted li.done {
		text-decoration: line-through;
		color: var(--ink-muted);
	}
	.pasted-actions {
		display: flex;
		gap: var(--s2);
		align-items: center;
	}
	.pasted-actions .plain {
		border: none;
		background: none;
		padding: 0;
		font: inherit;
		color: var(--ink-muted);
		cursor: pointer;
	}

	/* A caption inside the card, not a heading of its own. */
	.linked-notes h3 {
		margin: 0;
		font-size: var(--text-sm);
		font-weight: 500;
		color: var(--ink-muted);
	}

	.linked-note {
		display: block;
		padding: var(--s2);
		margin-inline: calc(-1 * var(--s2));
		border-radius: var(--radius);
		color: var(--ink);
		text-decoration: none;
	}

	.linked-note:hover {
		background: var(--nav-hover-bg);
	}

	.linked-note strong {
		font-size: var(--text-sm);
		font-weight: 560;
	}

	.scrim {
		position: fixed;
		inset: 0;
		background: rgb(0 0 0 / 0.4);
		z-index: 70;
	}

	/* The row, grown. Same ground as the page and a shadow rather than a border:
	   it is the list's own row lifted up, not a box put on top of it. */
	.card {
		position: relative;
		background: var(--surface-raised);
		border: 1px solid var(--line);
		border-radius: var(--radius-lg);
		box-shadow: var(--shadow-card);
		/* Scrolled into sight, it stops a little short of the edge. */
		scroll-margin-block: var(--s4);
		animation: unfold var(--medium) var(--ease-out);
	}

	@keyframes unfold {
		from {
			opacity: 0.4;
			transform: translateY(-3px);
		}
	}

	.drawer {
		position: fixed;
		inset: 0 0 0 auto;
		/* `100%` rather than `100vw`. For a fixed element a percentage resolves
		   against the initial containing block, which excludes the scrollbar gutter
		   — `100vw` does not, so the drawer was a few pixels wider than the page and
		   the whole document could be pushed sideways. */
		width: min(480px, 100%);
		max-width: 100%;
		z-index: 80;
		display: flex;
		flex-direction: column;
		background: var(--ground);
		border-left: 1px solid var(--line);
		box-shadow: var(--shadow-lg);
		animation: slide var(--medium) var(--ease-out);
	}

	@keyframes slide {
		from {
			transform: translateX(16px);
			opacity: 0;
		}
	}

	.close {
		position: absolute;
		top: 9px;
		right: var(--s3);
		z-index: 1;
		width: 28px;
		height: 28px;
		display: grid;
		place-items: center;
		border-radius: var(--radius);
		color: var(--ink-faint);
	}

	/* Clear of the notch: there is no bar above it to take that room. */
	.drawer .close {
		top: calc(var(--s3) + env(safe-area-inset-top));
	}

	.close:hover {
		color: var(--ink);
		background: var(--surface);
	}

	.close svg {
		width: 16px;
		height: 16px;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.75;
		stroke-linecap: round;
	}

	.scroll {
		flex: 1;
		min-width: 0;
		overflow-y: auto;
		/* Nothing inside may widen the drawer. A pasted URL in a comment or a long
		   unbroken word would otherwise stretch the flex column and take the page
		   with it. */
		overflow-x: hidden;
		overscroll-behavior: contain;
		padding: calc(var(--s4) + env(safe-area-inset-top)) var(--s4)
			max(var(--s8), env(safe-area-inset-bottom));
		display: flex;
		flex-direction: column;
		gap: var(--s2);
	}

	.card .scroll {
		padding: var(--s3) var(--s3) var(--s3) var(--s2);
		overflow: visible;
	}

	/* The box and the title sit exactly where the row had them, so opening moves
	   nothing the eye was resting on. */
	.head {
		display: flex;
		align-items: flex-start;
		gap: var(--s3);
		padding-right: var(--s6);
	}

	/* Everything else hangs from the title's left edge. */
	.rest {
		display: flex;
		flex-direction: column;
		gap: var(--s3);
		padding-left: calc(var(--check-size) + var(--s3));
		min-width: 0;
	}

	/* --- chips ------------------------------------------------------------------- */

	.tools {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--s1);
		margin-top: var(--s1);
	}

	.where {
		margin-left: auto;
		min-width: 0;
		display: flex;
	}

	.chip {
		position: relative;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		height: 28px;
		padding: 0 var(--s2);
		border-radius: var(--radius);
		background: var(--surface);
		color: var(--ink-muted);
		font-size: var(--text-sm);
		cursor: pointer;
	}

	.chip.bare {
		width: 30px;
		padding: 0;
		justify-content: center;
		background: none;
		color: var(--ink-faint);
	}

	.chip.bare:has(.said-text) {
		width: auto;
	}

	.chip:hover,
	.chip[aria-expanded='true'] {
		background: var(--nav-hover-bg);
		color: var(--ink);
	}

	.chip.late {
		color: var(--p1);
	}

	.chip svg {
		width: 16px;
		height: 16px;
		flex: none;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
	}

	.said-text {
		min-width: 0;
		max-width: 16rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.pick select {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		opacity: 0;
		cursor: pointer;
	}

	/* The ring goes on the chip, since what holds the focus cannot be seen. */
	.pick:has(select:focus-visible),
	.upload:has(input:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}

	.dot {
		width: 8px;
		height: 8px;
		border-radius: var(--radius-full);
		flex: none;
	}

	.panel {
		display: flex;
		flex-direction: column;
		gap: var(--s3);
		padding: var(--s3);
		border-radius: var(--radius);
		background: var(--surface);
	}

	.panel input {
		background: var(--ground);
	}

	/* Dato og tid på én linje: de er ét svar på ét spørgsmål, og tiden er den
	   smalle halvdel af det. */
	.due {
		display: flex;
		gap: var(--s2);
	}

	.due input[type='date'] {
		flex: 1;
		min-width: 0;
	}

	.due input[type='time'] {
		flex: none;
		width: 7.5rem;
	}

	.due input.dur {
		flex: none;
		width: 5rem;
	}

	.due input:disabled {
		opacity: 0.5;
	}

	.field {
		display: flex;
		flex-direction: column;
		gap: var(--s2);
	}

	label,
	.field-label {
		font-size: var(--text-xs);
		color: var(--ink-faint);
	}

	.snooze-row {
		display: flex;
		flex-wrap: wrap;
		gap: var(--s1);
		align-items: center;
	}
	.snooze-btn {
		width: auto;
		padding: var(--s1) var(--s2);
		font-size: var(--text-xs);
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		color: var(--ink);
		cursor: pointer;
	}
	.snooze-btn:hover {
		background: var(--surface-raised);
	}
	.snooze-custom {
		width: auto;
		flex: 1;
		min-width: 9rem;
	}
	.snoozed-now {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--s2);
		font-size: var(--text-sm);
		color: var(--ink-muted);
	}

	input,
	textarea,
	select {
		width: 100%;
		padding: var(--s2) var(--s3);
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius);
		font-size: var(--text-sm);
		outline: none;
		transition: border-color var(--fast) var(--ease);
	}

	input:focus,
	textarea:focus,
	select:focus {
		border-color: var(--accent);
	}

	textarea {
		resize: vertical;
		font-family: inherit;
		line-height: 1.5;
		/* En beskrivelse er tit et klippet stykke mail med en URL i. Et <textarea>
		   ombryder ved mellemrum, og en URL har ingen — så feltet rullede vandret,
		   og på en telefon stod teksten forskudt med venstre kant klippet af. Det
		   ser ikke ud som rulning; det ser ud som manglende bogstaver.

		   `break-word` og ikke `anywhere`: den første bryder kun et ord, der ikke kan
		   stå på en linje alene, mens den anden bryder ved først givne lejlighed og
		   delte "GarageRisteriet" midt i en stavelse. Se h1 på projektets side — den
		   lektion er betalt én gang. */
		overflow-wrap: break-word;
	}

	/* The title and the description do not look like fields, because in this state
	   they are the task — the caret is what says they can be written in. */
	.title,
	.description {
		padding: 0;
		background: transparent;
		border: 0;
		border-radius: 0;
		/* Højden sættes af `grow`, så håndtaget ville love noget, det ikke kan
		   holde: trækker man i det, retter det næste bogstav det tilbage. */
		resize: none;
		overflow: hidden;
	}

	.title {
		font-size: var(--text-base);
		font-weight: 560;
		line-height: 1.45;
	}

	.drawer .title {
		font-size: var(--text-lg);
	}

	.description {
		color: var(--ink-muted);
	}

	.description::placeholder {
		color: var(--ink-faint);
	}

	section {
		display: flex;
		flex-direction: column;
		gap: var(--s2);
	}

	.subtask,
	.file,
	.reminder {
		display: flex;
		align-items: center;
		gap: var(--s2);
		font-size: var(--text-sm);
	}

	.subtask-text {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}

	.subtask.done .subtask-text {
		color: var(--ink-faint);
		text-decoration: line-through;
	}

	.check {
		flex: none;
		width: 16px;
		height: 16px;
		border: 1.5px solid var(--check-line);
		border-radius: 4px;
		display: grid;
		place-items: center;
		transition:
			background var(--fast) var(--ease),
			border-color var(--fast) var(--ease);
	}

	.check.main {
		width: var(--check-size);
		height: var(--check-size);
		margin-top: 2px;
		border-radius: var(--radius-check);
	}

	.drawer .check.main {
		margin-top: 4px;
	}

	[data-priority='1'] .check.main {
		border-color: var(--p1);
	}

	.check:hover {
		border-color: var(--accent);
	}

	.check.checked {
		background: var(--accent);
		border-color: var(--accent);
	}

	.check svg {
		width: 11px;
		height: 11px;
		fill: none;
		stroke: var(--accent-ink);
		stroke-width: 3;
		opacity: 0;
		stroke-linecap: round;
		stroke-linejoin: round;
	}

	.check.checked svg {
		opacity: 1;
	}

	.file a,
	.inline-file {
		color: var(--accent);
		text-decoration: none;
		overflow-wrap: anywhere;
	}

	.file a:hover,
	.inline-file:hover {
		text-decoration: underline;
	}

	.file a {
		flex: 1;
		min-width: 0;
	}

	.size,
	.sent,
	.when {
		font-size: var(--text-xs);
		color: var(--ink-faint);
	}

	.reminder span:first-child {
		flex: 1;
	}

	.remove {
		flex: none;
		width: 20px;
		height: 20px;
		border-radius: var(--radius-sm);
		color: var(--ink-faint);
		line-height: 1;
	}

	.remove:hover {
		color: var(--danger);
		background: var(--danger-sunken);
	}

	/* Out of sight but still there to be tabbed to. */
	.upload input {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		opacity: 0;
		cursor: pointer;
	}

	form {
		display: flex;
		gap: var(--s2);
		align-items: flex-start;
		margin-top: var(--s1);
	}

	.add {
		flex: none;
		padding: var(--s2) var(--s3);
		background: var(--accent);
		color: var(--accent-ink);
		border-radius: var(--radius);
		font-size: var(--text-sm);
	}

	.add:disabled {
		opacity: 0.5;
	}

	.comment {
		display: flex;
		gap: var(--s2);
		align-items: flex-start;
		padding: var(--s2) 0;
	}

	.avatar {
		width: 22px;
		height: 22px;
		border-radius: var(--radius-full);
		display: grid;
		place-items: center;
		font-size: var(--text-xs);
		font-weight: 560;
		color: #fff;
		flex: none;
	}

	.said {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.who {
		font-size: var(--text-xs);
		color: var(--ink-muted);
		display: flex;
		gap: var(--s2);
	}

	.said p {
		margin: 0;
		font-size: var(--text-sm);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}

	@media (max-width: 560px) {
		/* Full width, stated as four insets rather than a width: the box is then
		   defined by the viewport's edges and cannot be a rounding error wider than
		   the thing it is pinned to. */
		.drawer {
			inset: 0;
			width: auto;
			border-left: 0;
		}

		/* Fingers, and a row of icons that no longer has a list beside it. */
		.chip {
			height: 36px;
		}

		.chip.bare {
			width: 38px;
		}

		.where {
			margin-left: 0;
		}

		.due {
			flex-wrap: wrap;
		}

		.due input[type='date'] {
			flex: 1 1 100%;
		}
	}
</style>
