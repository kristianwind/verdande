<script>
	/**
	 * Notes.
	 *
	 * A list on the left, the note itself on the right. Not a grid of cards: a note
	 * is read by its first line far more often than by its whole self, and a list
	 * shows twenty of those where a grid shows six.
	 *
	 * Markdown in a plain textarea for now. The live preview — where the marks show
	 * only in the line the cursor is in — is the next piece and the expensive one;
	 * this is the shape it will sit inside, and everything else is already true
	 * without it.
	 */
	import { api, humanMessage } from '$lib/api.js';
	import { connectivity } from '$lib/connectivity.svelte.js';
	import { app } from '$lib/stores.svelte.js';
	import { page } from '$app/stores';
	import { tick, onMount, untrack } from 'svelte';
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { t, tag } from '$lib/i18n.svelte.js';
	import { NOTE, startDrag } from '$lib/dnd.js';
	import { colorVar } from '$lib/colors.js';
	import NoteEditor from '$lib/components/NoteEditor.svelte';
	import AISuggestions from '$lib/components/AISuggestions.svelte';

	let notes = $state([]);

	/**
	 * Rækkefølgen, og hvorfor den kan vælges.
	 *
	 * Serveren svarer i én rækkefølge — senest rørt øverst — og det er den rigtige,
	 * når man arbejder: den note, man var i gang med, er den, man skal tilbage til.
	 * Den er også den eneste, der ikke kan svare på "hvad skrev jeg dengang".
	 * Tolv hundrede noter flyttet ind fra et andet program er et arkiv, og et arkiv
	 * læses efter, hvornår noget blev skrevet, og efter navn.
	 *
	 * Sorteret her frem for i en forespørgsel: hele listen er allerede hentet, den
	 * fylder ingenting, og et valg, der ikke koster et kald, kan skiftes så hurtigt
	 * som man kan ombestemme sig.
	 */
	const ORDERS = [
		{ key: 'updated', label: 'notes.sortUpdated' },
		{ key: 'created', label: 'notes.sortCreated' },
		{ key: 'title', label: 'notes.sortTitle' }
	];

	let order = $state('updated');

	$effect(() => {
		const saved = localStorage.getItem('notes.order');
		if (saved && ORDERS.some((o) => o.key === saved)) order = saved;
	});

	function setOrder(next) {
		order = next;
		localStorage.setItem('notes.order', next);
	}

	// Favoritter står øverst uanset rækkefølge. Det er hele meningen med at gøre en
	// note til favorit, og en sortering, der blandede dem ind igen, ville tage den.
	let ordered = $derived.by(() => {
		// En søgning har allerede en rækkefølge, og den er bedre end nogen af de
		// tre herunder: serveren har sorteret efter hvor godt hver note matchede.
		// Sorterede vi den om efter dato, ville vi kaste netop det væk, der gør en
		// søgning i tolv hundrede noter brugbar.
		if (query.trim()) return notes;
		return sortedByChoice();
	});

	const sortedByChoice = () =>
		[...notes].sort((a, b) => {
			if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
			if (order === 'title') {
				return (a.title || '').localeCompare(b.title || '', 'da', { sensitivity: 'base' });
			}
			const field = order === 'created' ? 'created_at' : 'updated_at';
			return new Date(b[field]).getTime() - new Date(a[field]).getTime();
		});

	// --- listen i grupper ----------------------------------------------------------
	//
	// Én linje pr. note: hvad den hedder, og hvornår. Begyndelsen af teksten stod der
	// også, og den gjorde listen dobbelt så lang uden at gøre det lettere at finde noget
	// i den. Den viste desuden adgangskoder og numre til alle, der så med på skærmen.
	//
	// Det nyeste står åbent. Resten er foldet sammen, en linje pr. måned og derefter pr.
	// år, så hele arkivet kan ses på én gang.

	/** Grupper, der ellers står åbne, og som er foldet sammen. Kun i denne session: en
	 *  liste, der åbner uden sine nyeste noter, ser tom ud. */
	let folded = $state(new Set());

	/** Ældre grupper, der er foldet ud. Det huskes, på den her enhed. */
	const OPENED = 'notes.opened';
	let opened = $state(new Set());
	$effect(() => {
		try {
			opened = new Set(JSON.parse(localStorage.getItem(OPENED) ?? '[]'));
		} catch {
			// Noget andet har skrevet i den. Så begynder den forfra.
		}
	});

	const isOpen = (group) => (group.old ? opened.has(group.key) : !folded.has(group.key));

	/** Den åbne note vises, også når dens gruppe er foldet sammen: man skal altid kunne
	 *  se, hvor man er. */
	const shownIn = (group) =>
		isOpen(group) ? group.notes : group.notes.filter((n) => n.id === selectedId);

	function toggleGroup(group) {
		const next = new Set(group.old ? opened : folded);
		next.has(group.key) ? next.delete(group.key) : next.add(group.key);
		if (!group.old) {
			folded = next;
			return;
		}
		opened = next;
		localStorage.setItem(OPENED, JSON.stringify([...next]));
	}

	/**
	 * Hvilken dato en gruppe måles på: den, der er sorteret efter.
	 *
	 * Ellers ville listen stå i én rækkefølge og være grupperet efter en anden, og
	 * så er overskrifterne løgn — en note ville stå under "August" mellem to fra
	 * juli, fordi den var *rørt* i august og *oprettet* i juli.
	 */
	const groupDate = (note) => (order === 'created' ? note.created_at : note.updated_at);

	/** Så mange noter står altid åbne, også når der ikke er skrevet i en uge. */
	const RECENT = 5;

	/**
	 * Hvilken gruppe en note hører til, som nummer `index` i rækkefølgen.
	 *
	 * Den seneste uge samlet, de seneste tre måneder hver for sig, resten af det år og
	 * derefter ét år ad gangen. Nøglen og etiketten er to ting: etiketten er sproget, og
	 * nøglen afgør, om to noter hører sammen.
	 */
	function bucketOf(note, index) {
		if (order === 'title') {
			// Sorteret på navn er der ingen dato at gruppere på, så det bliver forbogstavet.
			const first = (note.title || '').trim().charAt(0).toUpperCase();
			const letter = /\p{L}|\p{N}/u.test(first) ? first : '#';
			return { key: 'a-' + letter, label: letter };
		}

		const at = new Date(groupDate(note));
		const known = !Number.isNaN(at.getTime());
		const now = new Date();
		const weekAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
		if (index < RECENT || (known && at >= weekAgo)) {
			return { key: 'seneste', label: t('notes.groupRecent') };
		}
		if (!known) return { key: 'ukendt', label: t('notes.groupUnknown'), old: true };

		const year = at.getFullYear();
		const monthsFrom = new Date(now.getFullYear(), now.getMonth() - 2, 1);
		if (at >= monthsFrom) {
			// Intl giver "august 2026" på dansk, og en overskrift begynder med stort.
			const month = at.toLocaleDateString(tag(), { month: 'long', year: 'numeric' });
			const label = month.charAt(0).toUpperCase() + month.slice(1);
			return { key: `m-${year}-${at.getMonth()}`, label, old: true };
		}
		// Står nogle af årets måneder for sig, er det her kun resten af det.
		const label =
			year === monthsFrom.getFullYear() ? t('notes.groupEarlier', { year }) : String(year);
		return { key: `y-${year}`, label, old: true };
	}

	/**
	 * Listen, delt op.
	 *
	 * En søgning grupperes ikke: serveren har sorteret efter hvor godt hver note
	 * matchede, og at dele det op i måneder ville stille rækkefølgen om efter noget,
	 * der ikke er svaret på det, der blev spurgt om.
	 */
	let groups = $derived.by(() => {
		if (query.trim()) return [{ key: 'fundet', label: '', notes: ordered, plain: true }];

		const out = [];

		// Andres noter først, samlet. Som Favoritter-gruppen vises den kun, når der
		// er noget i den — har man ingen delte noter, findes overskriften ikke og
		// tager ingen plads. En delt note bor kun her, ikke også nede i en tidsbunke.
		const sharedWithMe = ordered.filter((n) => n.shared_with_me);
		if (sharedWithMe.length) {
			out.push({
				key: 'delt-med-mig',
				label: t('notes.groupSharedWithMe'),
				notes: sharedWithMe,
				people: true
			});
		}

		const favourites = ordered.filter((n) => n.pinned && !n.shared_with_me);
		if (favourites.length) {
			out.push({ key: 'favoritter', label: t('notes.groupFavourites'), notes: favourites, star: true });
		}

		let current = null;
		ordered
			.filter((n) => !n.pinned && !n.shared_with_me)
			.forEach((note, index) => {
				const bucket = bucketOf(note, index);
				if (current?.key !== bucket.key) {
					current = { ...bucket, notes: [] };
					out.push(current);
				}
				current.notes.push(note);
			});
		return out;
	});

	/** Projektets egen farve, som i sidebjælken. */
	const projectColour = (id) => colorVar(app.projects.find((p) => p.id === id)?.color);
	let selected = $state(null);
	// Hvilken række der er valgt. Se open(): editoren venter på hele noten.
	let selectedId = $state(null);

	// Deling af den åbne note med enkeltpersoner. Kun ejeren ser panelet, så det
	// hentes kun for en note, man selv har lavet.
	let shares = $state([]);
	let shareCandidates = $state([]);
	// De noter, denne note tager med sig, når den deles. Ejeren skal kunne se dem:
	// en deling, der stille tager tre noter mere med, er rigtig og alligevel ikke
	// til at overskue.
	let shareFollows = $state([]);
	let sharePick = $state('');
	let shareRole = $state('viewer');
	let shareBusy = $state(false);
	// De inviterede: delinger, der venter på, at der bliver oprettet en konto.
	// De står i panelet ved siden af dem, der er kommet — ellers er en invitation
	// sendt i går usynlig, og så sender man den igen.
	let shareInvites = $state([]);
	let shareEmail = $state('');
	// Linket vises kun, når instansen ikke kan sende post. Så er det den eneste vej
	// frem, og det skal kunne kopieres frem for at forsvinde.
	let shareInviteLink = $state('');
	// Opgaver, der ligger i notens tekst. Lukket, indtil nogen spørger: det koster
	// et kald til en model, og de fleste noter er ikke referater.
	let showActions = $state(false);
	const ownsSelected = $derived(!!selected && selected.created_by === app.user?.id);
	// Id'et for sig: noten skiftes ud ved hver gemning, også når en anden har skrevet i
	// den, og det skal ikke nulstille det panel, man står i.
	const openId = $derived(selected?.id);

	// Dem, et `@` kan betyde i den åbne note.
	//
	// I ejerens note er det dem, noten kan deles med, plus dem den allerede er delt
	// med: en omtale af en, der læser med i forvejen, er en almindelig ting at
	// skrive, og den giver dem besked selv om den ikke giver dem adgang.
	//
	// I en andens note er det dem, man deler projekter med. En medredaktørs omtale
	// deler ikke noget — kun ejeren deler — så listen behøver ikke være instansens,
	// og skal heller ikke være det.
	const mentionable = $derived(
		ownsSelected
			? [...shareCandidates, ...shares.map((sh) => sh.user)]
			: app.people.filter((p) => p.id !== app.user?.id)
	);

	// The whole of sharing — a project and named people — lives in a popover behind
	// one button, so the note's footer stays a status and three buttons rather than
	// a row that runs off its own width.
	let shareOpen = $state(false);
	let shareWrap = $state(null);
	// Closing on a switch of note, and only then: the panel belongs to the note it
	// was opened on. Tracked by id rather than by the object, so a save that returns
	// a fresh copy of the same note does not slam the panel shut mid-use.
	let sharePanelFor = $state(null);
	$effect(() => {
		const id = selected?.id ?? null;
		if (id !== sharePanelFor) {
			shareOpen = false;
			sharePanelFor = id;
		}
	});
	function onShareOutside(event) {
		if (shareOpen && shareWrap && !shareWrap.contains(event.target)) shareOpen = false;
	}

	$effect(() => {
		const id = openId;
		// Nulstil ved hvert skift, så den forrige notes folk — og den forrige notes
		// forslag — ikke står et øjeblik under den nye.
		showActions = false;
		shares = [];
		shareCandidates = [];
		shareFollows = [];
		shareInvites = [];
		shareEmail = '';
		shareInviteLink = '';
		sharePick = '';
		if (!id || !ownsSelected) return;
		let alive = true;
		api
			.noteShares(id)
			.then((r) => {
				if (!alive || selected?.id !== id) return;
				shares = r.shares ?? [];
				shareCandidates = r.candidates ?? [];
				shareFollows = r.follows ?? [];
				shareInvites = r.invites ?? [];
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	});

	const byName = (a, b) => (a.name ?? '').localeCompare(b.name ?? '');

	async function addShare() {
		if (!selected || !sharePick || shareBusy) return;
		const person = shareCandidates.find((p) => p.id === sharePick);
		shareBusy = true;
		try {
			const r = await api.shareNote(selected.id, sharePick, shareRole);
			shares = [...shares, { user: person, role: shareRole }].sort((a, b) => byName(a.user, b.user));
			shareCandidates = shareCandidates.filter((p) => p.id !== sharePick);
			shareFollows = r?.follows ?? shareFollows;
			// Sagt frem for stiltiende. Delingen tog flere noter med, og den, der
			// delte, skal vide hvor mange, uden at skulle læse panelet efter.
			app.toast(
				shareFollows.length
					? t('notes.sharedWithFollowers', {
							name: person?.name ?? '',
							count: String(shareFollows.length)
						})
					: t('notes.sharedToast', { name: person?.name ?? '' })
			);
			sharePick = '';
		} catch (e) {
			app.toast(humanMessage(e));
		} finally {
			shareBusy = false;
		}
	}

	/**
	 * Deling med en adresse frem for et navn i listen.
	 *
	 * Ét felt til begge udfald. Man skriver adressen på den, der skal læse med, og
	 * det er serveren, der ved, om der er en konto bag: er der det, bliver det en
	 * deling med det samme, og ellers en invitation, der bliver til en deling, når
	 * kontoen oprettes. At skulle vide det på forhånd — og vælge det rigtige felt —
	 * er at skulle vide noget om instansens brugerliste for at dele en note.
	 */
	async function inviteByEmail() {
		if (!selected || !shareEmail.trim() || shareBusy) return;
		shareBusy = true;
		shareInviteLink = '';
		try {
			const r = await api.shareNoteByEmail(selected.id, shareEmail.trim(), shareRole);
			if (r?.invited) {
				shareInvites = [...shareInvites, r.invited];
				// Kan instansen ikke sende post, er linket det eneste, der findes:
				// vist frem for slugt, så det kan gives videre ad anden vej.
				if (!r.emailed && r.link) shareInviteLink = r.link;
				app.toast(t('notes.invited', { email: r.invited.email }));
			} else if (r?.user) {
				shares = [...shares, { user: r.user, role: r.role ?? shareRole }].sort((a, b) =>
					byName(a.user, b.user)
				);
				shareCandidates = shareCandidates.filter((p) => p.id !== r.user.id);
				shareFollows = r?.follows ?? shareFollows;
				app.toast(t('notes.sharedToast', { name: r.user.name ?? '' }));
			}
			shareEmail = '';
		} catch (e) {
			app.toast(humanMessage(e));
		} finally {
			shareBusy = false;
		}
	}

	async function revokeInvite(inviteId, email) {
		try {
			await api.revokeNoteInvite(selected.id, inviteId);
			shareInvites = shareInvites.filter((i) => i.id !== inviteId);
			shareInviteLink = '';
			app.toast(t('notes.inviteRevoked', { email }));
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	async function changeShareRole(userId, role) {
		try {
			await api.shareNote(selected.id, userId, role);
			shares = shares.map((s) => (s.user.id === userId ? { ...s, role } : s));
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	async function removeShare(userId) {
		const person = shares.find((s) => s.user.id === userId)?.user;
		try {
			await api.unshareNote(selected.id, userId);
			shares = shares.filter((s) => s.user.id !== userId);
			if (person) shareCandidates = [...shareCandidates, person].sort(byName);
			app.toast(t('notes.unsharedPerson', { name: person?.name ?? '' }));
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	/**
	 * Flere ad gangen.
	 *
	 * Et sæt frem for et flag på noten, fordi markeringen hører til skærmen og ikke
	 * til noten: den forsvinder, når man går et andet sted hen, og den skal ikke
	 * gemmes nogen steder.
	 *
	 * `anchor` er den, et skift-klik måler fra. Uden den ville et interval skulle
	 * gættes ud fra "den valgte", og den flytter sig, hver gang man klikker.
	 */
	let picked = $state(new Set());
	let anchor = $state(null);
	let showArchive = $state(false);

	function rowClick(event, note) {
		const many = event.metaKey || event.ctrlKey;
		const range = event.shiftKey;

		if (!many && !range) {
			if (tappedTwice(event, note)) return showInWindow(note);
			// Det andet klik i et dobbeltklik: noten er allerede åbnet af det første.
			if (event.detail > 1 && selectedId === note.id) return;
			picked = new Set();
			anchor = note.id;
			open(note);
			return;
		}

		const next = new Set(picked);
		if (range && anchor) {
			// Fra ankeret til her, som listen står på skærmen. En note i en gruppe, der er
			// foldet sammen, kommer ikke med: det, man ikke kan se, skal ikke slettes.
			const ids = groups.flatMap(shownIn).map((n) => n.id);
			const from = ids.indexOf(anchor);
			const to = ids.indexOf(note.id);
			if (from !== -1 && to !== -1) {
				for (const id of ids.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(id);
			}
		} else {
			// Den, der lige er åbnet, hører med i markeringen: ellers ville et
			// ⌘-klik nummer to markere to noter og glemme den, man stod på.
			if (!next.size && selectedId) next.add(selectedId);
			next.has(note.id) ? next.delete(note.id) : next.add(note.id);
			anchor = note.id;
		}
		picked = next;
	}

	// --- noten i et vindue ---------------------------------------------------------------
	//
	// Et dobbeltklik løfter noten ud af siden og op i et vindue midt i appen. Det er den
	// samme rude, der flytter sig, og ikke en editor mere: markøren, fortryd og det, der
	// ikke er gemt endnu, følger derfor med begge veje.

	let windowed = $state(false);
	let editorPane = $state(null);
	const inWindow = $derived(windowed && !!selectedId);

	// Slettet, arkiveret eller lukket: den næste note begynder i ruden igen.
	$effect(() => {
		if (!selectedId) windowed = false;
	});

	/** Ikke på en telefon, heller ikke når den ligger ned: der fylder noten hele skærmen. */
	const roomForWindow = () =>
		window.matchMedia('(min-width: 701px)').matches &&
		!window.matchMedia('(pointer: coarse) and (max-height: 500px)').matches;

	/**
	 * To tryk med en finger eller en pen på samme note lige efter hinanden.
	 *
	 * På en skærm, man rører ved, kan man ikke regne med `dblclick`, så her måles tiden
	 * imellem trykkene. Musen har sit eget dobbeltklik, og et klik fra tastaturet har
	 * `detail` 0: ellers åbnede en Enter, der holdes nede, vinduet.
	 */
	let pressedWith = 'mouse';
	let lastTap = { id: null, at: 0 };
	function tappedTwice(event, note) {
		const tap = event.detail > 0 && pressedWith !== 'mouse';
		const twice = tap && lastTap.id === note.id && event.timeStamp - lastTap.at < 450;
		lastTap = tap && !twice ? { id: note.id, at: event.timeStamp } : { id: null, at: 0 };
		return twice && selectedId === note.id;
	}

	function rowDoubleClick(event, note) {
		if (event.metaKey || event.ctrlKey || event.shiftKey) return;
		showInWindow(note);
	}

	async function showInWindow(note) {
		if (selectedId !== note.id || !roomForWindow()) return;
		windowed = true;
		await tick();
		editorPane?.focus();
	}

	async function closeWindow() {
		windowed = false;
		await tick();
		document.querySelector('.notes .row.on')?.focus({ preventScroll: true });
	}

	/** Escape lukker det øverste. Forslagslisten, delingen, et billede og en opgave ligger
	 *  over vinduet og tager den først. */
	function onEscape(event) {
		if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
		if (shareOpen) {
			shareOpen = false;
			return;
		}
		if (!inWindow || app.detailId) return;
		if (event.target === document.body || editorPane?.contains(event.target)) closeWindow();
	}

	/** Arkivér, tag frem igen, eller slet — for det, der er markeret. */
	async function bulk(change) {
		const ids = [...picked];
		if (!ids.length) return;
		if (change.delete && !confirm(t('notes.deleteMany', { count: ids.length }))) return;
		try {
			if (change.delete) for (const id of ids) removed.add(id);
			await api.noteBulk({ ids, ...change });
			picked = new Set();
			if (ids.includes(selectedId)) open(null);
			await load(query);
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	/** Én note lagt væk, uden at markere den først. */
	async function archiveOne(note) {
		try {
			await api.noteBulk({ ids: [note.id], archived: !note.archived_at });
			if (selectedId === note.id) open(null);
			await load(query);
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}
	let query = $state('');

	/**
	 * Det, der står i feltet, og det, der er søgt efter.
	 *
	 * To ting, fordi de ikke er den samme: `draftQuery` opdateres ved hvert
	 * tastetryk,
	 * så feltet føles som et felt, og `query` halter en kvart sekund bagefter, fordi
	 * det er den, der koster en forespørgsel. Uden det sendte "kaffe" fem søgninger
	 * gennem tolv hundrede noter, hvoraf de fire var forældede, inden de kom
	 * tilbage — og svarene kunne lande i den forkerte rækkefølge.
	 */
	let draftQuery = $state('');
	let typing = $state(false);
	let searchTimer;

	function search(next) {
		draftQuery = next;
		typing = next.trim() !== '' && next !== query;
		clearTimeout(searchTimer);
		searchTimer = setTimeout(() => {
			query = draftQuery;
			typing = false;
		}, 250);
	}
	let status = $state('loading');
	let saving = $state(false);

	// The text being edited, kept apart from the note it came from so a save that
	// arrives late cannot overwrite what has been typed since.
	let draft = $state('');
	let timer;

	/** Skrevet og ikke gemt endnu. */
	let unsaved = $state(false);

	/** Editoren, til at lægge en ny udgave ind i, når en anden har skrevet. */
	let pane = $state();

	/**
	 * Den åbne note, som gemningen ser den: `text` er det, der står i editoren, og
	 * `base` den udgave, det blev skrevet ud fra.
	 *
	 * Serveren får begge og kan derfor se, hvad der er skrevet *her*, og lægge det ind
	 * i det, en anden har gemt imens. Et objekt for sig og ikke felter på siden, fordi
	 * en gemning kan være undervejs, efter der er skiftet note.
	 */
	let session = null;

	/** Hvem den her fane er. Kommer igen i `note.changed`, så den kan kende sit eget. */
	const client = Math.random().toString(36).slice(2);

	/** Noter, der er slettet herfra. Det skal der ikke komme besked om. */
	const removed = new Set();
	/**
	 * Den åbne note kom fra kopien på enheden.
	 *
	 * Så kan den være ændret siden, et andet sted, og den kan ikke skrives i, før den
	 * er hentet igen: en gemning sender hele noten, og den ville lægge gårsdagens
	 * tekst oven på den nye.
	 */
	let fromCopy = $state(false);

	/** Uden net kan en note læses. Det, der allerede er skrevet i den, bliver stående
	 *  og gemmes, når serveren er tilbage. */
	let readonly = $derived(
		fromCopy || !!selected?.read_only || (connectivity.out && !unsaved)
	);

	$effect(() => {
		showArchive;
		connectivity.restored; // Hentet igen, når serveren er tilbage.
		load(query);
	});

	$effect(() => {
		if (connectivity.restored) untrack(catchUp);
	});

	/** Serveren er tilbage: gem det, der venter, eller hent den note, der er åben. */
	const catchUp = () => (unsaved ? save() : refresh());

	// --- det, andre skriver -----------------------------------------------------------

	/** Der er en nyere udgave, som ikke er hentet, fordi der blev gemt imens. */
	let stale = false;
	let later;

	/**
	 * Henter den åbne note igen og viser den, uden at flytte den, der sidder i den.
	 *
	 * Er der skrevet noget herfra, som ikke er gemt, ventes der: gemningen lægger de to
	 * sammen, og svaret på den er den nye udgave.
	 */
	async function refresh() {
		clearTimeout(later);
		const s = session;
		if (!s) return;
		if (unsaved || saving) {
			stale = true;
			return;
		}
		stale = false;
		try {
			const full = await api.note(s.id);
			// Kopien på enheden kan svare, når serveren ikke gør. Den ved ikke noget nyt.
			if (s !== session || connectivity.status !== 'online') return;
			if (unsaved || saving) stale = true;
			else show(s, full);
		} catch (e) {
			// Slettet eller ikke delt længere.
			if (e?.status === 404) gone(s.id);
		}
	}

	/** Lægger en udgave fra serveren ind i den åbne note. */
	function show(s, full) {
		const body = full.body ?? '';
		if (body !== s.text && pane && !pane.revise(body)) {
			// Midt i et tegn. Prøvet igen om lidt.
			later = setTimeout(refresh, 700);
			return;
		}
		s.base = s.text = draft = body;
		selected = full;
		fromCopy = false;
		inList(full);
	}

	/**
	 * Lægger noten ind i sin række. Svarer nej, når den ikke står på listen.
	 *
	 * Rækken har uddraget og aldrig kroppen: en krop, der blev liggende dér, ville blive
	 * åbnet næste gang i stedet for at blive hentet, og så er den gammel.
	 */
	function inList(full) {
		if (!notes.some((n) => n.id === full.id)) return false;
		const { body, links, ...rest } = full;
		notes = notes
			.map((n) =>
				n.id === full.id
					? // Nævnt hver for sig, fordi de er udeladt, når de er tomme.
						{ ...n, project_id: undefined, archived_at: undefined, ...rest, body: '', preview: body ?? '' }
					: n
			)
			.filter((n) => query || n.id !== full.id || !n.archived_at === !showArchive);
		return true;
	}

	function gone(id) {
		notes = notes.filter((n) => n.id !== id);
		if (selectedId !== id) return;
		unsaved = false;
		open(null);
		if (!removed.has(id)) app.toast(t('notes.gone'));
	}

	onMount(() => {
		let reload;
		const listAgain = () => {
			clearTimeout(reload);
			reload = setTimeout(() => load(query, { stay: true }), 300);
		};
		const off = app.onNote(async (change) => {
			// Der har ikke været nogen til at høre efter et stykke tid.
			if (!change) {
				listAgain();
				refresh();
				return;
			}
			if (change.client === client) return;
			if (change.id === session?.id) return refresh();
			try {
				const full = await api.note(change.id);
				if (connectivity.status === 'online' && !inList(full)) listAgain();
			} catch (e) {
				if (e?.status === 404) gone(change.id);
			}
		});
		// Tilbage til fanen eller appen. Er forbindelsen gået i stå imens, er det her, man
		// ser det, og ét opslag er billigere end at tage fejl.
		const back = () => document.visibilityState === 'visible' && refresh();
		document.addEventListener('visibilitychange', back);
		return () => {
			off();
			clearTimeout(reload);
			clearTimeout(later);
			document.removeEventListener('visibilitychange', back);
		};
	});

	/** Må noten forlades? Spurgt, når det sidste i den ikke kan gemmes herfra. */
	const mayLeave = () =>
		!unsaved || connectivity.status === 'online' || confirm(t('net.unsavedNote'));

	beforeNavigate((nav) => {
		if (nav.type === 'leave') {
			// Browserens egen advarsel: siden lukkes, og her kan der ikke spørges.
			if (unsaved && connectivity.status !== 'online') nav.cancel();
		} else if (!mayLeave()) nav.cancel();
		else if (unsaved && connectivity.status === 'online') save();
	});

	/**
	 * En søgning, man kommer med.
	 *
	 * ⌘K sender `?note=…&q=…`, så listen ved siden af den åbne note er de andre
	 * træffere frem for den almindelige liste.
	 *
	 * Læst, aldrig skrevet. Den første udgave skrev også søgningen tilbage i
	 * adressen ved hvert tastetryk, så den kunne gemmes og deles — og det kostede
	 * bogstaver. `replaceState` opdaterer `$page.url` et øjeblik efter, den kaldes,
	 * så to hurtige tastetryk gav en effekt, der læste den *forrige* adresse, fandt
	 * den uenig med det skrevne, og skrev den gamle værdi tilbage i feltet. Man
	 * skrev "verd", og der stod "nde". Målt på en skærmoptagelse, ikke gættet.
	 *
	 * En markør, der skal holde to retninger enige, er en markør, der taber
	 * kapløbet et sted. Adressen skrives derfor kun af navigation, og det her er
	 * den eneste, der læser den.
	 */
	let cameWith = $state(null);

	$effect(() => {
		const inURL = $page.url.searchParams.get('q') ?? '';
		if (inURL === untrack(() => cameWith)) return;
		cameWith = inURL;
		draftQuery = inURL;
		query = inURL;
	});

	/**
	 * En note, man kommer MED — en besked fra klokken, et link fra en opgave, en
	 * træffer i ⌘K. Den åbnes, så man ikke bliver sat af på en liste og skal finde
	 * den igen.
	 *
	 * Bundet til selve navigationen og ikke til adressens indhold, og det er hele
	 * pointen. Siden skriver aldrig adressen — det blev fjernet, fordi det kostede
	 * bogstaver ud af søgefeltet — så `?note=` bliver stående på den, man kom med,
	 * uanset hvad man klikker bagefter. En effekt, der læste den igen, hver gang
	 * noget ændrede sig, så derfor `selectedId` uenig med adressen og åbnede den
	 * gamle igen: man kunne søge og ikke vælge, for hvert klik på en anden række
	 * sprang tilbage til den første.
	 *
	 * En adresse, der ikke følger med, er ikke en tilstand at holde sig enig med.
	 * Den er en besked, der kommer én gang — så den læses ved ankomsten frem for
	 * ved hver ændring.
	 */
	function openFromURL(url) {
		const id = url?.searchParams.get('note');
		if (!id || id === selectedId) return;
		const found = notes.find((n) => n.id === id);
		if (found) open(found);
		else api.note(id).then(open).catch(() => {});
	}

	// To veje ind, fordi der er to måder at ankomme på, og hver af dem er blind for
	// den anden.
	//
	// `afterNavigate` alene rækker ikke: layoutet tegner ingenting, mens kontoen
	// hentes, så den her side bliver monteret EFTER den første navigation er forbi.
	// En lytter, der registreres der, hører den aldrig — `/noter?note=<id>` tastet
	// eller fulgt udefra åbnede så ingenting.
	//
	// Og `onMount` alene rækker heller ikke: går man til en anden note inde i
	// programmet, monteres siden ikke om.
	onMount(() => openFromURL($page.url));
	afterNavigate((nav) => openFromURL(nav?.to?.url ?? $page.url));

	/**
	 * Hvilken hentning der gælder.
	 *
	 * To søgninger kan være undervejs på én gang, og den langsomste kan lande
	 * sidst. Uden det her betød det, at listen viste svaret på et spørgsmål, der
	 * ikke længere blev stillet — på optagelsen stod resultaterne for "verdande" i
	 * listen, efter feltet var tømt. Pausen på 250 ms gjorde det sjældnere og kunne
	 * ikke gøre det umuligt.
	 */
	let newest = 0;

	/** `stay`: hentet igen af sig selv, så den åbne note skal ikke skiftes ud. */
	async function load(q, { stay = false } = {}) {
		const mine = ++newest;
		try {
			const params = q ? { q } : showArchive ? { archived: '1' } : {};
			const got = (await api.notes(params)).notes ?? [];
			// Et svar, der er blevet overhalet, kastes væk. Det er ikke forkert —
			// det er bare ikke længere svaret på det, der blev spurgt om.
			if (mine !== newest) return;
			notes = got;
			status = 'ready';
			if (!stay && selectedId && !notes.some((n) => n.id === selectedId)) open(notes[0] ?? null);
		} catch (e) {
			if (mine !== newest) return;
			status = 'failed';
			app.toast(humanMessage(e));
		}
	}

	/**
	 * Åbner en note — og henter den hel først, hvis listen kun har uddraget.
	 *
	 * Listen bærer `preview` og en tom `body`, så en liste på tolv hundrede noter
	 * ikke er tolv hundrede hele noter. Editoren må aldrig få det uddrag: den ville
	 * gemme det efter sin pause, og noten ville være skåret ned til sit eget uddrag
	 * af ingenting andet end at være blevet kigget på.
	 *
	 * Derfor hentes den hele her. Rækken vises med det samme, så det ikke føles som
	 * at vente; teksten kommer, når den er der.
	 */
	/**
	 * `whole` siger, at noten allerede er hel, og at der ikke skal hentes.
	 *
	 * En tom krop bruges ellers som tegn på, at det her er en listerække — serveren
	 * tømmer `body` på dem med vilje. Men en *nyoprettet* note er også tom, og den
	 * er hel. Uden det her blev den lukket ud som en halv note: editoren blev pillet
	 * af skærmen, noten hentet igen, og editoren sat op på ny. I det hul står
	 * `selected` som null, og `save()` går tavst tilbage uden at gemme — så tekst
	 * skrevet der forsvandt sporløst.
	 */
	async function open(note, { whole = false } = {}) {
		if (!mayLeave()) return;
		// Det sidste, der er skrevet, skal med, også når der skiftes, før pausen er gået.
		if (unsaved && connectivity.status === 'online') save();
		clearTimeout(timer);
		unsaved = false;
		fromCopy = false;
		stale = false;
		session = null;
		if (!note) {
			selectedId = null;
			selected = null;
			draft = '';
			return;
		}

		// Rækken fremhæves med det samme; editoren får først noten, når den er hel.
		//
		// De to er skilt ad, fordi editoren indlæser sin tekst, når notens *id*
		// skifter — og hvis den fik uddraget først og hele noten bagefter, ville
		// id'et være det samme begge gange, så den anden aldrig blev vist. Man ville
		// sidde med en tom note, der lige havde haft en titel.
		selectedId = note.id;
		if (whole || note.body) {
			begin(note);
			return;
		}
		selected = null;

		try {
			// Er den samme note ved at blive gemt, skal det være den gemte, der kommer.
			await underway.get(note.id);
			const full = await api.note(note.id);
			// Kun hvis den stadig er den, der er valgt: skifter man note, mens
			// hentningen er undervejs, må den forrige ikke lande oven i den nye.
			if (selectedId !== note.id) return;
			fromCopy = connectivity.status === 'lost';
			begin(full);
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	function begin(note) {
		const text = note.body ?? '';
		session = { id: note.id, base: text, text };
		draft = text;
		selected = note;
	}

	/** Hvornår, så kort som det kan siges: klokken, i går, ugedagen og ellers datoen. */
	function when(iso, group) {
		if (!iso) return '';
		const at = new Date(iso);
		const now = new Date();
		const day = (back) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
		if (at.toDateString() === now.toDateString()) {
			return at.toLocaleTimeString(tag(), { hour: '2-digit', minute: '2-digit' });
		}
		if (at.toDateString() === day(1).toDateString()) return t('notes.yesterday');
		if (at >= day(6) && at < now) return at.toLocaleDateString(tag(), { weekday: 'short' });

		return at.toLocaleDateString(tag(), {
			day: 'numeric',
			month: 'short',
			// Gruppen siger allerede året.
			...(group.old || at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' })
		});
	}

	/** Hvilken dato rækken viser: den, der sorteres efter. */
	const shownDate = (note) => (order === 'created' ? note.created_at : note.updated_at);

	/** Begge datoer, til den, der holder musen stille. */
	const stamp = (note) =>
		`${t('notes.sortCreated')}: ${new Date(note.created_at).toLocaleString(tag())}\n` +
		`${t('notes.sortUpdated')}: ${new Date(note.updated_at).toLocaleString(tag())}`;

	function projectName(id) {
		return app.projects.find((p) => p.id === id)?.name ?? '';
	}

	// Trukket ind på et projekt i sidebjælken. Nyttelasten er notens id; sidebjælken
	// kender allerede formen fra opgaver.
	let dragging = $state(null);

	function onDragStart(event, note) {
		dragging = note.id;
		// Trækker man en note, der er markeret, følger hele markeringen med. Trækker
		// man en, der ikke er, er det den ene — ellers ville et træk i en tilfældig
		// række flytte halvtreds noter, man havde glemt var markeret.
		const ids = picked.has(note.id) ? [...picked] : [note.id];
		startDrag(event, NOTE, ids.join(' '));
	}

	async function create() {
		try {
			const note = await api.createNote({ body: '', client });
			notes = [note, ...notes];
			// Svaret er hele noten, så den skal ikke hentes igen — se open().
			// Markøren sættes af editoren selv, når noten er tom — se
			// placeCaretInTitle i NoteEditor. Her stod en focus() på
			// `.editor textarea`, og editoren har ingen textarea.
			await open(note, { whole: true });
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	/**
	 * Saved as you stop typing rather than on a button.
	 *
	 * A note is the one place in this program where an hour of writing can be lost
	 * to one mis-click, and a Gem-knap is a button that exists to be forgotten. The
	 * delay is long enough that a sentence is one save and not twenty.
	 */
	function typed() {
		if (session) session.text = draft;
		unsaved = true;
		clearTimeout(timer);
		timer = setTimeout(save, 700);
	}

	/** Gemninger, der er i gang, efter notens id. */
	const underway = new Map();

	/**
	 * Én gemning ad gangen for hver note.
	 *
	 * Den næste er skrevet oven på den, der er undervejs, og ved først, hvad den er en
	 * ændring af, når den er landet. To på én gang ville se ud som to, der skrev den
	 * samme sætning.
	 */
	function save() {
		// Feltet gemmer også, når det forlades. Er der intet nyt i det, er der intet at
		// gemme — og det, der står, kan være ældre end det, en anden har skrevet.
		const s = session;
		if (!s || !unsaved) return;
		clearTimeout(timer);
		if (s.waiting) return s.waiting;
		const before = underway.get(s.id) ?? Promise.resolve();
		const mine = before.then(() => {
			s.waiting = null;
			return send(s);
		});
		s.waiting = mine;
		underway.set(s.id, mine);
		mine.then(() => underway.get(s.id) === mine && underway.delete(s.id));
		return mine;
	}

	async function send(s) {
		const { id, base, text } = s;
		saving = true;
		try {
			const saved = await api.updateNote(id, { body: text, base, client });
			const now = saved.body ?? '';
			inList(saved);
			if (s !== session) {
				s.base = text;
				return;
			}
			if (s.text !== text) {
				// Der er skrevet videre imens, og det er en ændring af det, der lige blev
				// sendt. Det, en anden har skrevet, kommer med svaret på den næste.
				s.base = text;
				selected = saved;
			} else {
				unsaved = false;
				s.base = text;
				show(s, saved);
			}
			mentionsShared(id);
		} catch (e) {
			app.toast(humanMessage(e));
		} finally {
			saving = false;
			if (stale && !unsaved) refresh();
		}
	}

	/**
	 * Hvem gemningen delte noten med, fordi de blev nævnt i den.
	 *
	 * Serveren siger det ikke i svaret på gemningen: en omtale er en sjælden ting
	 * blandt mange gemninger, og en tastepause skal ikke koste et opslag i
	 * delingerne, hver gang den falder. Panelet spørges i stedet — og kun når
	 * teksten faktisk har et `@` i sig, som er den samme betingelse serveren selv
	 * bruger for at kigge efter.
	 *
	 * Sagt frem for stiltiende. En note, der lige har delt sig selv med en, man
	 * skrev navnet på, skal sige det — også når panelet er lukket.
	 */
	async function mentionsShared(id) {
		if (!ownsSelected || !draft.includes('@')) return;
		const known = new Set(shares.map((sh) => sh.user.id));
		try {
			const r = await api.noteShares(id);
			if (selected?.id !== id) return;
			shares = r.shares ?? [];
			shareCandidates = r.candidates ?? [];
			shareFollows = r.follows ?? [];
			shareInvites = r.invites ?? [];
			const added = shares.filter((sh) => !known.has(sh.user.id));
			if (added.length) {
				app.toast(
					t('notes.mentionShared', { names: added.map((sh) => sh.user.name).join(', ') })
				);
			}
		} catch {
			// En liste, der ikke kunne hentes, er ikke en gemning, der gik galt.
		}
	}

	/**
	 * Favourites are the pinned ones. The list already puts them first, so marking
	 * one is the same act as saying "keep this where I can see it" — one idea, not
	 * two that have to be explained apart.
	 */
	async function favourite(note) {
		const pinned = !note.pinned;
		// Moved before the answer comes back: a star that waits for a round trip
		// feels broken on a slow connection, and the cost of being wrong is a star.
		notes = notes.map((n) => (n.id === note.id ? { ...n, pinned } : n));
		try {
			await api.updateNote(note.id, { pinned, client });
			await load(query);
		} catch (e) {
			notes = notes.map((n) => (n.id === note.id ? { ...n, pinned: !pinned } : n));
			app.toast(humanMessage(e));
		}
	}

	/**
	 * Moves the note into a project, which is what sharing it means: everybody who
	 * can read the project can read the note, and an editor can change it. Choosing
	 * the empty option takes it back out and makes it the author's alone again.
	 */
	async function share(projectId) {
		if (!selected) return;
		const id = selected.id;
		try {
			const saved = await api.updateNote(id, { project_id: projectId, client });
			inList(saved);
			if (selected?.id === id) selected = saved;
			app.toast(projectId ? t('notes.shared') : t('notes.unshared'));
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	async function remove(note) {
		if (!confirm(t('notes.deleteNote', { name: note.title || t('notes.untitled') }))) return;
		removed.add(note.id);
		try {
			await api.deleteNote(note.id);
			notes = notes.filter((n) => n.id !== note.id);
			if (selected?.id === note.id) {
				// Den næste note vises i ruden. Vinduet var til den, der er væk.
				windowed = false;
				open(notes[0] ?? null);
			}
		} catch (e) {
			app.toast(humanMessage(e));
		}
	}

	/**
	 * What a link is called on screen.
	 *
	 * A project tag is stored folded, because it is a key — but showing the folded
	 * key would mean a note that says #garageristeriet is labelled with a spelling
	 * that appears nowhere, neither in the note nor on the project. The project's
	 * own name is the right answer, and the fold is what makes it findable.
	 */
	function label(link) {
		if (link.kind !== 'project') return link.target_id;
		const project = app.projects.find(
			(p) => p.name.toLowerCase() === link.target_id.toLowerCase()
		);
		return '#' + (project?.name ?? link.target_id);
	}

	// What the note points at, for the panel under the editor.
	let links = $derived(selected?.links ?? []);

	/**
	 * Follows a link from the panel to the thing it names.
	 *
	 * A [[note]] resolves by its title to a note — the one on the list if it is
	 * there, otherwise looked up — and opens it in place. A #project and a task go
	 * to their own pages. Until now these were text and nothing else: the note said
	 * it pointed somewhere and there was no way to go.
	 */
	/**
	 * Følger et link — og siger det, når det ikke kan følges.
	 *
	 * Et `[[link]]` peger på en note ved dens *titel*, så det skal slås op. Først i
	 * listen, der allerede er hentet, og ellers med en søgning, fordi listen kan
	 * være snævret ind af et søgeord.
	 *
	 * Kun en titel, der passer helt. Der stod `?? found[0]` her, så et link, der
	 * ikke kunne findes, åbnede den første note, søgningen tilfældigvis gav — og i
	 * en *delt* note er det næsten altid den note, man allerede står i: den nævner
	 * jo titlen, den linker til. Så linket så ud til ikke at gøre noget som helst,
	 * hvilket er præcis sådan det blev meldt. Et link, der rammer forbi, skal sige
	 * det, ikke ramme et andet sted.
	 *
	 * Beskeden nævner delingen, fordi det er den almindelige årsag: en note, der
	 * deles, deler ikke de noter, den peger på, og modtageren kan derfor se linket
	 * uden at kunne åbne det. Herfra kan de to tilfælde ikke skelnes — svaret er
	 * det samme, hvad enten noten ikke findes eller bare ikke er ens egen — og
	 * sætningen siger dem begge frem for at gætte på den ene.
	 */
	async function openLink(link) {
		if (link.kind === 'note') {
			const wanted = link.target_id.trim().toLowerCase();
			const titled = (n) => (n.title ?? '').trim().toLowerCase();
			const here = notes.find((n) => titled(n) === wanted);
			if (here) {
				open(here);
				return;
			}
			try {
				const found = (await api.notes({ q: link.target_id })).notes ?? [];
				const hit = found.find((n) => titled(n) === wanted);
				if (hit) open(hit);
				else app.toast(t('notes.linkMissing'));
			} catch (e) {
				app.toast(humanMessage(e));
			}
			return;
		}
		if (link.kind === 'project') {
			const project = app.projects.find(
				(p) => p.name.toLowerCase() === link.target_id.toLowerCase()
			);
			if (project) goto(`/projekt/${project.id}`);
			return;
		}
		if (link.kind === 'task') {
			goto(`/opgave/${link.target_id}`);
		}
	}


</script>

<svelte:head><title>{t('notes.title')} · {app.productSlug}</title></svelte:head>

<svelte:window
	onclick={onShareOutside}
	onkeydown={onEscape}
/>

<!-- `has-note` drives the phone layout: one column, showing the list until a note
     is opened and the editor once one is. On a wide screen both are always up and
     the class does nothing. -->
<div class="notes" class:has-note={selectedId}>
	<aside inert={inWindow}>
		<div class="head">
			<h1>{t('notes.title')}</h1>
			<div class="tools">
				<!-- En select frem for tre knapper: rækkefølgen vælges sjældent. Kun ikonet
				     ses; ordene stod klippet ved siden af overskriften, og grupperne
				     nedenunder viser selv, hvad der er sorteret efter. -->
				<span class="order" title={t('notes.sortBy')}>
					<svg viewBox="0 0 24 24" aria-hidden="true">
						<path d="M8 5v14M4.5 15.5L8 19l3.5-3.5M16 19V5M12.5 8.5L16 5l3.5 3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
					</svg>
					<select
						value={order}
						onchange={(e) => setOrder(e.currentTarget.value)}
						aria-label={t('notes.sortBy')}
					>
						{#each ORDERS as o}
							<option value={o.key}>{t(o.label)}</option>
						{/each}
					</select>
				</span>
				<button
					class="archive-toggle"
					class:on={showArchive}
					onclick={() => { showArchive = !showArchive; picked = new Set(); }}
					aria-pressed={showArchive}
					aria-label={t('notes.showArchive')}
					title={t('notes.showArchive')}
				>
					<svg viewBox="0 0 24 24" aria-hidden="true">
						<path d="M3 7h18v3H3zM5 10v9h14v-9M10 14h4" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
					</svg>
				</button>
				<button class="new" onclick={create} aria-label={t('notes.new')} title={t('notes.new')}>
					<svg viewBox="0 0 24 24" aria-hidden="true">
						<path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
					</svg>
				</button>
			</div>
		</div>

		<!-- Samme form som søgefeltet i toppen: samme flade, samme kant, samme
		     radius. Det var en pille med et forstørrelsesglas tegnet ind som et
		     baggrundsbillede med farven skrevet i hånden — så det var det ene sted i
		     programmet, der ikke fulgte temaet, og det kunne ses. -->
		<div class="searchbox" class:busy={typing}>
			<svg viewBox="0 0 24 24" aria-hidden="true">
				<circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2" />
				<path d="M20 20l-3.5-3.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
			</svg>
			<input
				type="search"
				value={draftQuery}
				oninput={(e) => search(e.currentTarget.value)}
				placeholder={t('notes.search')}
				aria-label={t('notes.search')}
			/>
			{#if draftQuery}
				<button class="clear" onclick={() => search('')} aria-label={t('notes.clearSearch')}>×</button>
			{/if}
		</div>
		{#if picked.size}
			<!-- Kun mens der er markeret noget. En bjælke, der altid står der, er en
			     bjælke, der tager plads fra listen hver dag for at gøre gavn sjældent. -->
			<div class="picked-bar">
				<span>{t('notes.picked', { count: picked.size })}</span>
				<button onclick={() => bulk({ archived: !showArchive })}>
					{showArchive ? t('notes.unarchive') : t('notes.archive')}
				</button>
				<button class="danger" onclick={() => bulk({ delete: true })}>{t('notes.delete')}</button>
				<button onclick={() => (picked = new Set())}>{t('notes.clearPick')}</button>
			</div>
		{:else if query && status === 'ready'}
			<p class="found">{t('notes.found', { count: notes.length })}</p>
		{/if}

		{#if status === 'loading'}
			<p class="hint">{t('history.loading')}</p>
		{:else if !notes.length}
			<p class="hint">
				{query ? t('notes.noneFound') : showArchive ? t('notes.emptyArchive') : t('notes.noneYet')}
			</p>
		{:else}
			<!-- Én rulleboks om alle grupperne.
			     Før var der ét `<ul>`, og *det* rullede. Da listen blev delt i grupper,
			     blev hver gruppe sit eget `<ul>` — og dermed sit eget flex-element med
			     `overflow-y: auto`. Flex-elementer skrumper som udgangspunkt, og et
			     element, der skrumper og klipper, viser ingenting: alle overskrifter
			     stod med deres tal, og der var ikke en eneste note under nogen af dem.
			     Rulningen hører til kassen om dem alle, ikke til hver af dem. -->
			<div class="list">
					{#each groups as group (group.key)}
					<!-- Overskriften klæber, mens man ruller. Med tolv hundrede noter er det
					     forskellen på at rulle og på at lede: man kan altid se, hvilken måned
					     man er nede i. -->
					{#if !group.plain}
						<h3 class="group" class:old={group.old}>
							<!-- Ingen `aria-label`. Den ville erstatte knappens indhold som dens
							     navn, og knappen *er* overskriften — så overskriften ville hedde
							     "Fold I dag sammen" i stedet for "I dag". `aria-expanded` siger
							     tilstanden, som den gør på gruppehovederne i sidebjælken. -->
							<button onclick={() => toggleGroup(group)} aria-expanded={isOpen(group)}>
								{group.label}
								<!-- Mærket efter ordet, så alle overskrifter begynder samme sted. -->
								{#if group.star}
									<span class="mark favmark" aria-hidden="true">★</span>
								{:else if group.people}
									<span class="mark peoplemark" aria-hidden="true">
										<svg viewBox="0 0 24 24" aria-hidden="true">
											<circle cx="9" cy="8" r="3.2" fill="none" stroke="currentColor" stroke-width="2" />
											<path d="M3.5 19c0-3 2.5-5 5.5-5s5.5 2 5.5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
											<path d="M16 6.2a3 3 0 0 1 0 5.6M17.5 19c0-2.2-1-3.9-2.6-4.7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
										</svg>
									</span>
								{/if}
								<span class="count">{group.notes.length}</span>
								<svg class="chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
							</button>
						</h3>
					{/if}
					{@const shown = shownIn(group)}
					{#if shown.length}
						<ul>
							{#each shown as note (note.id)}
							<li>
								<div
									class="rowline"
									class:on={selectedId === note.id && !picked.size}
									class:picked={picked.has(note.id)}
								>
									<button
										class="row"
										class:on={selectedId === note.id && !picked.size}
										class:picked={picked.has(note.id)}
										onpointerdown={(e) => (pressedWith = e.pointerType)}
										onclick={(e) => rowClick(e, note)}
										ondblclick={(e) => rowDoubleClick(e, note)}
										draggable="true"
										ondragstart={(e) => onDragStart(e, note)}
										ondragend={() => (dragging = null)}
									>
										<strong>{note.title || t('notes.untitled')}</strong>
										<!-- Hvor den hører til, kun når det siger noget. Projektet er en prik
										     i sin egen farve; navnet står i boblen og for en skærmlæser. -->
										{#if note.shared_with_me && note.owner}
											<span class="filed" title={t('notes.sharedBy', { name: note.owner.name })}>
												<span class="filed-name">{note.owner.name}</span>
											</span>
										{:else if note.project_id && projectName(note.project_id)}
											<span class="filed" title={projectName(note.project_id)}>
												<span class="dot" style:--dot={projectColour(note.project_id)}></span>
												<span class="visually-hidden">{projectName(note.project_id)}</span>
											</span>
										{/if}
										<span class="when" title={stamp(note)}>{when(shownDate(note), group)}</span>
									</button>
									<!-- De to knapper ligger oven på rækkens ende, når den er under musen,
									     og tager ellers ingen plads fra teksten. -->
									<!-- Ingen knapper på en note, en anden ejer: at arkivere eller
									     stjernemarkere ændrer selve noten, og den er ikke min at lægge
									     væk eller pinne. Rækken læses og åbnes; resten er ejerens. -->
									{#if !note.shared_with_me}
									<div class="rowactions">
									<!-- Én note lagt væk, uden at markere den først. Markeringen er
									     til flere; det her er til den ene, man står med — og i
									     arkivet er det vejen tilbage. -->
									<button
										class="archive-one"
										onclick={() => archiveOne(note)}
										aria-label={note.archived_at ? t('notes.unarchive') : t('notes.archiveOne')}
										title={note.archived_at ? t('notes.unarchive') : t('notes.archiveOne')}
									>
										<svg viewBox="0 0 24 24" aria-hidden="true">
											<path d="M3 7h18v3H3zM5 10v9h14v-9M10 14h4" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
										</svg>
									</button>
									<button
										class="star"
										class:on={note.pinned}
										class:told={group.star}
										onclick={() => favourite(note)}
										aria-pressed={note.pinned}
										aria-label={note.pinned ? t('notes.unfavourite') : t('notes.favourite')}
										title={note.pinned ? t('notes.unfavourite') : t('notes.favourite')}
									>
										{note.pinned ? '★' : '☆'}
									</button>
									</div>
									{/if}
								</div>
							</li>
							{/each}
					</ul>
				{/if}
				{/each}
			</div>
		{/if}
	</aside>

	{#if inWindow}
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
		<div class="veil" onclick={closeWindow}></div>
	{/if}
	<section
		class="editor"
		class:windowed={inWindow}
		bind:this={editorPane}
		role={inWindow ? 'dialog' : undefined}
		aria-modal={inWindow ? 'true' : undefined}
		aria-label={inWindow ? selected?.title || t('notes.untitled') : undefined}
		tabindex={inWindow ? -1 : undefined}
	>
		{#if inWindow}
			<button class="shut" onclick={closeWindow} aria-label={t('detail.close')} title={t('detail.close')}>
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
			</button>
		{/if}
		{#if selectedId}
			<!-- Keyed on the id, which is set the instant a row is tapped — not on the
			     loaded note, which arrives a moment later. On a phone that moment was the
			     whole bug: the pane did not switch until the body had loaded, so the first
			     tap looked like nothing and people tapped again. -->
			<!-- Phone only (hidden on a wide screen by CSS): the way back to the list,
			     since there the editor fills the screen and the list is not beside it. -->
			<button class="back" onclick={() => open(null)}>‹ {t('notes.title')}</button>
			{#if selected}
			<NoteEditor
				bind:this={pane}
				note={selected}
				notes={notes}
				people={mentionable}
				{readonly}
				onopennote={(title) => openLink({ kind: 'note', target_id: title })}
				onchange={(body) => {
					draft = body;
					typed();
				}}
				onsave={save}
			/>

			{#if showActions}
				<AISuggestions
					title={t('ai.actionsTitle')}
					hint={t('ai.actionsHint')}
					load={() => api.aiNoteActions(selected.id)}
					apply={(row, line) => api.aiCreateFromNote(selected.id, line)}
					onclose={() => (showActions = false)}
				/>
			{/if}

			<footer>
				<span class="hint">{selected.read_only
						? t('notes.readOnly')
						: saving
							? t('notes.saving')
							: t('notes.saved')}</span>
				{#if links.length}
					<span class="links">
						{#each links as link}
							<button class="link" onclick={() => openLink(link)} title={t('notes.linkOpen')}>
								{label(link)}
							</button>
						{/each}
					</span>
				{/if}

				<div class="actions">
					<!-- All of sharing behind one button. A note has two ways in — a
					     project and named people — and both belong to the owner; the
					     panel gathers them rather than lining them up across the footer. -->
					{#if ownsSelected}
						<div class="sharewrap" bind:this={shareWrap}>
							<button
								class="button"
								class:on={shareOpen}
								aria-expanded={shareOpen}
								aria-haspopup="dialog"
								onclick={() => (shareOpen = !shareOpen)}
							>
								{t('notes.shareButton')}{#if shares.length}<span class="count">{shares.length}</span>{/if}
							</button>

							{#if shareOpen}
								<div class="sharepanel" role="dialog" aria-label={t('notes.shareButton')}>
									<!-- Filing it in a project: everybody who can read the project
									     reads the note. A real <label> around the select, so it is
									     named for a screen reader and not only for the eye. -->
									<section>
										<label class="field">
											<span class="phead">{t('notes.shareWith')}</span>
											<select
												aria-label={t('notes.shareWith')}
												value={selected.project_id ?? ''}
												onchange={(e) => share(e.currentTarget.value)}
											>
												<option value="">{t('notes.private')}</option>
												{#each app.projects.filter((p) => !p.is_inbox) as project (project.id)}
													<option value={project.id}>{project.name}</option>
												{/each}
											</select>
										</label>
									</section>

									<!-- Handing it to named people, without a project between. -->
									<section>
										<span class="phead">{t('notes.sharePeople')}</span>
										{#if shares.length}
											<ul class="sharelist">
												{#each shares as sh (sh.user.id)}
													<li>
														<span class="who">
															<span
																class="avatar"
																style="--who: {sh.user.avatar_color}"
																aria-hidden="true"
															></span>
															{sh.user.name}
														</span>
														<!-- En adgang, der er fulgt med et link, er ikke valgt her og
														     kan ikke tages tilbage her: den følger den note, der peger
														     på denne. Rollen og krydset ville begge love noget, det
														     næste opslag rullede tilbage — så de står ikke. -->
														{#if sh.linked}
															<span class="viafollow"
																>{t('notes.shareVia', { note: sh.via ?? '' })}</span
															>
														{:else}
															<select
																value={sh.role}
																onchange={(e) => changeShareRole(sh.user.id, e.currentTarget.value)}
															>
																<option value="viewer">{t('notes.shareRoleViewer')}</option>
																<option value="editor">{t('notes.shareRoleEditor')}</option>
															</select>
															<button
																class="unshare"
																onclick={() => removeShare(sh.user.id)}
																title={t('notes.shareRemove')}
																aria-label={t('notes.shareRemove')}>×</button
															>
														{/if}
													</li>
												{/each}
											</ul>
										{:else}
											<span class="none">{t('notes.shareNobody')}</span>
										{/if}
										{#if shareFollows.length}
											<!-- Hvad delingen tager med sig. Et link i en delt note skal føre
											     samme sted hen for begge, og det kræver, at det, den peger på,
											     også er delt — men så skal det stå her, hvor den, der deler,
											     kan se det. -->
											<p class="follows">
												{t('notes.shareFollows')}
												{#each shareFollows as f, i (f.note_id)}<button
														class="followlink"
														onclick={() => openLink({ kind: 'note', target_id: f.title })}
														>{f.title}</button
													>{i < shareFollows.length - 1 ? ', ' : ''}{/each}
											</p>
										{/if}
										{#if shareInvites.length}
											<!-- Sendt, ikke taget imod endnu. Adressen er alt, hvad der findes
											     om personen indtil de dukker op — der er hverken navn eller
											     farve at vise, og det er selve pointen med linjen. -->
											<ul class="invited">
												{#each shareInvites as inv (inv.id)}
													<li>
														<span class="who">{inv.email}</span>
														<span class="pending">{t('notes.invitePending')}</span>
														<button
															class="unshare"
															onclick={() => revokeInvite(inv.id, inv.email)}
															title={t('notes.inviteRevoke')}
															aria-label={t('notes.inviteRevoke')}>×</button
														>
													</li>
												{/each}
											</ul>
										{/if}
										{#if shareCandidates.length}
											<div class="addshare">
												<select bind:value={sharePick}>
													<option value="">{t('notes.sharePick')}</option>
													{#each shareCandidates as person (person.id)}
														<option value={person.id}>{person.name}</option>
													{/each}
												</select>
												<select bind:value={shareRole}>
													<option value="viewer">{t('notes.shareRoleViewer')}</option>
													<option value="editor">{t('notes.shareRoleEditor')}</option>
												</select>
												<button
													class="button"
													disabled={!sharePick || shareBusy}
													onclick={addShare}
												>
													{t('notes.shareAdd')}
												</button>
											</div>
										{/if}
										<!-- Og den, der ikke står i listen. Ét felt til begge udfald: har
										     adressen en konto, bliver det en deling med det samme, og ellers
										     en invitation. Hvem der har en konto, er ikke noget, man skal
										     vide for at dele en note. -->
										<form
											class="addshare byemail"
											onsubmit={(e) => {
												e.preventDefault();
												inviteByEmail();
											}}
										>
											<input
												bind:value={shareEmail}
												type="email"
												placeholder={t('notes.shareEmailPlaceholder')}
												aria-label={t('notes.shareByEmail')}
											/>
											<select bind:value={shareRole} aria-label={t('notes.shareRole')}>
												<option value="viewer">{t('notes.shareRoleViewer')}</option>
												<option value="editor">{t('notes.shareRoleEditor')}</option>
											</select>
											<button class="button" type="submit" disabled={!shareEmail || shareBusy}>
												{t('notes.shareInvite')}
											</button>
										</form>
										{#if shareInviteLink}
											<!-- Ingen post at sende det med. Så er linket det eneste, der
											     findes, og det skal kunne læses og kopieres frem for at blive
											     lovet i en besked, der ikke kom af sted. -->
											<p class="invitelink">
												{t('notes.inviteNoMail')}
												<output>{shareInviteLink}</output>
											</p>
										{/if}
									</section>
								</div>
							{/if}
						</div>
					{/if}

					<button class="button" onclick={save}>{t('notes.save')}</button>
					<!-- Det, nogen har lovet i et referat, står i teksten og ikke på
					     listen. Knappen finder det frem som forslag; opgaverne bliver
					     til noget, når man siger ja til dem. -->
					<button class="button" onclick={() => (showActions = !showActions)}>
						{t('ai.findActions')}
					</button>
					{#if ownsSelected}
						<!-- Laid away, not thrown away: archive is the note leaving the list
						     without leaving the account, and it reads "bring it back" once it
						     already has. Owner only, like delete. -->
						<button class="button" onclick={() => archiveOne(selected)}>
							{selected.archived_at ? t('notes.unarchive') : t('notes.archive')}
						</button>
						<button class="button danger" onclick={() => remove(selected)}>{t('notes.delete')}</button>
					{/if}
				</div>
			</footer>
			{:else}
				<!-- Chosen, but its full text is still loading. Keep the pane (so the tap
				     felt like it landed) and stay quiet — the "pick a note" line is for
				     when nothing is chosen at all, not for this half-second. -->
				<p class="empty" aria-busy="true"></p>
			{/if}
		{:else}
			<p class="empty">{t('notes.pickOne')}</p>
		{/if}
	</section>
</div>

<style>
	.notes {
		/* En grid-kolonne er som udgangspunkt mindst så bred som sit bredeste
		   indhold, og et API-token uden et mellemrum i er ét meget bredt ord. Uden
		   min-width: 0 skubber sådan en note hele listen bredere, og editoren
		   klemmes sammen — på en note man ikke engang har åben. */
		min-width: 0;

		/* Air on all sides. The heading, the search box and the list all sat flush
		   against the sidebar's rule, which reads as a rendering fault rather than
		   as a layout. */
		/* Luft hele vejen rundt om arket. Højre og bund var nul, dengang editoren
		   ingen kant havde og ingenting kunne støde imod. Et par pixels mere om
		   notelisten, så kortet ikke ligger klods op ad menuen. */
		padding: var(--s3) var(--s4) var(--s3) calc(var(--s4) + 3px);
		display: grid;
		grid-template-columns: minmax(240px, 320px) 1fr;
		gap: var(--s4);
		height: 100%;
		min-height: 0;
	}

	aside {
		display: flex;
		flex-direction: column;
		gap: var(--s2);
		min-height: 0;
		min-width: 0;
		/* A rounded card, the same corner and border as the editor beside it — the
		   list is its own sheet, not a column ruled off the page. */
		border: 1px solid var(--line);
		border-radius: var(--radius);
		/* White in light, a nuance lighter than the ground in dark — the note list
		   is a surface you read down, so it lifts off the page like the editor does.
		   --surface-raised is #fff in the light themes and one step up in the dark. */
		background: var(--surface-raised);
		padding: var(--s3);
	}

	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--s2);
		padding-left: var(--s2);
	}

	.tools {
		display: flex;
		align-items: center;
		gap: 2px;
	}

	h1 {
		font-size: var(--text-xl);
		line-height: 1.2;
	}

	/* De tre værktøjer er ens: samme mål, samme ro. */
	.order,
	.archive-toggle,
	.new {
		position: relative;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		color: var(--ink-muted);
		border-radius: var(--radius-sm);
	}

	.tools svg {
		width: 17px;
		height: 17px;
	}

	.order:hover,
	.archive-toggle:hover,
	.new:hover {
		color: var(--ink);
		background: var(--surface-sunken);
	}

	.order:focus-within {
		outline: 2px solid var(--accent);
	}

	.order select {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		opacity: 0;
		cursor: pointer;
	}

	.archive-toggle.on {
		color: var(--accent);
		background: var(--accent-sunken);
	}

	/* Tegnet af os, ikke af browseren.
	   Safari giver type="search" sit eget udseende — pilleform og forstørrelsesglas
	   — og skifter til det almindelige, så snart feltet får fokus: ikonet forsvandt
	   og formen blev firkantet midt i et klik. Med appearance: none er der kun én
	   udgave, og den ser ens ud hele tiden. */
	/* Formet som søgefeltet i toppen — samme flade, kant og radius — så de to
	   søgefelter på skærmen ligner hinanden i stedet for at være to beslutninger.
	   Ikonet er en rigtig SVG med `currentColor`, ikke et baggrundsbillede med en
	   farve skrevet ind: den gamle var #8b918d uanset tema. */
	.searchbox {
		display: flex;
		align-items: center;
		gap: var(--s2);
		padding: 6px var(--s2);
		background: var(--surface-sunken);
		border: 1px solid transparent;
		border-radius: var(--radius);
		color: var(--ink-faint);
		transition: border-color var(--fast) var(--ease);
	}

	.searchbox:focus-within {
		border-color: var(--line-strong);
	}

	/* Mens det tastede endnu ikke er søgt efter. Et hint om at der kommer noget,
	   frem for en liste, der ser forkert ud i en kvart sekund. */
	.searchbox.busy {
		border-color: var(--accent);
	}

	.searchbox svg {
		width: 15px;
		height: 15px;
		flex: none;
	}

	.searchbox input {
		flex: 1;
		min-width: 0;
		appearance: none;
		-webkit-appearance: none;
		border: 0;
		background: none;
		color: var(--ink);
		font-size: var(--text-sm);
		outline: none;
	}

	.clear {
		flex: none;
		width: 18px;
		height: 18px;
		border-radius: var(--radius-full);
		color: var(--ink-faint);
		font-size: 15px;
		line-height: 1;
	}

	.clear:hover {
		background: var(--surface-sunken);
		color: var(--ink);
	}

	/* Bjælken over listen, mens der er markeret noget. Den erstatter antallet af
	   fundne frem for at lægge sig oven i det: kun ét af de to er relevant ad
	   gangen. */
	.picked-bar {
		display: flex;
		align-items: center;
		gap: var(--s2);
		flex-wrap: wrap;
		padding: var(--s2) var(--s1);
		font-size: var(--text-xs);
		color: var(--ink-muted);
	}

	.picked-bar button {
		font-size: var(--text-xs);
		color: var(--ink);
		padding: 2px var(--s2);
		border-radius: var(--radius-sm);
		border: 1px solid var(--line);
	}

	.picked-bar button:hover {
		background: var(--surface);
	}

	.picked-bar button.danger {
		color: var(--danger);
		border-color: var(--danger-sunken);
	}

	/* En markeret række.
	 *
	 * En kant og en tone, ikke en tone alene: `--accent-sunken` er meget lys i lyst
	 * tema, og tre markerede rækker var næsten ikke til at skelne fra tre, der ikke
	 * var — hvilket er en dårlig ting at være i tvivl om, lige inden man trykker
	 * Slet. Kanten kan ses uanset tema og uanset hvor lys tonen er. */
	.rowline.picked {
		background: var(--accent-sunken);
		box-shadow: inset 3px 0 0 var(--accent);
	}

	.found {
		font-size: var(--text-xs);
		color: var(--ink-faint);
		padding: 0 var(--s1);
	}

	/* Safaris egen ryd-knap ville sidde oven i vores egen. */
	.searchbox input::-webkit-search-decoration,
	.searchbox input::-webkit-search-cancel-button {
		-webkit-appearance: none;
	}

	/* Kassen ruller. Listerne indeni gør ikke: de er mange nu, og et flex-element,
	   der både skrumper og klipper, viser ingenting. */
	.list {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
	}

	ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}

	/* Rækker uden for skærmen koster ingenting.
	 *
	 * Listen tegner alle noterne. Med ti var det ligegyldigt; med tolv hundrede tog
	 * første tegning to sekunder, og browseren gik i knæ — for hver eneste række
	 * blev der lavet layout og malet, også de tusind, ingen kan se.
	 *
	 * `content-visibility: auto` lader browseren springe netop det over for det,
	 * der er uden for billedet, og tage det, når man ruller derhen. Ingen JavaScript,
	 * ingen rullematematik, ingen liste, der kan komme ud af trit med sig selv —
	 * hvilket er hele grunden til at prøve det her før en vinduesvisning.
	 *
	 * `contain-intrinsic-size` er gættet på, hvor høj en uset række er. Uden det
	 * ville rullebjælken tro, at listen er tom, og hoppe, mens man ruller. Tallet er
	 * målt på en rigtig række. */
	li {
		content-visibility: auto;
		contain-intrinsic-size: auto 32px;
	}

	.rowline {
		position: relative;
		display: flex;
		align-items: center;
		border-radius: var(--radius-sm);
	}

	.rowactions {
		position: absolute;
		top: 0;
		bottom: 0;
		right: 6px;
		display: flex;
		align-items: center;
		gap: 2px;
	}

	.star,
	.archive-one {
		display: grid;
		place-items: center;
		width: 24px;
		height: 24px;
		color: var(--ink-muted);
		background: var(--surface-raised);
		border-radius: var(--radius-sm);
		font-size: var(--text-sm);
		opacity: 0;
		transition: opacity var(--fast) var(--ease);
	}

	.archive-one svg {
		width: 15px;
		height: 15px;
	}

	.rowline:hover .star,
	.rowline:hover .archive-one,
	.star.on:not(.told),
	.star:focus-visible,
	.archive-one:focus-visible {
		opacity: 1;
	}

	/* Stjernen, der bare står der, er et mærke og ikke en knap med en flade. */
	.rowline:not(:hover) .star.on {
		background: none;
	}

	.star:hover,
	.archive-one:hover {
		color: var(--ink);
	}

	.star.on {
		color: var(--accent);
	}

	/* --- grupperne ----------------------------------------------------------
	 *
	 * Overskriften klæber. Med tolv hundrede noter er det forskellen på at rulle og
	 * på at lede: man kan altid se, hvilken måned man er nede i.
	 *
	 * Baggrunden er ikke gennemsigtig. En klæbende overskrift uden en er en
	 * overskrift med rækkerne kørende igennem sig. */
	h3.group {
		position: sticky;
		top: 0;
		z-index: 1;
		margin: 0;
		background: var(--surface-raised);
	}

	h3.group:not(:first-child) {
		margin-top: var(--s3);
	}

	h3.group button {
		display: flex;
		align-items: center;
		gap: var(--s1);
		width: 100%;
		padding: var(--s1) var(--s2);
		font-size: var(--text-sm);
		font-weight: 600;
		color: var(--accent);
		border-radius: var(--radius-sm);
	}

	/* De ældre er linjer i listen og ikke overskrifter over den: samme skrift som
	   noterne, og en streg imellem, så de læses som et register. */
	h3.group.old {
		border-top: 1px solid var(--line);
	}

	h3.group.old + h3.group.old {
		margin-top: 0;
	}

	/* Noterne i en åbnet måned er rykket ind under den. */
	h3.group.old + ul .row {
		padding-left: calc(var(--s2) + var(--s3));
	}

	h3.group.old button {
		padding-block: var(--s2);
		font-size: var(--text-base);
		font-weight: 500;
		color: var(--ink);
	}

	h3.group button:hover {
		background: color-mix(in srgb, var(--ink) 4%, transparent);
	}

	/* Pilen står altid ved det, der er foldet som udgangspunkt, og ellers kun når den
	   har noget at sige. */
	h3.group .chevron {
		flex: none;
		width: 14px;
		height: 14px;
		fill: none;
		stroke: var(--ink-muted);
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
		transition: transform var(--fast) var(--ease);
	}

	h3.group:not(.old) button[aria-expanded='true'] .chevron {
		display: none;
	}

	h3.group button[aria-expanded='true'] .chevron {
		transform: rotate(90deg);
	}

	h3.group .mark {
		flex: none;
		display: grid;
		place-items: center;
		line-height: 1;
	}

	h3.group .mark svg {
		width: 14px;
		height: 14px;
	}

	/* Sit eget navn og ikke `.star`. Rækkens favoritknap hedder også det og er
	   gennemsigtig, indtil man peger på rækken — så overskriftens stjerne arvede
	   den gennemsigtighed og stod der aldrig. */
	h3.group .favmark {
		color: var(--accent);
	}

	h3.group .count {
		margin-left: auto;
		font-size: var(--text-sm);
		font-weight: 400;
		color: var(--ink-muted);
		font-variant-numeric: tabular-nums;
	}

	.row {
		display: flex;
		align-items: center;
		gap: var(--s2);
		flex: 1;
		min-width: 0;
		text-align: left;
		padding: 5px var(--s2);
		border-radius: var(--radius-sm);
		color: var(--ink-muted);
		/* To hurtige tryk er et dobbeltklik og ikke en zoom. */
		touch-action: manipulation;
	}

	/* Pointer only. On a touch screen a :hover on the tap target costs a tap — iOS
	   spends the first applying the hover and opens on the second. Gated, the first
	   tap opens the note. The row's buttons are shown outright on touch below, since
	   there is no hover to reveal them. */
	@media (hover: hover) {
		.rowline:not(.on, .picked) .row:hover {
			background: color-mix(in srgb, var(--ink) 4%, transparent);
		}
	}

	/* No pointer to reveal them with, so they stand beside the text instead of over it. */
	@media (hover: none) {
		.rowactions {
			position: static;
			flex: none;
		}

		/* En finger er bredere end en mus. */
		.row {
			min-height: 44px;
		}

		.star,
		.archive-one,
		.star.on {
			opacity: 1;
			background: none;
			color: var(--ink-faint);
		}

		.star.on {
			color: var(--accent);
		}

		/* Efter et tryk hænger :hover ved på rækken, så farven må ikke afhænge af den. */
		.rowline.on .rowactions button {
			color: var(--note-on-ink, var(--accent-ink));
		}
	}

	/* The accent on the accent cannot be seen. */
	.rowline:not(:hover) .row.on + .rowactions button {
		color: var(--note-on-ink, var(--accent-ink));
	}

	/* The open note, filled as a selected row is on the Mac. A grey tone was too close to
	   the one under the pointer to answer "which one am I in" at a glance. Not while notes are being picked: then
	   only what Delete would take is marked. On the whole line and not on the button in it:
	   on a touch screen the star and the archive button stand beside the text. */
	.rowline.on {
		background: var(--note-on-bg, var(--accent));
	}

	.row.on strong,
	.row.on .filed,
	.row.on .when {
		color: var(--note-on-ink, var(--accent-ink));
	}

	.row.on .filed .dot {
		background: currentColor;
	}

	.row strong {
		min-width: 0;
		font-size: var(--text-base);
		font-weight: 500;
		line-height: 1.35;
		color: var(--ink);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	/* Yderst og svagere end titlen. Tal i samme bredde, så datoerne står på linje. */
	.when {
		flex: none;
		margin-left: auto;
		font-size: var(--text-sm);
		font-variant-numeric: tabular-nums;
	}

	/* Knapperne ligger, hvor datoen står. */
	@media (hover: hover) {
		.rowline:hover .row:has(+ .rowactions) .when,
		.row:has(+ .rowactions .star.on:not(.told)) .when {
			visibility: hidden;
		}
	}

	.filed {
		display: flex;
		align-items: center;
		flex: none;
		max-width: 42%;
		font-size: var(--text-sm);
	}

	.filed .dot {
		flex: none;
		background: var(--dot);
		width: 7px;
		height: 7px;
		border-radius: var(--radius-full);
	}

	.filed-name {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	/* Noten er et ark, ikke en flade i appen.
	 *
	 * Apple Notes skriver på hvidt, og det er ikke pynt: et ark, der holder op et
	 * sted, fortæller hvor teksten hører til, og skiller det, man skriver, fra det
	 * program, man skriver det i. Uden det flød noten ud i siden og lignede endnu
	 * en rude.
	 *
	 * `--surface` frem for `#fff`, fordi der er fem temaer. Rollen er "arket løftet
	 * fra grunden" — hvid i lyst, cremet i paper, en anelse lysere end grunden i de
	 * mørke. Et hårdkodet hvidt ville være et blændende ark i mørkt tema. */
	.editor {
		display: flex;
		flex-direction: column;
		min-height: 0;
		min-width: 0;
		/* A nuance lighter than the ground in dark, still white in light — matches
		   the note list beside it so the two read as one writing surface. Kul gives
		   the text field its own darker grey via --editor-bg; other themes fall back
		   to the shared surface so the list and the editor stay the same colour. */
		background: var(--editor-bg, var(--surface-raised));
		border: 1px solid var(--line);
		border-radius: var(--radius);
		/* Luft nok til at teksten ikke rører kanten.
		 *
		 * Vandret vokser den med ruden: på en bred skærm skal et ark have marginer,
		 * ikke bare en kant — clamp holder den mellem en rimelig mindste og en, der
		 * ikke bliver til et vindue med tekst i midten. */
		padding: var(--s4) clamp(var(--s4), 3.5%, var(--s6));
	}

	/* Noten i et vindue. Under beskederne (60) og en åben opgave (70), over alt andet.
	   Kun hvor der er plads til to spalter; ellers fylder noten allerede skærmen. */
	.veil {
		display: none;
	}

	@media (min-width: 701px) {
		.veil {
			display: block;
			position: fixed;
			inset: 0;
			z-index: 54;
			background: rgb(0 0 0 / 0.4);
			animation: appear var(--medium) var(--ease-out);
		}

		.editor.windowed {
			position: fixed;
			z-index: 55;
			inset: 0;
			margin: auto;
			width: min(920px, calc(100vw - 2 * var(--s5)));
			height: calc(100dvh - 2 * var(--s5));
			border-radius: var(--radius-lg);
			box-shadow: var(--shadow-lg);
			outline: 0;
			/* Kun gennemsigtighed: en transform ville fange billedet i fuld størrelse. */
			animation: appear var(--medium) var(--ease-out);
		}
	}

	/* En tablet: noten fylder hele skærmen, på højkant og på tværs. Teksten holder sig i
	   en spalte, der kan læses, og går fri af uret foroven og stregen forneden. */
	@media (min-width: 701px) and (hover: none) {
		.editor.windowed {
			width: 100%;
			height: 100dvh;
			border: 0;
			border-radius: 0;
			box-shadow: none;
			padding: calc(var(--s4) + env(safe-area-inset-top)) max(var(--s6), (100vw - 920px) / 2)
				calc(var(--s4) + env(safe-area-inset-bottom));
		}

		.editor.windowed .shut {
			top: calc(var(--s2) + env(safe-area-inset-top));
			right: max(var(--s2), env(safe-area-inset-right));
			width: 44px;
			height: 44px;
		}
	}

	@keyframes appear {
		from {
			opacity: 0;
		}
	}

	.shut {
		position: absolute;
		top: var(--s4);
		right: var(--s4);
		z-index: 1;
		display: grid;
		place-items: center;
		width: 32px;
		height: 32px;
		border-radius: var(--radius-sm);
		color: var(--ink-muted);
	}

	.shut:hover {
		background: var(--nav-hover-bg);
		color: var(--ink);
	}

	.shut svg {
		width: 18px;
		height: 18px;
		fill: none;
		stroke: currentColor;
		stroke-width: 2;
		stroke-linecap: round;
	}

	/* Everything below exists to keep two layers in lockstep. The shared rules are
	   set on both at once on purpose: a font-size on one and not the other is a
	   whole line of drift by the bottom of a long note. */
	.paper {
		position: relative;
		flex: 1;
		min-height: 50vh;
	}

	.paper textarea,
	.paper .mirror {
		font: inherit;
		font-size: var(--text-base, 1rem);
		line-height: 1.6;
		padding: var(--s2) 0;
		border: 0;
		white-space: pre-wrap;
		overflow-wrap: break-word;
		word-break: normal;
		tab-size: 4;
	}

	textarea {
		position: relative;
		width: 100%;
		height: 100%;
		resize: none;
		background: none;
		/* Transparent, so what is read is the mirror underneath. The caret keeps its
		   own colour or there would be nothing to type against. */
		color: transparent;
		caret-color: var(--ink);
	}

	textarea::selection {
		background: var(--accent);
		color: var(--accent-ink);
	}

	textarea:focus {
		outline: none;
	}

	.mirror {
		position: absolute;
		inset: 0;
		pointer-events: none;
		color: var(--ink);
		overflow: hidden;
	}

	/* Headings change weight and colour, never size: a larger font would take more
	   lines than the textarea does and everything below it would slide. */
	.mirror .h1,
	.mirror .h2,
	.mirror .h3,
	.mirror .h4,
	.mirror .h5,
	.mirror .h6 {
		font-weight: 620;
	}

	.mirror .h1 {
		color: var(--ink);
	}

	.mirror .quote {
		color: var(--ink-muted);
	}

	.mirror .bold {
		font-weight: 620;
	}

	.mirror .italic {
		font-style: italic;
	}

	.mirror .code {
		font-family: var(--mono, ui-monospace, monospace);
		color: var(--accent);
	}

	.mirror .tag,
	.mirror .wikilink {
		color: var(--accent);
	}

	footer {
		display: flex;
		align-items: center;
		gap: var(--s3);
		padding-top: var(--s2);
		border-top: 1px solid var(--line);
		font-size: var(--text-xs);
	}

	.links {
		display: flex;
		min-width: 0;
		flex-wrap: wrap;
		gap: var(--s1);
	}

	.link {
		color: var(--ink-muted);
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--radius-sm);
		padding: 0 var(--s1);
		font-family: var(--mono, ui-monospace, monospace);
		font-size: inherit;
		cursor: pointer;
	}
	.link:hover {
		color: var(--ink);
		background: var(--surface-raised);
		border-color: var(--line-strong);
	}

	/* Sharing lives in a popover above the Del button, so the footer stays a status
	   and a few buttons rather than a row that runs off its own width. */
	.sharewrap {
		position: relative;
		display: inline-flex;
	}

	.button.on {
		background: var(--surface-raised);
	}

	.sharewrap .count {
		margin-left: 0.4em;
		padding: 0 0.45em;
		border-radius: var(--radius-full);
		background: var(--line-strong);
		font-size: 0.85em;
	}

	.sharepanel {
		position: absolute;
		bottom: calc(100% + var(--s2));
		right: 0;
		z-index: 20;
		width: 20rem;
		max-width: 80vw;
		display: flex;
		flex-direction: column;
		gap: var(--s3);
		padding: var(--s3);
		background: var(--surface-raised);
		border: 1px solid var(--line-strong);
		border-radius: var(--radius);
		box-shadow: 0 8px 24px rgb(0 0 0 / 0.18);
		text-align: left;
		cursor: default;
	}

	.sharepanel section,
	.sharepanel .field {
		display: flex;
		flex-direction: column;
		gap: var(--s1);
	}

	.sharepanel .phead {
		font-size: var(--text-xs);
		font-weight: 600;
		color: var(--ink-muted);
	}

	.sharepanel select {
		font-size: var(--text-xs);
		padding: 2px var(--s1);
	}

	/* The person icon on the Delt med mig heading, sized to the row of text it
	   sits in rather than to a fixed pixel. */
	h3.group .peoplemark {
		flex: none;
		width: 1em;
		height: 1em;
		color: var(--ink-faint);
	}
	h3.group .peoplemark svg {
		width: 100%;
		height: 100%;
		display: block;
	}


	.sharepanel .none {
		font-size: var(--text-xs);
		color: var(--ink-faint);
	}

	.sharelist {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.sharelist li {
		display: flex;
		align-items: center;
		gap: var(--s1);
		font-size: var(--text-xs);
	}

	.sharelist .who {
		display: flex;
		align-items: center;
		gap: 0.375em;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.sharelist .avatar {
		width: 8px;
		height: 8px;
		flex: none;
		border-radius: var(--radius-full);
		background: var(--who, var(--line-strong));
	}

	.sharelist select {
		font-size: var(--text-xs);
		padding: 1px var(--s1);
		margin-left: auto;
	}

	/* The × that takes access away. A word would crowd the row; the mark is enough
	   beside a name and a role. */
	.unshare {
		flex: none;
		width: 1.3em;
		height: 1.3em;
		line-height: 1;
		border: none;
		background: transparent;
		color: var(--ink-faint);
		cursor: pointer;
		border-radius: var(--radius);
	}
	.unshare:hover {
		color: var(--danger, var(--ink));
		background: var(--surface-raised);
	}

	/* Adgang, der er fulgt med et link. Sat i stedet for rollen og krydset, altså
	   yderst til højre, hvor øjet allerede leder efter "hvad kan denne række". */
	.sharelist .viafollow {
		margin-left: auto;
		color: var(--ink-faint);
		font-size: var(--text-xs);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	/* Hvad delingen tager med sig. Under listen af folk, fordi det gælder dem alle
	   — ikke én linje pr. person, som ville sige det samme tre gange. */
	.follows {
		margin: var(--s1) 0 0;
		font-size: var(--text-xs);
		color: var(--ink-muted);
		line-height: 1.5;
	}

	.followlink {
		border: none;
		background: none;
		padding: 0;
		font: inherit;
		color: var(--accent);
		cursor: pointer;
	}
	.followlink:hover {
		text-decoration: underline;
	}

	/* De inviterede. Samme form som listen ovenover, fordi det er den samme slags
	   linje — en person, noten er delt med — og forskellen er, at de ikke er kommet
	   endnu. Den forskel siges med ordet til højre, ikke med en anden form. */
	.invited {
		list-style: none;
		margin: 2px 0 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}

	.invited li {
		display: flex;
		align-items: center;
		gap: var(--s1);
		font-size: var(--text-xs);
		color: var(--ink-muted);
	}

	.invited .who {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.invited .pending {
		margin-left: auto;
		color: var(--ink-faint);
		white-space: nowrap;
	}

	/* Adressefeltet får sin egen række af samme grund som personvælgeren: en
	   e-mailadresse klemt ned ved siden af en rolle og en knap bliver et felt, man
	   ikke kan læse det, man har skrevet i. */
	.byemail input {
		flex: 1 1 100%;
		min-width: 0;
		font-size: var(--text-xs);
		padding: 2px var(--s1);
	}

	.invitelink {
		margin: var(--s1) 0 0;
		font-size: var(--text-xs);
		color: var(--ink-muted);
		line-height: 1.5;
	}

	/* <output> og ikke et skrivebeskyttet <input>: et input kan ikke ombryde, så et
	   invitationslink stod halvt uden for kassen på en telefon, og resten kunne kun
	   nås ved at rulle inde i feltet. `user-select: all` beholder det, inputtet var
	   god til — ét tryk tager hele linket. */
	.invitelink output {
		display: block;
		width: 100%;
		margin-top: 2px;
		padding: 2px var(--s1);
		background: var(--surface-sunken);
		border: 1px solid var(--line);
		border-radius: var(--radius-sm);
		font-family: var(--font-mono);
		font-size: var(--text-xs);
		color: var(--ink);
		overflow-wrap: anywhere;
		user-select: all;
	}

	.addshare {
		display: flex;
		align-items: center;
		gap: var(--s1);
		flex-wrap: wrap;
		margin-top: var(--s1);
	}
	/* The person picker takes its own row, so the role and the button below it never
	   get squeezed to nothing in the panel's width. */
	.addshare select:first-child {
		flex: 1 1 100%;
	}
	.addshare .button {
		margin-left: auto;
	}
	.addshare select {
		font-size: var(--text-xs);
		padding: 2px var(--s1);
	}

	/* Real buttons. They were bare words, which on a Mac reads as a web page rather
	   than as something you can press. */
	.actions {
		margin-left: auto;
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: var(--s2);
	}

	.button {
		white-space: nowrap;
		border: 1px solid var(--line-strong);
		border-radius: var(--radius);
		padding: var(--s1) var(--s3);
		background: var(--surface);
		color: var(--ink);
		font-size: var(--text-xs);
	}

	.button:hover {
		background: var(--surface-raised);
	}

	.button.danger {
		color: var(--danger);
	}

	.button.danger:hover {
		border-color: var(--danger);
	}

	.empty,
	.hint {
		color: var(--ink-faint);
		font-size: var(--text-sm);
	}

	/* The way back to the list on a phone — an iOS-style "‹ Noter" at the top of the
	   editor. Hidden on a wide screen, where the list is always beside the editor. */
	.back {
		display: none;
		align-self: flex-start;
		align-items: center;
		gap: var(--s1);
		margin-bottom: var(--s2);
		padding: var(--s1) 0;
		font-size: var(--text-base);
		color: var(--accent);
	}

	@media (max-width: 700px) {
		.notes {
			grid-template-columns: 1fr;
			padding: 0;
			gap: 0;
		}

		/* One pane at a time. The two-column card layout has no room on a phone, so
		   the list shows until a note is opened and the editor takes over once one is
		   — the back button is the way between them. Without this the editor stacked
		   below a full-height list, so a tapped note opened out of sight. */
		.notes.has-note aside {
			display: none;
		}

		.notes:not(.has-note) .editor {
			display: none;
		}

		/* Full-bleed: the card border and rounded corners are for sitting beside
		   another card, and on one column there is nothing beside it. */
		aside,
		.editor {
			border: 0;
			border-radius: 0;
		}

		.back {
			display: inline-flex;
		}
	}
</style>
