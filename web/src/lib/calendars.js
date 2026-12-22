import { t } from './i18n.svelte.js';

const REASONS = {
	address: 'cal.badAddress',
	private: 'cal.badPrivate',
	duplicate: 'cal.badDuplicate',
	not_calendar: 'cal.badNotCalendar',
	too_much: 'cal.badTooMuch',
	unreachable: 'cal.badUnreachable'
};

/** Why a calendar could not be read, in words. The codes are the server's; see
 *  migration 0040 and handleSubscribeCalendar. */
export function calendarFailure(code) {
	const status = /^http:(\d+)$/.exec(code)?.[1];
	if (status === '401' || status === '403') return t('cal.badRefused');
	if (status === '404' || status === '410') return t('cal.badGone');
	if (status === '429' || status === '503') return t('cal.badBusy');
	if (status) return t('cal.badStatus', { status });
	return t(REASONS[code] ?? 'cal.badUnreachable');
}
