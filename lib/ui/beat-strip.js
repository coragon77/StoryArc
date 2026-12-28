/**
 * @file The beat strip: one square per beat, its shape telling the status
 * @module ui/beat-strip
 *
 * A file of its own because two files really call it: the Arc Manager's
 * table (arc-manager.js) and the progress rows in the drawer and the wand
 * popup (progress.js). The tier words and number formatting it needs come
 * along, and the Arc Manager imports them from here.
 */

import { htmlFormat, htmlLabel, safeHtml, uiFormat, uiLabel } from './i18n.js';
import { escapeHtml } from '/scripts/utils.js';
import { MARK_FLUSH_WINDOW } from '../injection/signals.js';
import { selectNonOptionalBeats } from '../injection/pacing.js';
import { arcTier, hasSkippedBeats, isBeatOpen } from '../core/settings.js';

/**
 * The beat strip: one square per beat, grouped by phase, its shape telling
 * the status (filled with a check = done, faded with a forward arrow =
 * skipped, solid outline = open or active, dashed = pending, dashed with a
 * lock = locked), the done count, and the arc's waiting reports. A skipped
 * milestone counts with the done ones, and the count then says so
 * ("3/5 done or skipped"). Interactive cells open the beat in the detail; a
 * past arc's strip is read-only.
 * @param {object} arc
 * @param {object[]} pendingMarks
 * @param {boolean} isInteractive
 * @returns {string} HTML string
 */
export function buildBeatStrip(arc, pendingMarks, isInteractive) {
    const isEpisode = arcTier(arc) === 'episode';
    const beats = arc.beats || [];
    const phaseGroups = [];
    beats.forEach((beat, index) => {
        const lastGroup = phaseGroups[phaseGroups.length - 1];
        if (lastGroup && lastGroup.phase === beat.phase) {
            lastGroup.items.push({ beat, index });
        } else {
            phaseGroups.push({ phase: beat.phase, items: [{ beat, index }] });
        }
    });

    let isFirstCell = true;
    const cells = phaseGroups.map(group => `<span class="am-strip-group">${group.items.map(({ beat, index }) => {
        const label = beatLabel(arc, beat, index);
        const tabIndex = isFirstCell ? 0 : -1;
        isFirstCell = false;
        const shape = beatShape(arc, beat.status);
        if (isInteractive) {
            return `<button type="button" class="am-cell ${shape.className}" data-act="cell" data-id="${arc.id}" data-beat="${escapeHtml(beat.id)}" tabindex="${tabIndex}" aria-label="${escapeHtml(label)}" data-tip="${escapeHtml(label)}">${shape.inner}</button>`;
        }
        return `<span class="am-shape ${shape.className}" role="img" aria-label="${escapeHtml(label)}" data-tip="${escapeHtml(label)}" tabindex="${tabIndex}">${shape.inner}</span>`;
    }).join('')}</span>`).join('');

    const nonOptionalBeats = selectNonOptionalBeats(beats);
    const closedCount = nonOptionalBeats.filter(beat => !isBeatOpen(beat)).length;
    const closedHtml = safeHtml(`<b>${closedCount}</b>`);
    const countHtml = hasSkippedBeats(arc)
        ? htmlFormat`${closedHtml}/${nonOptionalBeats.length} done or skipped`
        : htmlFormat`${closedHtml}/${nonOptionalBeats.length} done`;
    const waitingCount = isInteractive ? waitingMarksOf(arc, pendingMarks).length : 0;
    const reports = waitingCount
        ? `<span class="am-reports" title="${buildReportsTooltip(isEpisode, waitingCount)}">
            <i class="fa-solid fa-hourglass-half" aria-hidden="true"></i>${waitingCount === 1
                ? htmlFormat`${formatNumber(waitingCount)} report waiting`
                : htmlFormat`${formatNumber(waitingCount)} reports waiting`}</span>`
        : '';
    const stripLabel = isEpisode
        ? htmlFormat`Scene beats of ${arc.title}`
        : htmlFormat`Milestones of ${arc.title}`;
    return `<div class="am-strip"><span class="am-strip-cells" role="group" aria-label="${stripLabel}">${cells}</span>
        <span class="am-count">${countHtml}</span>${reports}</div>`;
}

function buildReportsTooltip(isEpisode, waitingCount) {
    if (isEpisode) {
        return waitingCount === 1
            ? htmlFormat`The narrator reported a secret, clue or trigger as done. Applied with the next scene beat or after ${MARK_FLUSH_WINDOW} messages, so the prompt changes once. Reveal the plan to see or drop it.`
            : htmlFormat`The narrator reported secrets, clues or triggers as done. Applied with the next scene beat or after ${MARK_FLUSH_WINDOW} messages, so the prompt changes once. Reveal the plan to see or drop them.`;
    }
    return waitingCount === 1
        ? htmlFormat`The narrator reported a secret, clue or trigger as done. Applied with the next milestone or after ${MARK_FLUSH_WINDOW} messages, so the prompt changes once. Reveal the plan to see or drop it.`
        : htmlFormat`The narrator reported secrets, clues or triggers as done. Applied with the next milestone or after ${MARK_FLUSH_WINDOW} messages, so the prompt changes once. Reveal the plan to see or drop them.`;
}

function beatLabel(arc, beat, index) {
    const position = index + 1;
    const total = arc.beats.length;
    const phase = phaseLabel(beat.phase);
    const status = beat.status === 'skipped'
        ? uiLabel('Skipped — the story moved past it')
        : beatStatusWord(arc, beat.status);
    if (arcTier(arc) === 'episode') {
        return beat.optional
            ? uiFormat`Scene beat ${position} of ${total} · ${phase} · optional · ${status}`
            : uiFormat`Scene beat ${position} of ${total} · ${phase} · ${status}`;
    }
    return beat.optional
        ? uiFormat`Milestone ${position} of ${total} · ${phase} · optional · ${status}`
        : uiFormat`Milestone ${position} of ${total} · ${phase} · ${status}`;
}

/** Localized plain-text label for a phase key, falling back to an unknown stored phase. */
export function phaseLabel(phase) {
    if (phase === 'setup') return uiLabel('Setup');
    if (phase === 'development') return uiLabel('Development');
    if (phase === 'escalation') return uiLabel('Escalation');
    if (phase === 'climax') return uiLabel('Climax');
    if (phase === 'resolution') return uiLabel('Resolution');
    return phase || uiLabel('no phase');
}

/** Localized HTML-safe label for a phase key, escaping an unknown stored phase. */
export function htmlPhaseLabel(phase) {
    if (phase === 'setup') return htmlLabel('Setup');
    if (phase === 'development') return htmlLabel('Development');
    if (phase === 'escalation') return htmlLabel('Escalation');
    if (phase === 'climax') return htmlLabel('Climax');
    if (phase === 'resolution') return htmlLabel('Resolution');
    return phase ? escapeHtml(phase) : htmlLabel('no phase');
}

/** Localized HTML-safe label for an arc tier. */
export function htmlTierLabel(tier) {
    if (tier === 'act') return htmlLabel('Act');
    if (tier === 'saga') return htmlLabel('Saga');
    return htmlLabel('Episode');
}

/** Why a milestone is skipped, after its status word (strip tooltip, Arc Manager detail) */
export const SKIPPED_NOTE = 'the story moved past it';

/** The square of a beat status: its class and the icon inside */
function beatShape(arc, status) {
    if (status === 'completed') return { className: 's-completed', inner: '<i class="fa-solid fa-check" aria-hidden="true"></i>' };
    if (status === 'skipped') return { className: 's-skipped', inner: '<i class="fa-solid fa-forward" aria-hidden="true"></i>' };
    if (status === 'locked') return { className: 's-locked', inner: '<i class="fa-solid fa-lock" aria-hidden="true"></i>' };
    if (status === 'active' && arcTier(arc) === 'episode') return { className: 's-active', inner: '<i class="fa-solid fa-play" aria-hidden="true"></i>' };
    if (status === 'active') return { className: 's-open', inner: '' };
    return { className: 's-pending', inner: '' };
}

/** The words for an arc's beats by tier */
export function beatWords(arc) {
    if (arcTier(arc) === 'episode') {
        return { Beat: uiLabel('Scene beat'), beat: uiLabel('scene beat'), beats: uiLabel('scene beats'), Beats: uiLabel('Scene beats'), note: uiLabel('in order, one active at a time') };
    }
    return { Beat: uiLabel('Milestone'), beat: uiLabel('milestone'), beats: uiLabel('milestones'), Beats: uiLabel('Milestones'), note: uiLabel('in order, the first open one presses') };
}

/** A beat status as the popup names it: a milestone is open, skipped or done, a scene beat pending, active or done */
export function beatStatusWord(arc, status) {
    if (status === 'completed') return uiLabel('Done');
    if (status === 'skipped') return uiLabel('Skipped');
    if (status === 'locked') return uiLabel('Locked');
    if (status === 'pending') return uiLabel('Pending');
    if (status === 'active') return arcTier(arc) === 'episode' ? uiLabel('Active') : uiLabel('Open');
    return status;
}

/**
 * The queued marks of an arc that still wait: their item exists and is not
 * done yet. A mark whose item a re-plan removed, or that is already done,
 * waits for nothing.
 * @param {object} arc
 * @param {object[]} pendingMarks - The chat's queued marks, all arcs
 * @returns {object[]}
 */
export function waitingMarksOf(arc, pendingMarks) {
    return pendingMarks.filter(mark => {
        if (mark.arcId !== arc.id) return false;
        const item = (arc[mark.list] || []).find(candidate => candidate.id === mark.id);
        return item && !item[mark.flag];
    });
}

export function formatNumber(number) {
    return Number(number).toLocaleString('en');
}

export function plural(count, one, many = `${one}s`) {
    return `${formatNumber(count)} ${count === 1 ? one : many}`;
}
