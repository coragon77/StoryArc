/**
 * @file Arc Manager popup — a table of the chat's arcs, one row per arc
 * @module ui/arc-manager
 *
 * Active arcs in a table: title, tier, focus as a segmented control, phase,
 * the beat strip (shape per status), the last beat landed and a ⋯ menu
 * (re-plan, edit title and premise, edit beats, edit as JSON, complete,
 * abandon). A warning line under an arc names what is wrong in one sentence
 * with its fixes beside it: an open ruling (Re-plan), every beat done
 * (Complete it), a stall (Re-plan, Spotlight it, Ignore). Expanding a row
 * shows what the narrator gets from the arc, its beats with their status,
 * the title and premise editor, and behind one Reveal switch per arc the
 * plan text: premise, pressures and fulfillments, secrets, clues and
 * triggers, the JSON editor. Past arcs sit collapsed below, each with
 * Reactivate. Every change is saved at once and can be undone while the
 * popup is open (createUndoStack). Re-plan, Plan a new arc and Knowledge
 * close the popup first and open the wizard or the Knowledge popup after it
 * (ST popups do not nest).
 */

import { htmlFormat, htmlLabel, safeHtml, uiFormat, uiLabel } from './i18n.js';
import { Popup, POPUP_TYPE } from '/scripts/popup.js';
import { delay, escapeHtml } from '/scripts/utils.js';
import { chat, chat_metadata, saveMetadata } from '/script.js';
import { getArcById, getArcs, replaceArc, updateArc } from '../planning/storage.js';
import { applyArcEdit, applyTitleAndPremiseEdit, checkBeatEdit, removeBeat, togglePlanItem } from '../planning/arc-edit.js';
import { setBeatStatusByHand } from '../planning/beat-completion.js';
import { dropPendingMark } from '../injection/signals.js';
import { calculatePhase, selectNonOptionalBeats } from '../injection/pacing.js';
import { ignoreStall, pauseArc, reactivateArc, resumeArc, showIgnoredStall, spotlightArc, stallCountStart } from '../injection/clock.js';
import { arcMessageStart, arcTier, arcWorldFacts, beatHistory, currentMilestone, ensureChatState, hasSkippedBeats, isBeatOpen, isKnowledgeTrackerEnabled } from '../core/settings.js';
import { isStalled, isStallNudgeShown, updateProgress } from './progress.js';
import { showWizard } from './wizard.js';
import { showKnowledgePopup } from './knowledge-popup.js';
import { createUndoStack } from './undo-stack.js';
import { beatStatusWord, buildBeatStrip, formatNumber, htmlPhaseLabel, htmlTierLabel, phaseLabel, waitingMarksOf } from './beat-strip.js';

/**
 * The open popup session: the popup, the order of the active rows (sorted
 * once at the open, so a focus change never moves a row), which arcs are
 * expanded, which show their plan, and which show their creative seeds.
 * Null while no Arc Manager is open.
 * @type {{ popup: object, activeOrder: string[], expanded: Set<string>, revealed: Set<string>, seedsShown: Set<string> }|null}
 */
let session = null;

/** What opens after the popup closed: { kind: 'replan', arcId } | { kind: 'plan-new' } | { kind: 'knowledge' } */
let handoffAfterClose = null;

/**
 * Show the Arc Manager popup.
 */
export async function showArcManager() {
    ensureChatState();
    handoffAfterClose = null;

    const arcs = getArcs();
    const activeOrder = sortActiveArcs(arcs.filter(arc => arc.status === 'active')).map(arc => arc.id);
    session = {
        popup: null,
        activeOrder,
        expanded: new Set(),
        revealed: new Set(),
        seedsShown: new Set(),
    };
    startArcUndoSession();

    const html = buildManagerContent(arcs, pendingMarksOfChat(), viewOfSession());
    const popup = new Popup(html, POPUP_TYPE.TEXT, '', {
        okButton: false,
        cancelButton: false,
        wide: true,
        large: true,
        // The popup's own scroller (.am-scroll) keeps the footer out of the scrolling rows
        allowVerticalScrolling: false,
    });
    session.popup = popup;

    const popupPromise = popup.show();

    // Small delay for DOM render
    await delay(50);
    wireManagerEvents(popup);

    await popupPromise;

    // Cleanup — leaving these bound would fire them from the next popup
    $(document).off('.storyArcManager');
    $(window).off('.storyArcManager');
    endArcUndoSession();
    session = null;
    menuOpener = null;

    // Nested ST popups stack badly, so the wizard or the Knowledge popup opens only now
    const handoff = handoffAfterClose;
    handoffAfterClose = null;
    if (handoff?.kind === 'replan') {
        await showWizard(handoff.arcId);
    } else if (handoff?.kind === 'plan-new') {
        await showWizard();
    } else if (handoff?.kind === 'knowledge') {
        await showKnowledgePopup();
    }
}

/**
 * Active arcs in the order the table shows them: spotlight, normal,
 * background, paused; within a focus episode, act, saga (the closest to the
 * scene first); then the newest first.
 * @param {object[]} activeArcs
 * @returns {object[]}
 */
export function sortActiveArcs(activeArcs) {
    const focusRank = { spotlight: 0, normal: 1, background: 2, paused: 3 };
    const tierRank = { episode: 0, act: 1, saga: 2 };
    return [...activeArcs].sort((first, second) => {
        const byFocus = (focusRank[first.focus] ?? 9) - (focusRank[second.focus] ?? 9);
        if (byFocus) return byFocus;
        const byTier = tierRank[arcTier(first)] - tierRank[arcTier(second)];
        if (byTier) return byTier;
        return (Date.parse(second.createdAt) || 0) - (Date.parse(first.createdAt) || 0);
    });
}

/** The view state the builders need from the open session */
function viewOfSession() {
    return {
        activeOrder: session.activeOrder,
        expanded: session.expanded,
        revealed: session.revealed,
        seedsShown: session.seedsShown,
        trackerOn: isKnowledgeTrackerEnabled(),
    };
}

/** The chat's queued marks, all arcs */
function pendingMarksOfChat() {
    return chat_metadata.story_arc?.pendingMarks || [];
}

// ─── Undo ───────────────────────────────────────────────────────────────────

/**
 * The undo stack of the open Arc Manager; null while none is open, so an
 * arc edit saved from elsewhere records nothing.
 * @type {ReturnType<typeof createUndoStack>|null}
 */
let arcUndo = null;

/**
 * Start an empty undo stack for a new Arc Manager session. Its state is the
 * chat's arcs together with the queued marks, since dropping a report or
 * toggling a plan item also drops a mark.
 */
export function startArcUndoSession() {
    arcUndo = createUndoStack({
        read: readArcState,
        write: restoreArcState,
        changedMessage: uiLabel('the arcs changed since (an update ran after a reply, a swipe or a deleted message). Nothing was changed; edit it by hand instead.'),
    });
}

/** End the session; its undo stack is dropped. */
export function endArcUndoSession() {
    arcUndo = null;
}

/**
 * Run one arc edit and record it for undo under `label`.
 * @param {string} label - What the edit did, as the undo button names it
 * @param {() => Promise<void>} edit - Saves the change
 */
export async function runArcEdit(label, edit) {
    const before = arcUndo?.capture();
    await edit();
    arcUndo?.record(before, label);
}

/**
 * Undo the newest arc edit of the session. Refused, and the stack dropped,
 * when the stored arcs or marks changed since the edit.
 * @returns {Promise<{ error: string|null, label: string|null }>}
 */
export async function undoArcEdit() {
    if (!arcUndo) return { error: uiLabel('Nothing to undo.'), label: null };
    const result = arcUndo.undo();
    if (result.error) {
        return {
            error: result.error === 'Nothing to undo.' ? uiLabel('Nothing to undo.') : result.error,
            label: result.label,
        };
    }
    await saveMetadata();
    updateProgress();
    return result;
}

/** The label of the newest edit the session can undo, null when there is none */
export function newestArcEditLabel() {
    return arcUndo?.newestLabel() ?? null;
}

function readArcState() {
    const state = chat_metadata.story_arc;
    return { arcs: state?.arcs || [], pendingMarks: state?.pendingMarks || [] };
}

/**
 * Put a snapshot back: the arcs array is kept and refilled, so anything
 * holding it sees the restored arcs.
 * @param {{ arcs: object[], pendingMarks: object[] }} snapshot
 */
function restoreArcState(snapshot) {
    ensureChatState();
    const storedArcs = chat_metadata.story_arc.arcs;
    storedArcs.splice(0, storedArcs.length, ...snapshot.arcs);
    chat_metadata.story_arc.pendingMarks = snapshot.pendingMarks;
}

// ─── Rendering ──────────────────────────────────────────────────────────────

/** Focus values in the order of the segmented control */
const FOCUS_OPTIONS = [
    {
        value: 'paused',
        icon: 'fa-pause',
        label: () => htmlLabel('Paused'),
        hint: () => htmlLabel('Paused: set aside for a tangent. Its beats are not checked and its clock stands still.'),
    },
    {
        value: 'background',
        icon: 'fa-eye-slash',
        label: () => htmlLabel('Background'),
        hint: () => htmlLabel('Background: goes on off-screen. The narrator gets only the title; milestones are still recognised.'),
    },
    {
        value: 'normal',
        icon: 'fa-circle-dot',
        label: () => htmlLabel('Normal'),
        hint: () => htmlLabel('Normal: in the prompt as planned.'),
    },
    {
        value: 'spotlight',
        icon: 'fa-star',
        label: () => htmlLabel('Spotlight'),
        hint: () => htmlLabel('Spotlight: pushed to the front. Only one arc at a time; the previous one goes back to normal.'),
    },
];

/** Plan lists with a done flag the Arc Manager can toggle */
const PLAN_ITEM_LISTS = {
    secrets: { flag: 'disclosed', label: () => htmlLabel('Secrets'), text: secret => secret.content },
    foreshadowing: { flag: 'planted', label: () => htmlLabel('Clues'), text: foreshadowing => foreshadowing.clue },
    triggers: { flag: 'fired', label: () => htmlLabel('Triggers'), text: trigger => uiFormat`IF ${trigger.condition} → ${trigger.action}` },
};

/** The index of the latest message: what "#2,941" in the popup refers to */
function latestMessageIndex() {
    return Math.max(0, chat.length - 1);
}

/** "246 messages ago" from a message index, HTML-safe */
function messagesAgoHtml(messageIndex) {
    const count = latestMessageIndex() - messageIndex;
    if (count <= 0) return htmlLabel('at the latest message');
    return count === 1
        ? htmlFormat`${formatNumber(count)} message ago`
        : htmlFormat`${formatNumber(count)} messages ago`;
}

/** Whether a beat of the arc has landed: one is done, a grown act's scene beats included, and the arc carries its message */
function hasLandedBeat(arc) {
    return typeof arc.lastFulfilledAt === 'number' && beatHistory(arc).some(beat => beat.status === 'completed');
}

function openRulingsOf(arc) {
    return (arc.rulings || []).filter(ruling => ruling.answeredAt === undefined);
}

/** Whether no required beat is open: each is done, or skipped because the story moved past it */
function areAllRequiredBeatsDone(arc) {
    const nonOptionalBeats = selectNonOptionalBeats(arc.beats || []);
    return nonOptionalBeats.length > 0 && !nonOptionalBeats.some(isBeatOpen);
}

/**
 * The whole popup: head with the summary line and the two hand-off buttons,
 * the table of active arcs (or the empty state), the past arcs collapsed,
 * the status strip and the footer with undo and Close.
 * @param {object[]} arcs - Every arc of the chat
 * @param {object[]} pendingMarks - The chat's queued marks
 * @param {{ activeOrder: string[], expanded: Set<string>, revealed: Set<string>, trackerOn: boolean }} view
 * @returns {string} HTML string
 */
export function buildManagerContent(arcs, pendingMarks, view) {
    const activeArcs = view.activeOrder.map(id => arcs.find(arc => arc.id === id)).filter(arc => arc?.status === 'active');
    const pastArcs = arcs.filter(arc => arc.status !== 'active');
    const knowledgeButton = view.trackerOn
        ? `<button type="button" class="menu_button" data-act="knowledge" title="${htmlLabel("Who knows what: opens the Knowledge popup")}">
                <i class="fa-solid fa-user-secret" aria-hidden="true"></i> ${htmlLabel("Knowledge")}</button>`
        : '';

    return `<div class="am" id="story-arc-manager" role="region" aria-labelledby="am-title">
        <div class="am-scroll">
        <header class="am-head">
            <div class="am-head-text">
                <h2 id="am-title" tabindex="-1">${htmlLabel("Story arcs")}</h2>
                <p class="am-summary" id="am-summary">${buildSummary(activeArcs)}</p>
            </div>
            <div class="am-head-actions">
                ${knowledgeButton}
                <button type="button" class="menu_button am-primary" data-act="plan-new" id="am-plan-new" title="${htmlLabel("Plan the next arc from where the story is now")}" ${activeArcs.length ? '' : 'hidden'}>
                    <i class="fa-solid fa-compass" aria-hidden="true"></i> ${htmlLabel("Plan a new arc")}</button>
            </div>
        </header>
        <div class="am-table-wrap" id="am-active">${buildActiveTable(activeArcs, arcs, pendingMarks, view)}</div>
        <details class="am-past" id="am-past">
            <summary><i class="fa-solid fa-chevron-right" aria-hidden="true"></i> ${htmlLabel("Past arcs")} <span class="muted" id="am-past-count">${escapeHtml(buildPastCount(pastArcs))}</span></summary>
            <div class="am-table-wrap" id="am-past-wrap">${buildPastTable(pastArcs, view)}</div>
        </details>
        <div class="am-live" id="am-live" aria-live="polite"></div>
        </div>
        <div class="am-controls">
            <span class="am-undo-slot" id="am-undo-slot"></span>
            <button type="button" class="menu_button" data-act="close">${htmlLabel("Close")}</button>
            <span class="am-undo-slot"></span>
        </div>
    </div>`;
}

/**
 * The head's one line: how many arcs are active, which one is spotlit, how
 * many are in the background or paused, when the last beat landed, how many
 * need the player, and where the chat is.
 * @param {object[]} activeArcs
 * @returns {string} HTML string
 */
export function buildSummary(activeArcs) {
    const latestNum = formatNumber(latestMessageIndex());
    if (!activeArcs.length) return htmlFormat`No active arc · chat at #${latestNum}`;

    const activeCount = safeHtml(`<b>${activeArcs.length}</b>`);
    const parts = [activeArcs.length === 1
        ? htmlFormat`${activeCount} active arc`
        : htmlFormat`${activeCount} active arcs`];
    const spotlitArc = activeArcs.find(arc => arc.focus === 'spotlight');
    const spotlitTitle = spotlitArc ? safeHtml(boldTitle(spotlitArc)) : null;
    parts.push(spotlitTitle
        ? htmlFormat`${spotlitTitle} in the spotlight`
        : htmlLabel('none in the spotlight'));
    const backgroundCount = activeArcs.filter(arc => arc.focus === 'background').length;
    const pausedCount = activeArcs.filter(arc => arc.focus === 'paused').length;
    if (backgroundCount) parts.push(htmlFormat`${backgroundCount} in the background`);
    if (pausedCount) parts.push(htmlFormat`${pausedCount} paused`);
    const landedAt = activeArcs.filter(hasLandedBeat).map(arc => arc.lastFulfilledAt);
    parts.push(buildSummaryLastBeat(beatKindOf(activeArcs), landedAt));
    const needYouCount = activeArcs.filter(arc => buildArcAlert(arc)).length;
    if (needYouCount) {
        parts.push(needYouCount === 1
            ? `<b>${htmlFormat`${needYouCount} needs you`}</b>`
            : `<b>${htmlFormat`${needYouCount} need you`}</b>`);
    }
    parts.push(htmlFormat`chat at #${latestNum}`);
    return parts.join(' · ');
}

function buildSummaryLastBeat(kind, landedAt) {
    if (!landedAt.length) {
        if (kind === 'episode') return htmlLabel('no scene beat landed yet');
        if (kind === 'milestone') return htmlLabel('no milestone landed yet');
        return htmlLabel('no beat landed yet');
    }
    const count = latestMessageIndex() - Math.max(...landedAt);
    if (count <= 0) {
        if (kind === 'episode') return htmlLabel('last scene beat at the latest message');
        if (kind === 'milestone') return htmlLabel('last milestone at the latest message');
        return htmlLabel('last beat at the latest message');
    }
    const formattedCount = formatNumber(count);
    if (kind === 'episode') {
        return count === 1
            ? htmlFormat`last scene beat ${formattedCount} message ago`
            : htmlFormat`last scene beat ${formattedCount} messages ago`;
    }
    if (kind === 'milestone') {
        return count === 1
            ? htmlFormat`last milestone ${formattedCount} message ago`
            : htmlFormat`last milestone ${formattedCount} messages ago`;
    }
    return count === 1
        ? htmlFormat`last beat ${formattedCount} message ago`
        : htmlFormat`last beat ${formattedCount} messages ago`;
}

/**
 * Whether every arc in the list uses scene beats ('episode'), milestones
 * ('milestone'), or a mix of both ('mixed').
 * @param {object[]} arcs
 * @returns {'episode'|'milestone'|'mixed'}
 */
function beatKindOf(arcs) {
    const kinds = new Set(arcs.map(arc => (arcTier(arc) === 'episode' ? 'episode' : 'milestone')));
    if (kinds.size === 1) return [...kinds][0];
    return 'mixed';
}

function beatsColumnHeader(kind) {
    if (kind === 'episode') return htmlLabel('Scene beats');
    if (kind === 'milestone') return htmlLabel('Milestones');
    return htmlLabel('Beats');
}

function lastBeatColumnHeader(kind) {
    if (kind === 'episode') return htmlLabel('Last scene beat landed');
    if (kind === 'milestone') return htmlLabel('Last milestone landed');
    return htmlLabel('Last beat landed');
}

function buildPastCount(pastArcs) {
    const completedCount = pastArcs.filter(arc => arc.status === 'completed').length;
    const abandonedCount = pastArcs.length - completedCount;
    return uiFormat`(${pastArcs.length} · ${completedCount} completed, ${abandonedCount} abandoned)`;
}

/**
 * The table of active arcs, or the empty state when none is active.
 * @returns {string} HTML string
 */
function buildActiveTable(activeArcs, arcs, pendingMarks, view) {
    if (!activeArcs.length) {
        const pastCount = arcs.filter(arc => arc.status !== 'active').length;
        const bringBackText = pastCount === 1
            ? htmlFormat`Or bring one back: ${formatNumber(pastCount)} past arc below can be reactivated.`
            : htmlFormat`Or bring one back: ${formatNumber(pastCount)} past arcs below can be reactivated.`;
        const bringBack = pastCount
            ? `<p class="am-hint">${bringBackText} <button type="button" class="am-link-btn" data-act="open-past">${htmlLabel("Show past arcs")}</button></p>`
            : '';
        return `<div class="am-empty">
            <h3>${htmlLabel("No arc is steering the story")}</h3>
            <p>${htmlFormat`Nothing from Story Arc reaches the narrator; it continues from the chat alone. Plan the next arc from where the story is now, at message #${formatNumber(latestMessageIndex())}.`}</p>
            <button type="button" class="menu_button am-primary" data-act="plan-new"><i class="fa-solid fa-compass" aria-hidden="true"></i> ${htmlLabel("Plan a new arc")}</button>
            ${bringBack}
        </div>`;
    }
    const context = { activeArcs: arcs.filter(arc => arc.status === 'active'), pendingMarks, view };
    const kind = beatKindOf(activeArcs);
    return `<table class="am-table" aria-label="${htmlLabel("Active arcs")}">
        <thead><tr>
            <th scope="col">${htmlLabel("Arc")}</th><th scope="col" class="c-tier">${htmlLabel("Tier")}</th><th scope="col" class="c-focus">${htmlLabel("Focus")}</th>
            <th scope="col" class="c-phase">${htmlLabel("Phase")}</th><th scope="col" class="c-beats">${beatsColumnHeader(kind)}</th><th scope="col" class="c-last">${lastBeatColumnHeader(kind)}</th>
            <th scope="col" class="c-menu"><span class="sr">${htmlLabel("Actions")}</span></th>
        </tr></thead>
        ${activeArcs.map(arc => buildActiveArc(arc, context)).join('')}
    </table>`;
}

/**
 * One active arc: its row, the warning line under it (hidden when there is
 * none) and the detail row, filled when expanded.
 * @param {object} arc
 * @param {{ activeArcs: object[], pendingMarks: object[], view: object }} context
 * @returns {string} HTML string
 */
export function buildActiveArc(arc, context) {
    const alert = buildArcAlert(arc);
    const isExpanded = context.view.expanded.has(arc.id);
    return `<tbody class="am-arc ${isExpanded ? 'is-open' : ''}" id="am-arc-${arc.id}" data-id="${arc.id}">
    <tr class="am-row">
        <td class="c-arc">${buildExpandButton(arc, isExpanded)}</td>
        <td class="c-tier">${htmlTierLabel(arcTier(arc))}</td>
        <td class="c-focus">${buildFocusControl(arc)}</td>
        <td class="c-phase">${buildPhaseCell(arc)}</td>
        <td class="c-beats">${buildBeatStrip(arc, context.pendingMarks, true)}</td>
        <td class="c-last">${buildLastBeatCell(arc)}</td>
        <td class="c-menu"><button type="button" class="menu_button am-icon-btn" data-act="menu" data-id="${arc.id}"
            aria-haspopup="menu" aria-expanded="false" aria-label="${htmlFormat`More actions for ${arc.title}`}" title="${htmlLabel("Re-plan, edit, complete, abandon")}">
            <i class="fa-solid fa-ellipsis" aria-hidden="true"></i></button></td>
    </tr>
    <tr class="am-alert-row" ${alert ? '' : 'hidden'}><td colspan="7">${alert}</td></tr>
    <tr class="am-detail-row" id="am-detail-${arc.id}" ${isExpanded ? '' : 'hidden'}><td colspan="7">${isExpanded ? buildArcDetail(arc, context) : ''}</td></tr>
    </tbody>`;
}

function buildExpandButton(arc, isExpanded, subline = '') {
    return `<button type="button" class="am-expand" data-act="expand" data-id="${arc.id}" aria-expanded="${isExpanded}" aria-controls="am-detail-${arc.id}">
        <i class="fa-solid fa-chevron-right" aria-hidden="true"></i><span class="am-title">${escapeHtml(arc.title)}</span></button>${subline}`;
}

/**
 * The focus as a segmented control of radio buttons. An episode has no
 * background focus (ADR-0001 amendment): that option is there, disabled and
 * struck through, with the reason in its tooltip.
 * @param {object} arc
 * @returns {string} HTML string
 */
export function buildFocusControl(arc) {
    const isEpisode = arcTier(arc) === 'episode';
    const options = FOCUS_OPTIONS.map(option => {
        const isUnavailable = option.value === 'background' && isEpisode;
        let hintHtml = option.hint();
        if (isUnavailable) hintHtml = htmlLabel('Episodes have no background focus: a scene beat has no off-screen form.');
        if (option.value === 'spotlight' && isEpisode) hintHtml = htmlLabel('Spotlight: orders this episode first in the prompt. Only one arc at a time; the previous one goes back to normal.');
        const unavailableNote = isUnavailable ? `<span class="sr"> ${htmlLabel('(not for episodes)')}</span>` : '';
        return `<label class="am-seg-opt" title="${hintHtml}" ${isUnavailable ? 'aria-disabled="true"' : ''}>
            <input type="radio" name="am-focus-${arc.id}" value="${option.value}" data-focus="${arc.id}" ${arc.focus === option.value ? 'checked' : ''} ${isUnavailable ? 'disabled' : ''}>
            <i class="fa-solid ${option.icon}" aria-hidden="true"></i><span class="am-seg-lbl">${option.label()}${unavailableNote}</span></label>`;
    }).join('');
    return `<fieldset class="am-seg am-seg-focus"><legend class="sr">${htmlFormat`Focus of ${arc.title}`}</legend>${options}</fieldset>`;
}

function buildPhaseCell(arc) {
    const { phase, messageCount } = calculatePhase(arc);
    const subline = arc.estimatedLength > 0
        ? htmlFormat`${formatNumber(messageCount)} of ~${formatNumber(arc.estimatedLength)} messages`
        : messageCount === 1
            ? htmlFormat`${formatNumber(messageCount)} message`
            : htmlFormat`${formatNumber(messageCount)} messages`;
    return `${htmlPhaseLabel(phase)}<span class="am-cell-sub">${subline}</span>`;
}

/**
 * The last-beat cell: where the last beat landed, or that none has; a
 * paused arc's freeze point; the reactivation; and, while a stall is
 * ignored, that its warning is hidden, with a Show button.
 * @param {object} arc
 * @returns {string} HTML string
 */
export function buildLastBeatCell(arc) {
    const isEpisode = arcTier(arc) === 'episode';
    let html;
    if (arc.focus === 'paused') {
        const lastBeat = hasLandedBeat(arc)
            ? `<span class="am-cell-sub">${isEpisode
                ? htmlFormat`last scene beat #${formatNumber(arc.lastFulfilledAt)}`
                : htmlFormat`last milestone #${formatNumber(arc.lastFulfilledAt)}`}</span>`
            : '';
        html = `${htmlFormat`Paused at #${formatNumber(arc.pausedAt ?? latestMessageIndex())}`}<span class="am-cell-sub">${htmlLabel("clock stands still")}</span>${lastBeat}`;
    } else if (hasLandedBeat(arc)) {
        html = `#${formatNumber(arc.lastFulfilledAt)}<span class="am-cell-sub">${messagesAgoHtml(arc.lastFulfilledAt)}</span>`;
    } else {
        html = `${htmlLabel("None yet")}<span class="am-cell-sub">${htmlFormat`arc started at #${formatNumber(arcMessageStart(arc))}`}</span>`;
    }
    if (typeof arc.reactivatedAt === 'number' && arc.reactivatedAt > (arc.lastFulfilledAt || 0)) {
        html += `<span class="am-cell-sub">${htmlFormat`reactivated at #${formatNumber(arc.reactivatedAt)}`}</span>`;
    }
    const isIgnoredStall = isStalled(arc, chat.length) && !isStallNudgeShown(arc, chat.length);
    if (isIgnoredStall && !openRulingsOf(arc).length) {
        const hiddenNote = isEpisode
            ? htmlLabel('Stall warning hidden until the next scene beat')
            : htmlLabel('Stall warning hidden until the next milestone');
        html += `<span class="am-cell-sub am-cell-note">${hiddenNote} ·
            <button type="button" class="am-link-btn" data-act="unignore" data-id="${arc.id}">${htmlLabel("Show")}</button></span>`;
    }
    return html;
}

/**
 * The warning area under an active arc: the warning line, then the notice
 * of an episode planned before world facts, '' when nothing needs the player.
 * @param {object} arc
 * @returns {string} HTML string
 */
export function buildArcAlert(arc) {
    if (arc.status !== 'active') return '';
    return buildArcWarning(arc) + buildStyleFieldsNotice(arc);
}

/**
 * The warning line under an active arc: one sentence and its fixes, '' when
 * none applies. An open ruling wins over the rest (as on the progress card),
 * then every beat done, then a stall the player has not ignored.
 * @param {object} arc - An active arc
 * @returns {string} HTML string
 */
function buildArcWarning(arc) {
    const isEpisode = arcTier(arc) === 'episode';

    const openRulings = openRulingsOf(arc);
    if (openRulings.length) {
        // The newest is the one from the latest message; of two from one message, the one stored last.
        let newestRuling = openRulings[0];
        for (const ruling of openRulings) {
            if (ruling.at >= newestRuling.at) newestRuling = ruling;
        }
        const earlierCount = openRulings.length - 1;
        return `<div class="am-alert" role="group" aria-label="${htmlFormat`Warning for ${arc.title}`}">
            <i class="fa-solid fa-gavel" aria-hidden="true"></i>
            <p>${buildRulingSummaryHtml(newestRuling, earlierCount)}</p>
            <div class="am-alert-actions">
                <button type="button" class="menu_button" data-act="replan" data-id="${arc.id}" title="${htmlLabel("Re-plan the rest of this arc; its second step lists your rulings, where you can drop one")}"><i class="fa-solid fa-route" aria-hidden="true"></i> ${htmlLabel("Re-plan")}</button>
            </div></div>`;
    }

    if (areAllRequiredBeatsDone(arc)) {
        const undisclosedCount = (arc.secrets || []).filter(secret => !secret.disclosed).length;
        const doneSentence = isEpisode
            ? (hasSkippedBeats(arc)
                ? htmlLabel('Every scene beat is done or skipped, and the arc is still active.')
                : htmlLabel('Every scene beat is done, and the arc is still active.'))
            : (hasSkippedBeats(arc)
                ? htmlLabel('Every milestone is done or skipped, and the arc is still active.')
                : htmlLabel('Every milestone is done, and the arc is still active.'));
        const secretSentence = undisclosedCount === 0
            ? ''
            : undisclosedCount === 1
                ? ` ${htmlFormat`${formatNumber(undisclosedCount)} undisclosed secret still guarded.`}`
                : ` ${htmlFormat`${formatNumber(undisclosedCount)} undisclosed secrets still guarded.`}`;
        const replanTitle = isEpisode
            ? htmlLabel('Plan new scene beats for this arc from where the story is now')
            : htmlLabel('Plan new milestones for this arc from where the story is now');
        return `<div class="am-alert is-note" role="group" aria-label="${htmlFormat`Note for ${arc.title}`}">
            <i class="fa-solid fa-flag-checkered" aria-hidden="true"></i>
            <p>${doneSentence}${secretSentence}</p>
            <div class="am-alert-actions">
                <button type="button" class="menu_button" data-act="replan" data-id="${arc.id}" title="${replanTitle}"><i class="fa-solid fa-route" aria-hidden="true"></i> ${htmlLabel("Re-plan")}</button>
                <button type="button" class="menu_button" data-act="complete" data-id="${arc.id}" title="${htmlLabel("Leaves the prompt; undo stays available while the Arc Manager is open")}"><i class="fa-solid fa-check" aria-hidden="true"></i> ${htmlLabel("Close arc")}</button>
            </div></div>`;
    }

    if (isStallNudgeShown(arc, chat.length)) {
        const nonOptionalBeats = selectNonOptionalBeats(arc.beats);
        const openCount = nonOptionalBeats.filter(isBeatOpen).length;
        // Messages written since the count started, as the last-beat cell counts them ("246 messages ago"); isStalled keeps its own threshold
        const messagesSince = Math.max(0, latestMessageIndex() - stallCountStart(arc));
        const perBeat = Math.round(arc.estimatedLength / nonOptionalBeats.length);
        const isSpotlit = arc.focus === 'spotlight';
        let spotlitNote = '';
        if (isSpotlit && isEpisode) {
            spotlitNote = openCount === 1
                ? ` ${htmlFormat`It is in the spotlight, so the narrator brings its ${formatNumber(openCount)} open scene beat to a head.`}`
                : ` ${htmlFormat`It is in the spotlight, so the narrator brings its ${formatNumber(openCount)} open scene beats to a head.`}`;
        } else if (isSpotlit) {
            spotlitNote = ` ${htmlLabel('It is in the spotlight, so the narrator brings its current milestone to a head.')}`;
        }
        const spotlightTitle = isEpisode
            ? htmlLabel('Push it to the front: ordered first in the prompt; the stall count restarts')
            : htmlLabel('Push this arc: ordered first with BRING TO A HEAD; the stall count restarts');
        const spotlightButton = isSpotlit
            ? ''
            : `<button type="button" class="menu_button" data-act="spotlight" data-id="${arc.id}" title="${spotlightTitle}"><i class="fa-solid fa-star" aria-hidden="true"></i> ${htmlLabel("Spotlight it")}</button>`;
        const stallSentence = isEpisode
            ? htmlFormat`No scene beat in ${formatNumber(messagesSince)} messages — about one is due every ${formatNumber(perBeat)}.`
            : htmlFormat`No milestone in ${formatNumber(messagesSince)} messages — about one is due every ${formatNumber(perBeat)}.`;
        const ignoreTitle = isEpisode
            ? htmlLabel('Hide this warning until the next scene beat lands or the arc is re-planned')
            : htmlLabel('Hide this warning until the next milestone lands or the arc is re-planned');
        return `<div class="am-alert" role="group" aria-label="${htmlFormat`Warning for ${arc.title}`}">
            <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
            <p>${stallSentence}${spotlitNote}</p>
            <div class="am-alert-actions">
                <button type="button" class="menu_button" data-act="replan" data-id="${arc.id}" title="${htmlLabel("Re-plan the rest of this arc from where the story is now")}"><i class="fa-solid fa-route" aria-hidden="true"></i> ${htmlLabel("Re-plan")}</button>
                ${spotlightButton}
                <button type="button" class="menu_button am-quiet" data-act="ignore" data-id="${arc.id}" title="${ignoreTitle}">${htmlLabel("Ignore")}</button>
            </div></div>`;
    }
    return '';
}

function buildRulingSummaryHtml(ruling, earlierCount) {
    const quote = safeHtml(`<q>${escapeHtml(ruling.text)}</q>`);
    const chose = ruling.chose ? safeHtml(`<q>${escapeHtml(ruling.chose)}</q>`) : null;
    const at = typeof ruling.at === 'number' ? formatNumber(ruling.at) : null;
    if (chose && at) {
        return earlierCount
            ? htmlFormat`You overruled the plan — re-plan? ${quote}, picking ${chose} at #${at}, and ${earlierCount} earlier. Every re-plan follows your rulings as binding.`
            : htmlFormat`You overruled the plan — re-plan? ${quote}, picking ${chose} at #${at}. Every re-plan follows your rulings as binding.`;
    }
    if (chose) {
        return earlierCount
            ? htmlFormat`You overruled the plan — re-plan? ${quote}, picking ${chose}, and ${earlierCount} earlier. Every re-plan follows your rulings as binding.`
            : htmlFormat`You overruled the plan — re-plan? ${quote}, picking ${chose}. Every re-plan follows your rulings as binding.`;
    }
    if (at) {
        return earlierCount
            ? htmlFormat`You overruled the plan — re-plan? ${quote} at #${at}, and ${earlierCount} earlier. Every re-plan follows your rulings as binding.`
            : htmlFormat`You overruled the plan — re-plan? ${quote} at #${at}. Every re-plan follows your rulings as binding.`;
    }
    return earlierCount
        ? htmlFormat`You overruled the plan — re-plan? ${quote}, and ${earlierCount} earlier. Every re-plan follows your rulings as binding.`
        : htmlFormat`You overruled the plan — re-plan? ${quote}. Every re-plan follows your rulings as binding.`;
}

/**
 * The notice of an episode planned before world facts: its directives,
 * anti-patterns and tone are stored but no longer sent (ADR-0009). Such an
 * arc has no worldFacts key at all; a fresh or re-planned episode has the
 * list, even an empty one, and its tone was never sent, so it gets none. A
 * re-plan gives the list, so there is no button of its own. Acts and sagas
 * never sent those fields and get none.
 * @param {object} arc - An active arc
 * @returns {string} HTML string, '' when the notice does not apply
 */
function buildStyleFieldsNotice(arc) {
    if (arcTier(arc) !== 'episode' || Array.isArray(arc.worldFacts)) return '';
    const hasStyleFields = (arc.directives || []).length || (arc.antiPatterns || []).length || arc.tone;
    if (!hasStyleFields) return '';
    return `<div class="am-alert is-note" role="group" aria-label="${htmlFormat`Note for ${arc.title}`}">
            <i class="fa-solid fa-circle-info" aria-hidden="true"></i>
            <p>${htmlLabel("Its directives, rules and tone are no longer sent to the narrator. Re-plan it to give it world facts instead.")}</p></div>`;
}

/**
 * What the narrator gets from an active arc, by tier and focus, as the
 * prompt sections build it (injection/builder.js): one sentence after
 * "The narrator gets:".
 * @param {object} arc
 * @returns {string} HTML string
 */
export function describeWhatNarratorGets(arc) {
    const isEpisode = arcTier(arc) === 'episode';
    if (arc.focus === 'paused') {
        return isEpisode
            ? htmlLabel('one line saying the arc exists and is set aside. Its scene beats are not checked and its clock stands still.')
            : htmlLabel('one line saying the arc exists and is set aside. Its milestones are not checked and its clock stands still.');
    }
    if (arc.focus === 'background') {
        const titleOnly = safeHtml(`<strong>${htmlLabel('title only')}</strong>`);
        return isEpisode
            ? htmlFormat`its ${titleOnly}, with orders to keep it off-screen unless your character goes to it or brings it up. Its scene beats still land when you play the thread.`
            : htmlFormat`its ${titleOnly}, with orders to keep it off-screen unless your character goes to it or brings it up. Its milestones still land when you play the thread.`;
    }
    const premiseHtml = safeHtml(describePremiseAndWorldFacts(arcWorldFacts(arc).length));
    const lists = describePlanLists(arc);
    if (isEpisode) {
        const hasActiveBeat = (arc.beats || []).some(beat => beat.status === 'active');
        if (hasActiveBeat) {
            const pressureHtml = safeHtml(`<strong>${htmlLabel("the current scene beat's pressure")}</strong>`);
            return lists
                ? htmlFormat`${premiseHtml} and ${pressureHtml}, with pacing rules, plus ${safeHtml(lists)}.`
                : htmlFormat`${premiseHtml} and ${pressureHtml}, with pacing rules.`;
        }
        const lingerHtml = safeHtml(`<strong>${htmlLabel('a linger note')}</strong>`);
        return lists
            ? htmlFormat`${premiseHtml} and ${lingerHtml} (no scene beat is active), with pacing rules, plus ${safeHtml(lists)}.`
            : htmlFormat`${premiseHtml} and ${lingerHtml} (no scene beat is active), with pacing rules.`;
    }
    // Only the current milestone presses (ADR-0010); later ones wait their turn.
    const hasPressure = Boolean(currentMilestone(arc)?.pressure);
    if (arc.focus === 'spotlight') {
        const pressureHtml = safeHtml(`<strong>${hasPressure
            ? htmlLabel("the current milestone's pressure to bring to a head")
            : htmlLabel('no pressure to bring to a head')}</strong>`);
        return lists
            ? htmlFormat`${premiseHtml} and ${pressureHtml}, plus ${safeHtml(lists)}. No milestone is named as a target.`
            : htmlFormat`${premiseHtml} and ${pressureHtml}. No milestone is named as a target.`;
    }
    const pressureHtml = safeHtml(`<strong>${hasPressure
        ? htmlLabel("the current milestone's pressure")
        : htmlLabel('no pressure')}</strong>`);
    return htmlFormat`${premiseHtml} and ${pressureHtml}, as mood. No secrets, triggers or clues.`;
}

/** "its premise", or "its premise, 2 world facts" when the section prints any */
function describePremiseAndWorldFacts(printedFactCount) {
    if (!printedFactCount) return htmlLabel('its premise');
    return printedFactCount === 1
        ? htmlFormat`its premise, ${formatNumber(printedFactCount)} world fact`
        : htmlFormat`its premise, ${formatNumber(printedFactCount)} world facts`;
}

/** "2 secrets as its phase allows, 1 trigger and 3 clues to plant", '' when all are done */
function describePlanLists(arc) {
    const secretCount = (arc.secrets || []).filter(secret => !secret.disclosed).length;
    const triggerCount = (arc.triggers || []).filter(trigger => !trigger.fired).length;
    const clueCount = (arc.foreshadowing || []).filter(clue => !clue.planted).length;
    const parts = [];
    if (secretCount) {
        parts.push(secretCount === 1
            ? htmlFormat`${formatNumber(secretCount)} secret as its phase allows`
            : htmlFormat`${formatNumber(secretCount)} secrets as its phase allows`);
    }
    if (triggerCount) {
        parts.push(triggerCount === 1
            ? htmlFormat`${formatNumber(triggerCount)} trigger`
            : htmlFormat`${formatNumber(triggerCount)} triggers`);
    }
    if (clueCount) {
        parts.push(clueCount === 1
            ? htmlFormat`${formatNumber(clueCount)} clue to plant`
            : htmlFormat`${formatNumber(clueCount)} clues to plant`);
    }
    if (!parts.length) return '';
    if (parts.length === 1) return parts[0];
    if (parts.length === 2) return htmlFormat`${safeHtml(parts[0])} and ${safeHtml(parts[1])}`;
    return htmlFormat`${safeHtml(parts[0])}, ${safeHtml(parts[1])} and ${safeHtml(parts[2])}`;
}

/**
 * The past arcs table: each with how it ended, its read-only strip, its
 * last beat and Reactivate.
 * @param {object[]} pastArcs
 * @param {{ expanded: Set<string>, revealed: Set<string> }} view
 * @returns {string} HTML string
 */
function buildPastTable(pastArcs, view) {
    if (!pastArcs.length) return `<p class="am-hint am-past-none">${htmlLabel('No completed or abandoned arcs yet.')}</p>`;
    const newestFirst = [...pastArcs].sort((first, second) => (Date.parse(second.createdAt) || 0) - (Date.parse(first.createdAt) || 0));
    const kind = beatKindOf(pastArcs);
    return `<table class="am-table" aria-label="${htmlLabel("Past arcs")}">
        <thead><tr><th scope="col">${htmlLabel("Arc")}</th><th scope="col" class="c-tier">${htmlLabel("Tier")}</th><th scope="col" class="c-phase">${htmlLabel("Ended")}</th>
        <th scope="col" class="c-beats">${beatsColumnHeader(kind)}</th><th scope="col" class="c-last">${lastBeatColumnHeader(kind)}</th><th scope="col" class="c-menu"><span class="sr">${htmlLabel("Actions")}</span></th></tr></thead>
        ${newestFirst.map(arc => buildPastArc(arc, view)).join('')}</table>`;
}

/**
 * One past arc's row and its detail row.
 * @param {object} arc
 * @param {{ expanded: Set<string>, revealed: Set<string> }} view
 * @returns {string} HTML string
 */
export function buildPastArc(arc, view) {
    const isExpanded = view.expanded.has(arc.id);
    const ended = arc.status === 'completed'
        ? `<span class="am-ended"><i class="fa-solid fa-check" aria-hidden="true"></i>${htmlLabel('Completed')}</span>`
        : `<span class="am-ended"><i class="fa-solid fa-xmark" aria-hidden="true"></i>${htmlLabel('Abandoned')}</span>`;
    const lastBeat = hasLandedBeat(arc)
        ? `#${formatNumber(arc.lastFulfilledAt)}<span class="am-cell-sub">${messagesAgoHtml(arc.lastFulfilledAt)}</span>`
        : `${htmlLabel('None')}<span class="am-cell-sub">${htmlFormat`started at #${formatNumber(arcMessageStart(arc))}`}</span>`;
    const startedNum = formatNumber(arcMessageStart(arc));
    const plannedDate = arc.createdAt
        ? new Date(arc.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
        : '';
    const sublineText = plannedDate
        ? htmlFormat`planned ${plannedDate} · from #${startedNum}`
        : htmlFormat`from #${startedNum}`;
    const subline = `<span class="am-arc-sub">${sublineText}</span>`;
    const context = { activeArcs: [], pendingMarks: [], view };
    return `<tbody class="am-arc ${isExpanded ? 'is-open' : ''}" id="am-arc-${arc.id}" data-id="${arc.id}">
    <tr class="am-row">
        <td class="c-arc">${buildExpandButton(arc, isExpanded, subline)}</td>
        <td class="c-tier">${htmlTierLabel(arcTier(arc))}</td>
        <td class="c-phase">${ended}</td>
        <td class="c-beats">${buildBeatStrip(arc, [], false)}</td>
        <td class="c-last">${lastBeat}</td>
        <td class="c-menu"><button type="button" class="menu_button" data-act="reactivate" data-id="${arc.id}"
            title="${htmlLabel("Back into the prompt in normal focus, with its beats as they stand; the phase and stall counts restart")}">
            <i class="fa-solid fa-rotate-left" aria-hidden="true"></i> ${htmlLabel("Reactivate")}</button></td>
    </tr>
    <tr class="am-detail-row" id="am-detail-${arc.id}" ${isExpanded ? '' : 'hidden'}><td colspan="6">${isExpanded ? buildArcDetail(arc, context) : ''}</td></tr>
    </tbody>`;
}

function seedsToggleButtonContent(isShown, providerLabel) {
    let labelHtml;
    if (providerLabel) {
        labelHtml = isShown
            ? htmlFormat`Hide seeds (${providerLabel})`
            : htmlFormat`Show seeds (${providerLabel})`;
    } else {
        labelHtml = isShown
            ? htmlLabel('Hide seeds')
            : htmlLabel('Show seeds');
    }
    return `<i class="fa-solid fa-seedling" aria-hidden="true"></i> ${labelHtml}`;
}

/**
 * The expanded detail of an arc: what the narrator gets (active arcs), the
 * Reveal switch, the beats with their status control, the title and premise
 * editor, and behind the switch the secrets, clues and triggers and the
 * JSON editor (hidden until opened from the menu). Everything that shows
 * plan text carries `am-plan-only`, so the switch hides it by CSS.
 * @param {object} arc
 * @param {{ activeArcs: object[], pendingMarks: object[], view: { revealed: Set<string>, seedsShown?: Set<string> } }} context
 * @returns {string} HTML string
 */
export function buildArcDetail(arc, context) {
    const isReadOnly = arc.status !== 'active';
    const isEpisode = arcTier(arc) === 'episode';
    const isRevealed = context.view.revealed.has(arc.id);
    const seedsShown = context.view.seedsShown ?? new Set();
    const creativeSeedsText = typeof arc.creativeSeeds?.text === 'string' ? arc.creativeSeeds.text : '';
    const hasSeeds = Boolean(creativeSeedsText.trim());
    const providerLabel = hasSeeds && typeof arc.creativeSeeds?.provider === 'string'
        ? arc.creativeSeeds.provider.trim()
        : '';
    const isSeedsShown = hasSeeds && seedsShown.has(arc.id);
    const seedsButton = hasSeeds
        ? `<button type="button" class="menu_button am-seeds-btn" data-act="toggle-seeds" data-id="${arc.id}" aria-expanded="${isSeedsShown ? 'true' : 'false'}" title="${htmlLabel('View the creative seeds used to plan this arc (does not reveal the plan)')}">${seedsToggleButtonContent(isSeedsShown, providerLabel)}</button>`
        : '';
    const seedsSection = hasSeeds
        ? `<section class="am-sec am-sec-wide am-seeds-sec" data-seeds-sec="${arc.id}" ${isSeedsShown ? '' : 'hidden'} aria-labelledby="am-seedsh-${arc.id}">
                <h3 id="am-seedsh-${arc.id}">${htmlLabel('Creative seeds')}${providerLabel ? ` <span class="muted">· ${escapeHtml(providerLabel)}</span>` : ''}</h3>
                <p class="am-hint">${htmlLabel('Planning inspiration used when this arc was generated — never sent to the narrator.')}</p>
                <pre class="am-seeds-text">${escapeHtml(creativeSeedsText)}</pre>
            </section>`
        : '';
    const secretCount = (arc.secrets || []).length;
    const clueCount = (arc.foreshadowing || []).length;
    const triggerCount = (arc.triggers || []).length;
    const secretsPhrase = secretCount === 1
        ? htmlFormat`${formatNumber(secretCount)} secret`
        : htmlFormat`${formatNumber(secretCount)} secrets`;
    const cluesPhrase = clueCount === 1
        ? htmlFormat`${formatNumber(clueCount)} clue`
        : htmlFormat`${formatNumber(clueCount)} clues`;
    const triggersPhrase = triggerCount === 1
        ? htmlFormat`${formatNumber(triggerCount)} trigger`
        : htmlFormat`${formatNumber(triggerCount)} triggers`;
    const spoilersHint = htmlFormat`Spoilers. The premise, every pressure and fulfillment, ${safeHtml(secretsPhrase)}, ${safeHtml(cluesPhrase)} and ${safeHtml(triggersPhrase)} stay hidden until you switch this on.`;
    const gets = isReadOnly
        ? ''
        : `<p class="am-gets" data-gets="${arc.id}"><span class="lead">${htmlLabel("The narrator gets:")}</span> ${describeWhatNarratorGets(arc)}</p>`;
    const statusNote = isReadOnly ? '' : `<p class="am-inline-msg" data-beats-msg="${arc.id}" role="status"></p>`;
    const beatsHeading = isEpisode
        ? `${htmlLabel('Scene beats')} <span class="muted">· ${htmlLabel('in order, one active at a time')}</span>`
        : `${htmlLabel('Milestones')} <span class="muted">· ${htmlLabel('in order, the first open one presses')}</span>`;
    const planListsNote = isReadOnly
        ? htmlLabel('done items leave the prompt')
        : htmlLabel('done items leave the prompt; each toggle costs one prompt-cache miss');
    const jsonSection = isReadOnly ? '' : `<section class="am-sec am-sec-wide am-plan-only" data-json-sec="${arc.id}" hidden aria-labelledby="am-jh-${arc.id}">
                <h3 id="am-jh-${arc.id}">${htmlLabel("Edit as JSON")}</h3>
                <form class="am-form" data-json-form="${arc.id}">
                    <p class="am-hint">${htmlLabel("id, status, tier, focus, the message counters and your rulings are kept as stored, whatever you write here.")}</p>
                    <label for="am-json-${arc.id}" class="sr">${htmlLabel("Arc JSON")}</label>
                    <textarea class="text_pole am-json" id="am-json-${arc.id}" rows="18" spellcheck="false"></textarea>
                    <div class="am-actions">
                        <button type="submit" class="menu_button"><i class="fa-solid fa-floppy-disk" aria-hidden="true"></i> ${htmlLabel("Save")}</button>
                        <button type="button" class="menu_button" data-act="json-cancel" data-id="${arc.id}">${htmlLabel("Cancel")}</button>
                        <span class="am-inline-msg" role="status"></span>
                    </div>
                </form>
            </section>`;

    return `<div class="am-detail ${isRevealed ? 'is-revealed' : ''}" data-detail="${arc.id}">
        ${gets}
        <div class="am-detail-bar">
            <label class="am-switch"><input type="checkbox" role="switch" data-reveal="${arc.id}" ${isRevealed ? 'checked' : ''}>
                <span class="am-switch-track" aria-hidden="true"></span>${htmlLabel("Reveal plan")} <span class="am-switch-state">${isRevealed ? htmlLabel('shown') : htmlLabel('hidden')}</span></label>
            <p class="am-hint am-hidden-only">${spoilersHint}</p>
            <p class="am-hint am-plan-only">${htmlLabel("The plan of this arc is shown. It is hidden again when the Arc Manager closes.")}</p>
            ${seedsButton}
        </div>
        ${seedsSection}
        <div class="am-detail-grid">
            <section class="am-sec" aria-labelledby="am-bh-${arc.id}">
                <h3 id="am-bh-${arc.id}">${beatsHeading}</h3>
                <ol class="am-beats" data-beats="${arc.id}">${(arc.beats || []).map((beat, index) => buildBeatItem(arc, beat, index, isReadOnly)).join('')}</ol>
                ${statusNote}
            </section>
            <section class="am-sec" aria-labelledby="am-ph-${arc.id}">
                <h3 id="am-ph-${arc.id}">${htmlLabel("Title and premise")}</h3>
                ${isReadOnly ? buildTitleAndPremiseText(arc) : buildTitleAndPremiseForm(arc)}
            </section>
            <section class="am-sec am-sec-wide am-plan-only" aria-labelledby="am-sh-${arc.id}">
                <h3 id="am-sh-${arc.id}">${htmlLabel("Secrets, clues and triggers")} <span class="muted">· ${planListsNote}</span></h3>
                <div class="am-plan-lists" data-plan-lists="${arc.id}">${Object.keys(PLAN_ITEM_LISTS).map(list => buildPlanList(arc, list, context.pendingMarks, isReadOnly)).join('')}</div>
            </section>
            ${jsonSection}
        </div>
    </div>`;
}

/**
 * The beat's status as a segmented control: pending, active, skipped and done
 * for a scene beat, open, skipped and done for a milestone; disabled while
 * locked. Setting a skipped beat open makes it open again (setBeatStatusByHand).
 * @returns {string} HTML string
 */
function buildBeatStatusControl(arc, beat, index) {
    const isEpisode = arcTier(arc) === 'episode';
    const statuses = isEpisode ? ['pending', 'active', 'skipped', 'completed'] : ['active', 'skipped', 'completed'];
    const isLocked = beat.status === 'locked';
    const options = statuses.map(status => `<label class="am-seg-opt"><input type="radio" name="am-bs-${arc.id}-${escapeHtml(beat.id)}" value="${status}" data-beat-status="${arc.id}" data-beat="${escapeHtml(beat.id)}" ${beat.status === status ? 'checked' : ''} ${isLocked ? 'disabled' : ''}>${escapeHtml(beatStatusWord(arc, status))}</label>`).join('');
    const legend = isEpisode
        ? htmlFormat`Status of scene beat ${index + 1}`
        : htmlFormat`Status of milestone ${index + 1}`;
    return `<fieldset class="am-seg" ${isLocked ? `title="${htmlLabel("Locked: waits for an earlier scene beat")}"` : ''}><legend class="sr">${legend}</legend>${options}</fieldset>`;
}

/** The line after a beat's name: its phase, optional, current, skipped, waiting for an earlier beat */
function describeBeat(arc, beat) {
    const parts = [phaseLabel(beat.phase)];
    if (beat.optional) parts.push(uiLabel('optional'));
    if (arc.status === 'active' && arcTier(arc) !== 'episode' && currentMilestone(arc) === beat) {
        // Only normal and spotlight focus print the pressure (buildArcSection).
        const reachesNarrator = arc.focus === 'normal' || arc.focus === 'spotlight';
        parts.push(reachesNarrator ? uiLabel('current, its pressure reaches the narrator') : uiLabel('current'));
    }
    if (beat.status === 'skipped') parts.push(uiLabel('skipped — the story moved past it'));
    if (beat.status === 'locked') parts.push(uiLabel('waits for an earlier scene beat'));
    return parts.join(' · ');
}

/**
 * One beat of the detail: name, phase, status control, the edit and delete
 * buttons (plan shown only), and its pressure and fulfillment (plan shown
 * only).
 * @returns {string} HTML string
 */
function buildBeatItem(arc, beat, index, isReadOnly) {
    const isEpisode = arcTier(arc) === 'episode';
    const control = isReadOnly
        ? `<span class="am-beat-meta am-beat-state">${escapeHtml(beatStatusWord(arc, beat.status))}</span>`
        : buildBeatStatusControl(arc, beat, index);
    const editAria = isEpisode ? htmlFormat`Edit scene beat ${index + 1}` : htmlFormat`Edit milestone ${index + 1}`;
    const deleteAria = isEpisode ? htmlFormat`Delete scene beat ${index + 1}` : htmlFormat`Delete milestone ${index + 1}`;
    const deleteTitle = isEpisode
        ? htmlLabel('Delete this scene beat (undo while the Arc Manager is open)')
        : htmlLabel('Delete this milestone (undo while the Arc Manager is open)');
    const tools = isReadOnly ? '' : `<span class="am-beat-tools am-plan-only">
            <button type="button" class="menu_button am-icon-btn" data-act="beat-edit" data-id="${arc.id}" data-beat="${escapeHtml(beat.id)}" aria-label="${editAria}" title="${htmlLabel("Edit pressure and fulfillment")}"><i class="fa-solid fa-pen" aria-hidden="true"></i></button>
            <button type="button" class="menu_button am-icon-btn" data-act="beat-delete" data-id="${arc.id}" data-beat="${escapeHtml(beat.id)}" aria-label="${deleteAria}" title="${deleteTitle}"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>
        </span>`;
    const beatName = isEpisode
        ? htmlFormat`Scene beat ${index + 1}`
        : htmlFormat`Milestone ${index + 1}`;
    return `<li class="am-beat" data-beat-li="${escapeHtml(beat.id)}">
        <div class="am-beat-row">
            <span class="am-beat-name">${beatName}</span>
            <span class="am-beat-meta">${escapeHtml(describeBeat(arc, beat))}</span>
            ${control}${tools}
        </div>
        <dl class="am-beat-text am-plan-only">
            <div><dt>${htmlLabel("Pressure")}</dt><dd data-f="pressure">${escapeHtml(beat.pressure || '')}</dd></div>
            <div><dt>${htmlLabel("Fulfilled when")}</dt><dd data-f="intention">${escapeHtml(beat.intention || '')}</dd></div>
            ${buildClosedByRow(beat)}
        </dl>
    </li>`;
}

/**
 * Why a recognised beat closed: the reply watcher's two quotes from the
 * story, the change and a character's reaction to it in a later message
 * (completionRecord). Nothing for a beat that is open, was closed by hand,
 * or was closed before the quotes were kept (2026-12-03); a re-plan drops
 * the record of a kept beat, and the quotes with it.
 * @param {object} beat
 * @returns {string} HTML string
 */
function buildClosedByRow(beat) {
    const completion = beat.completion;
    if (beat.status !== 'completed' || !completion?.eventQuote || !completion?.uptakeQuote) return '';
    return `<div><dt>${htmlFormat`Closed at #${formatNumber(completion.at)}`}</dt><dd data-f="closed-by">“${escapeHtml(completion.eventQuote)}” <span class="muted">${htmlLabel("then, in a later message:")}</span> “${escapeHtml(completion.uptakeQuote)}”</dd></div>`;
}

/**
 * The inline editor of one beat's pressure and fulfillment.
 * @returns {string} HTML string
 */
export function buildBeatEditor(arc, beat) {
    const key = `${arc.id}-${beat.id}`;
    const saveLabel = arcTier(arc) === 'episode'
        ? htmlLabel('Save scene beat')
        : htmlLabel('Save milestone');
    return `<form class="am-form am-beat-editor am-plan-only" data-beat-form="${arc.id}" data-beat="${escapeHtml(beat.id)}">
        <label for="am-bp-${escapeHtml(key)}">${htmlLabel("Pressure")} <span class="muted">· ${htmlLabel('with the knowledge tracker on, the only part the narrator sees')}</span></label>
        <textarea class="text_pole" id="am-bp-${escapeHtml(key)}" name="pressure" rows="2">${escapeHtml(beat.pressure || '')}</textarea>
        <label for="am-bi-${escapeHtml(key)}">${htmlLabel("Fulfilled when")} <span class="muted">· ${htmlLabel('one on-screen moment, past tense')}</span></label>
        <textarea class="text_pole" id="am-bi-${escapeHtml(key)}" name="intention" rows="2">${escapeHtml(beat.intention || '')}</textarea>
        <div class="am-actions">
            <button type="submit" class="menu_button"><i class="fa-solid fa-floppy-disk" aria-hidden="true"></i> ${saveLabel}</button>
            <button type="button" class="menu_button" data-act="beat-cancel">${htmlLabel("Cancel")}</button>
            <span class="am-inline-msg" role="status"></span>
        </div>
    </form>`;
}

/**
 * The title and premise editor of an active arc. The title is no spoiler and
 * shows always; the premise only with the plan shown. Save and Revert stay
 * disabled until something was typed.
 * @param {object} arc
 * @returns {string} HTML string
 */
export function buildTitleAndPremiseForm(arc) {
    return `<form class="am-form" data-pitch="${arc.id}">
        <label for="am-pt-${arc.id}">${htmlLabel("Title")}</label>
        <input type="text" class="text_pole" id="am-pt-${arc.id}" name="title" value="${escapeHtml(arc.title)}" autocomplete="off">
        <div class="am-plan-only am-form">
            <label for="am-pp-${arc.id}">${htmlLabel("Premise")}</label>
            <textarea class="text_pole" id="am-pp-${arc.id}" name="premise" rows="4">${escapeHtml(arc.premise || '')}</textarea>
        </div>
        <p class="am-hint am-hidden-only">${htmlLabel("The premise is part of the plan: reveal the plan to read or edit it.")}</p>
        <div class="am-actions">
            <button type="submit" class="menu_button" disabled><i class="fa-solid fa-floppy-disk" aria-hidden="true"></i> ${htmlLabel("Save")}</button>
            <button type="button" class="menu_button" data-act="pitch-revert" data-id="${arc.id}" disabled>${htmlLabel("Revert")}</button>
            <span class="am-inline-msg" role="status"></span>
        </div>
    </form>`;
}

function buildTitleAndPremiseText(arc) {
    return `<p class="am-pitch-title"><b>${escapeHtml(arc.title)}</b></p>
        <p class="am-plan-only am-pitch-premise">${escapeHtml(arc.premise || '')}</p>
        <p class="am-hint am-hidden-only">${htmlLabel("The premise is part of the plan: reveal the plan to read it.")}</p>`;
}

/**
 * One plan list (secrets, clues or triggers) with a checkbox per item.
 * Items the narrator reported and whose mark waits in the queue (ADR-0005)
 * come first, each with when it was reported and Drop report; then the
 * open ones, then the done ones.
 * @param {object} arc
 * @param {'secrets'|'foreshadowing'|'triggers'} list
 * @param {object[]} pendingMarks - The chat's queued marks, all arcs
 * @param {boolean} isReadOnly - A past arc: no toggles, no reports
 * @returns {string} HTML string
 */
export function buildPlanList(arc, list, pendingMarks, isReadOnly) {
    const config = PLAN_ITEM_LISTS[list];
    const items = arc[list] || [];
    const doneCount = items.filter(item => item[config.flag]).length;
    const listMarks = isReadOnly ? [] : waitingMarksOf(arc, pendingMarks).filter(mark => mark.list === list);
    const markOf = itemId => listMarks.find(mark => mark.id === itemId);
    const rankOf = item => {
        if (item[config.flag]) return 2;
        if (markOf(item.id)) return 0;
        return 1;
    };
    const sortedItems = [...items].sort((first, second) => rankOf(first) - rankOf(second));

    let body = `<p class="am-hint">${htmlLabel('None in this plan.')}</p>`;
    if (items.length) {
        body = `<ul>${sortedItems.map(item => {
            const mark = markOf(item.id);
            const waitingLine = mark
                ? `<p class="am-waiting"><span><i class="fa-solid fa-hourglass-half" aria-hidden="true"></i>${buildPlanMarkWaitingHtml(list, mark)}</span>
                <button type="button" class="am-link-btn" data-act="drop-report" data-id="${arc.id}" data-list="${list}" data-item="${escapeHtml(item.id)}">${htmlLabel("Drop report")}</button></p>`
                : '';
            return `<li><label class="am-check"><input type="checkbox" data-plan="${arc.id}" data-list="${list}" data-item="${escapeHtml(item.id)}" ${item[config.flag] ? 'checked' : ''} ${isReadOnly ? 'disabled' : ''}>
            <span class="am-check-text">${escapeHtml(config.text(item))}</span></label>${waitingLine}</li>`;
        }).join('')}</ul>`;
    }
    return `<div class="am-plan-list" data-plan-list="${arc.id}:${list}">
        <h4>${config.label()} <span class="muted">· ${buildPlanListCountHtml(list, doneCount, items.length, listMarks.length)}</span></h4>${body}</div>`;
}

function buildPlanMarkWaitingHtml(list, mark) {
    const at = formatNumber(mark.at);
    if (list === 'secrets') {
        return htmlFormat`Reported as revealed at #${at}, waiting to be applied`;
    }
    if (list === 'foreshadowing') {
        // A clue claim waits for the knowledge tracker's check first (flushPendingMarks).
        if (isKnowledgeTrackerEnabled()) {
            return mark.confirmed
                ? htmlFormat`Reported as planted at #${at}, found in the message, waiting to be applied`
                : htmlFormat`Reported as planted at #${at}, waiting for the knowledge tracker to find it in the message`;
        }
        return htmlFormat`Reported as planted at #${at}, waiting to be applied`;
    }
    return htmlFormat`Reported as happened at #${at}, waiting to be applied`;
}

function buildPlanListCountHtml(list, doneCount, totalCount, waitingCount) {
    if (list === 'secrets') {
        return waitingCount
            ? htmlFormat`${doneCount} of ${totalCount} revealed · ${waitingCount} waiting`
            : htmlFormat`${doneCount} of ${totalCount} revealed`;
    }
    if (list === 'foreshadowing') {
        return waitingCount
            ? htmlFormat`${doneCount} of ${totalCount} planted · ${waitingCount} waiting`
            : htmlFormat`${doneCount} of ${totalCount} planted`;
    }
    return waitingCount
        ? htmlFormat`${doneCount} of ${totalCount} happened · ${waitingCount} waiting`
        : htmlFormat`${doneCount} of ${totalCount} happened`;
}

// ─── Patching the open popup ────────────────────────────────────────────────

/** The popup's root element, or null when it is not open */
function managerRoot() {
    return document.getElementById('story-arc-manager');
}

function contextOfSession() {
    const activeArcs = getArcs().filter(arc => arc.status === 'active');
    return { activeArcs, pendingMarks: pendingMarksOfChat(), view: viewOfSession() };
}

/** Rewrite the head summary, the past count and the undo button */
function refreshFrame() {
    const root = managerRoot();
    if (!root) return;
    const context = contextOfSession();
    root.querySelector('#am-summary').innerHTML = buildSummary(context.activeArcs);
    root.querySelector('#am-plan-new').hidden = !context.activeArcs.length;
    root.querySelector('#am-past-count').textContent = buildPastCount(getArcs().filter(arc => arc.status !== 'active'));
    renderUndoButton();
}

/**
 * Reconcile and re-render the open Arc Manager popup after an external change
 * (for example from an ST-Copilot tool). Safe no-op when closed or without a DOM.
 */
export function refreshArcManagerIfOpen() {
    if (!session || typeof document === 'undefined') return;
    const root = managerRoot();
    if (!root) return;
    hideTip();

    const allArcs = getArcs();
    const existingIds = new Set(allArcs.map(arc => arc.id));
    for (const id of [...session.expanded]) {
        if (!existingIds.has(id)) session.expanded.delete(id);
    }
    for (const id of [...session.revealed]) {
        if (!existingIds.has(id)) session.revealed.delete(id);
    }
    for (const id of [...session.seedsShown]) {
        if (!existingIds.has(id)) session.seedsShown.delete(id);
    }

    const activeArcs = allArcs.filter(arc => arc.status === 'active');
    const activeById = new Map(activeArcs.map(arc => [arc.id, arc]));
    session.activeOrder = session.activeOrder.filter(id => activeById.has(id));
    const newlyActiveArcs = activeArcs.filter(arc => !session.activeOrder.includes(arc.id));
    for (const arc of sortActiveArcs(newlyActiveArcs)) {
        const merged = sortActiveArcs([
            ...session.activeOrder.map(id => activeById.get(id)).filter(Boolean),
            arc,
        ]);
        session.activeOrder.splice(merged.findIndex(candidate => candidate.id === arc.id), 0, arc.id);
    }

    const context = contextOfSession();
    const activeContainer = root.querySelector('#am-active');
    if (activeContainer) {
        const orderedActiveArcs = context.view.activeOrder.map(id => activeById.get(id)).filter(Boolean);
        activeContainer.innerHTML = buildActiveTable(orderedActiveArcs, allArcs, context.pendingMarks, context.view);
    }
    const pastContainer = root.querySelector('#am-past-wrap');
    if (pastContainer) {
        pastContainer.innerHTML = buildPastTable(allArcs.filter(arc => arc.status !== 'active'), context.view);
    }
    refreshFrame();
}

/**
 * Patch one arc in place after a change: the row's cells, the warning line
 * and the parts of an open detail a change touches. Editors and their typed
 * text stay; focus stays where it was or moves to the arc's title.
 * @param {string} arcId
 */
function patchArc(arcId) {
    const root = managerRoot();
    const arc = getArcById(arcId);
    const body = root?.querySelector(`#am-arc-${CSS.escape(arcId)}`);
    if (!arc || !body) return;
    const context = contextOfSession();
    const row = body.querySelector('.am-row');
    row.querySelector('.am-title').textContent = arc.title;
    // The tooltip points at a cell about to be replaced
    hideTip();
    if (arc.status !== 'active') {
        row.querySelector('.c-beats').innerHTML = buildBeatStrip(arc, [], false);
        return;
    }

    row.querySelector('[data-act="menu"]').setAttribute('aria-label', uiFormat`More actions for ${arc.title}`);
    row.querySelector('legend').textContent = uiFormat`Focus of ${arc.title}`;
    row.querySelector('.c-phase').innerHTML = buildPhaseCell(arc);
    const focusedBeat = row.querySelector('.c-beats').contains(document.activeElement) ? document.activeElement.dataset.beat : null;
    row.querySelector('.c-beats').innerHTML = buildBeatStrip(arc, context.pendingMarks, true);
    if (focusedBeat) row.querySelector(`.am-cell[data-beat="${CSS.escape(focusedBeat)}"]`)?.focus();
    const hadLastFocus = row.querySelector('.c-last').contains(document.activeElement);
    row.querySelector('.c-last').innerHTML = buildLastBeatCell(arc);
    if (hadLastFocus) row.querySelector('.am-expand').focus();
    const focusInput = row.querySelector(`input[data-focus][value="${arc.focus}"]`);
    if (focusInput) focusInput.checked = true;

    const alertRow = body.querySelector('.am-alert-row');
    const alert = buildArcAlert(arc);
    const wasShown = !alertRow.hidden;
    const hadAlertFocus = alertRow.contains(document.activeElement);
    alertRow.hidden = !alert;
    alertRow.classList.toggle('is-new', !!alert && !wasShown);
    alertRow.firstElementChild.innerHTML = alert;
    if (hadAlertFocus && !alert) row.querySelector('.am-expand').focus();

    patchDetail(arc, context);
}

/** Patch the parts of an open detail a status change touches; editors and typed text stay. */
function patchDetail(arc, context) {
    const detail = managerRoot()?.querySelector(`[data-detail="${CSS.escape(arc.id)}"]`);
    if (!detail) return;
    const gets = detail.querySelector('[data-gets]');
    if (gets) gets.innerHTML = `<span class="lead">${htmlLabel("The narrator gets:")}</span> ${describeWhatNarratorGets(arc)}`;
    for (const beat of arc.beats || []) {
        const item = detail.querySelector(`[data-beat-li="${CSS.escape(beat.id)}"]`);
        if (!item) continue;
        for (const input of item.querySelectorAll('input[data-beat-status]')) {
            input.checked = input.value === beat.status;
            input.disabled = beat.status === 'locked';
        }
        item.querySelector('.am-beat-meta').textContent = describeBeat(arc, beat);
    }
    const lists = detail.querySelector('[data-plan-lists]');
    if (lists && !lists.contains(document.activeElement)) {
        lists.innerHTML = Object.keys(PLAN_ITEM_LISTS).map(list => buildPlanList(arc, list, context.pendingMarks, false)).join('');
    }
}

/**
 * Rebuild an arc's whole tbody in the table its status belongs to: after
 * complete, abandon, reactivate, and an undo. The arc keeps its place in
 * the active order; expanded and revealed stay as they were.
 * @param {string} arcId
 */
function placeArc(arcId) {
    const root = managerRoot();
    const arc = getArcById(arcId);
    if (!root || !arc) return;
    root.querySelector(`#am-arc-${CSS.escape(arcId)}`)?.remove();

    if (arc.status === 'active' && !session.activeOrder.includes(arcId)) {
        const sorted = sortActiveArcs([...session.activeOrder.map(id => getArcById(id)).filter(Boolean), arc]);
        session.activeOrder.splice(sorted.findIndex(candidate => candidate.id === arcId), 0, arcId);
    }
    if (arc.status !== 'active') {
        session.activeOrder = session.activeOrder.filter(id => id !== arcId);
    }

    const context = contextOfSession();
    const allArcs = getArcs();
    const activeTable = root.querySelector('#am-active table');
    if (arc.status === 'active' && activeTable) {
        const holder = document.createElement('table');
        holder.innerHTML = buildActiveArc(arc, context);
        const nextId = session.activeOrder.slice(session.activeOrder.indexOf(arcId) + 1).find(id => root.querySelector(`#am-arc-${CSS.escape(id)}`));
        const nextBody = nextId ? root.querySelector(`#am-arc-${CSS.escape(nextId)}`) : null;
        activeTable.insertBefore(holder.firstElementChild, nextBody);
    } else if (arc.status === 'active' || !context.activeArcs.length) {
        root.querySelector('#am-active').innerHTML = buildActiveTable(context.activeArcs, allArcs, context.pendingMarks, context.view);
    }
    root.querySelector('#am-past-wrap').innerHTML = buildPastTable(allArcs.filter(candidate => candidate.status !== 'active'), context.view);
    for (const otherId of session.activeOrder) {
        if (otherId !== arcId) patchArc(otherId);
    }
    refreshFrame();
}

function setExpanded(arcId, isOpen) {
    const root = managerRoot();
    const body = root?.querySelector(`#am-arc-${CSS.escape(arcId)}`);
    const arc = getArcById(arcId);
    if (!body || !arc) return;
    const detailRow = body.querySelector('.am-detail-row');
    if (isOpen) session.expanded.add(arcId); else session.expanded.delete(arcId);
    if (isOpen && !detailRow.firstElementChild.firstElementChild) {
        detailRow.firstElementChild.innerHTML = buildArcDetail(arc, contextOfSession());
    }
    detailRow.hidden = !isOpen;
    body.classList.toggle('is-open', isOpen);
    body.querySelector('.am-expand').setAttribute('aria-expanded', String(isOpen));
}

function setRevealed(arcId, isOn) {
    if (isOn) session.revealed.add(arcId); else session.revealed.delete(arcId);
    const detail = managerRoot()?.querySelector(`[data-detail="${CSS.escape(arcId)}"]`);
    if (!detail) return;
    detail.classList.toggle('is-revealed', isOn);
    detail.querySelector('[data-reveal]').checked = isOn;
    detail.querySelector('.am-switch-state').textContent = isOn ? uiLabel('shown') : uiLabel('hidden');
    if (!isOn) {
        detail.querySelectorAll('.am-beat-editor').forEach(form => form.remove());
        const jsonSection = detail.querySelector('[data-json-sec]');
        if (jsonSection) jsonSection.hidden = true;
    }
}

function setSeedsShown(arcId, isShown) {
    if (isShown) session.seedsShown.add(arcId); else session.seedsShown.delete(arcId);
    const detail = managerRoot()?.querySelector(`[data-detail="${CSS.escape(arcId)}"]`);
    if (!detail) return;
    const arc = getArcById(arcId);
    const providerLabel = typeof arc?.creativeSeeds?.provider === 'string' ? arc.creativeSeeds.provider.trim() : '';
    const button = detail.querySelector('[data-act="toggle-seeds"]');
    if (button) {
        button.setAttribute('aria-expanded', String(isShown));
        button.innerHTML = seedsToggleButtonContent(isShown, providerLabel);
    }
    const section = detail.querySelector('[data-seeds-sec]');
    if (section) section.hidden = !isShown;
}

/** Rebuild an open detail from the stored arc: after a JSON save or an undo that changed plan text */
function rebuildDetail(arcId) {
    const detailCell = managerRoot()?.querySelector(`#am-detail-${CSS.escape(arcId)} > td`);
    const arc = getArcById(arcId);
    if (detailCell?.firstElementChild && arc) detailCell.innerHTML = buildArcDetail(arc, contextOfSession());
}

// ─── Status strip and undo button ───────────────────────────────────────────

/**
 * The status strip's message: what was saved, with Undo when the message
 * reports a change, or why something was refused. A timer line runs out
 * over `seconds`, paused while hovered.
 * @param {string} message - HTML
 * @param {{ withUndo?: boolean, icon?: string, seconds?: number, isError?: boolean }} [options]
 * @returns {string} HTML string
 */
export function buildStatusStrip(message, { withUndo = false, icon = 'fa-check', seconds, isError = false } = {}) {
    const duration = seconds ?? (withUndo ? 8 : 4);
    const undoButton = withUndo ? `<button type="button" class="menu_button" data-act="undo"><i class="fa-solid fa-rotate-left" aria-hidden="true"></i> ${htmlLabel("Undo")}</button>` : '';
    return `<div class="am-toast ${isError ? 'is-error' : ''}" ${isError ? 'role="alert"' : ''}>
        <i class="fa-solid ${icon}" aria-hidden="true"></i>
        <span class="am-toast-msg">${message}</span>
        ${undoButton}
        <button type="button" class="menu_button am-icon-btn am-quiet" data-act="dismiss" aria-label="${htmlLabel("Dismiss")}" title="${htmlLabel("Dismiss")}"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
        <span class="am-toast-timer" style="animation-duration:${duration}s"></span>
    </div>`;
}

/** Show a message in the status strip (buildStatusStrip); it goes when its timer runs out */
function showStatus(message, options = {}) {
    const live = managerRoot()?.querySelector('#am-live');
    if (!live) return;
    live.innerHTML = buildStatusStrip(message, options);
    live.querySelector('.am-toast-timer').addEventListener('animationend', dismissStatus, { once: true });
    renderUndoButton();
}

function dismissStatus() {
    const root = managerRoot();
    const live = root?.querySelector('#am-live');
    if (!live) return;
    const hadFocus = live.contains(document.activeElement);
    live.innerHTML = '';
    renderUndoButton();
    if (hadFocus) (root.querySelector('#am-undo-slot button') || root.querySelector('#am-title')).focus();
}

/** The footer's undo button for the newest edit, while the status strip offers no Undo of its own */
function renderUndoButton() {
    const root = managerRoot();
    const slot = root?.querySelector('#am-undo-slot');
    if (!slot) return;
    const label = newestArcEditLabel();
    const stripHasUndo = !!root.querySelector('#am-live [data-act="undo"]');
    slot.innerHTML = label && !stripHasUndo
        ? `<button type="button" class="menu_button am-undo-btn" data-act="undo" title="${htmlFormat`Undo the last change of this session (${arcUndo.size()} in all)`}">
            <i class="fa-solid fa-rotate-left" aria-hidden="true"></i><span>${htmlFormat`Undo: ${label}`}</span></button>`
        : '';
}

/**
 * Save one change through `edit`, record it for undo, patch the popup and
 * report it with Undo.
 * @param {string} label - Plain text, for the undo button
 * @param {() => Promise<void>} edit
 * @param {() => string} describe - The status message, HTML, built after the edit
 * @param {{ icon?: string, seconds?: number, patch?: () => void }} [options]
 */
async function commitEdit(label, edit, describe, options = {}) {
    await runArcEdit(label, edit);
    updateProgress();
    // The popup may have closed while the edit was saved
    if (!session) return;
    if (options.patch) options.patch();
    refreshFrame();
    showStatus(describe(), { withUndo: true, icon: options.icon, seconds: options.seconds });
}

/** Undo the newest edit and put the popup in line with the restored arcs */
async function undoInPopup() {
    const before = new Map(getArcs().map(arc => [arc.id, JSON.stringify(arc)]));
    const { error, label } = await undoArcEdit();
    if (!session) return;
    if (error) {
        renderUndoButton();
        const errorHtml = label
            ? htmlFormat`Can't undo “${label}”: ${error}`
            : escapeHtml(error);
        showStatus(errorHtml, { icon: 'fa-triangle-exclamation', isError: true, seconds: 9 });
        return;
    }
    for (const arc of getArcs()) {
        if (before.get(arc.id) === JSON.stringify(arc)) continue;
        placeArc(arc.id);
        rebuildDetail(arc.id);
    }
    refreshFrame();
    const undoneHtml = label
        ? htmlFormat`Undone: ${label}.`
        : htmlLabel('Undone: the last change.');
    showStatus(undoneHtml, { icon: 'fa-rotate-left', seconds: 4 });
}

// ─── Actions ────────────────────────────────────────────────────────────────

const boldTitle = arc => `<b>${escapeHtml(arc.title)}</b>`;

function focusUndoLabel(focus, title) {
    if (focus === 'paused') return uiFormat`Paused: ${title}`;
    if (focus === 'background') return uiFormat`Background: ${title}`;
    if (focus === 'spotlight') return uiFormat`Spotlight: ${title}`;
    return uiFormat`Normal focus: ${title}`;
}

async function changeFocus(arcId, focus) {
    const arc = getArcById(arcId);
    if (!arc) return;
    const wasFocus = arc.focus;
    const previousSpotlit = focus === 'spotlight'
        ? getArcs().find(candidate => candidate.status === 'active' && candidate.focus === 'spotlight' && candidate.id !== arcId)
        : null;

    await commitEdit(focusUndoLabel(focus, arc.title), async () => {
        if (focus === 'paused') {
            await pauseArc(arcId);
        } else if (focus === 'spotlight') {
            // Only one arc in the spotlight: the previous one goes back to normal
            await spotlightArc(arcId);
        } else {
            await resumeArc(arcId, focus);
        }
    }, () => {
        const stored = getArcById(arcId);
        const title = safeHtml(boldTitle(stored));
        const gets = safeHtml(describeWhatNarratorGets(stored).replace(/<\/?strong>/g, ''));
        if (focus === 'paused') return htmlFormat`${title} paused. The narrator now gets ${gets}`;
        if (focus === 'background') return htmlFormat`${title} goes on off-screen. The narrator now gets ${gets}`;
        if (focus === 'normal' && wasFocus === 'paused') {
            return htmlFormat`${title} resumed in normal focus; its clock runs again. The narrator now gets ${gets}`;
        }
        if (focus === 'spotlight') {
            return previousSpotlit
                ? htmlFormat`${title} is in the spotlight; ${safeHtml(boldTitle(previousSpotlit))} went back to normal. The narrator now gets ${gets}`
                : htmlFormat`${title} is in the spotlight. The narrator now gets ${gets}`;
        }
        return htmlFormat`${title} back to normal focus. The narrator now gets ${gets}`;
    }, {
        seconds: 9,
        patch: () => {
            // Every row: the spotlight may have moved
            for (const id of session.activeOrder) patchArc(id);
        },
    });
}

async function endArc(arcId, status) {
    const arc = getArcById(arcId);
    if (!arc) return;
    const root = managerRoot();
    const body = root.querySelector(`#am-arc-${CSS.escape(arcId)}`);
    const nextFocus = body?.nextElementSibling?.querySelector('.am-expand') || body?.previousElementSibling?.querySelector?.('.am-expand') || root.querySelector('#am-past > summary');
    const isCompleted = status === 'completed';
    session.expanded.delete(arcId);

    const undoLabel = isCompleted
        ? uiFormat`Completed ${arc.title}`
        : uiFormat`Abandoned ${arc.title}`;
    await commitEdit(undoLabel, async () => {
        await updateArc(arcId, { status });
    }, () => (isCompleted
        ? htmlFormat`${safeHtml(boldTitle(arc))} completed. It left the prompt and its beats are no longer checked.`
        : htmlFormat`${safeHtml(boldTitle(arc))} abandoned. It left the prompt unfinished; Reactivate under Past arcs brings it back.`), {
        icon: isCompleted ? 'fa-check' : 'fa-box-archive',
        seconds: 10,
        patch: () => placeArc(arcId),
    });
    (root.querySelector('#am-active .am-expand') ? nextFocus : root.querySelector('#am-active [data-act="plan-new"]'))?.focus();
}

async function reactivate(arcId) {
    const arc = getArcById(arcId);
    if (!arc) return;
    await commitEdit(uiFormat`Reactivated ${arc.title}`, () => reactivateArc(arcId),
        () => htmlFormat`${safeHtml(boldTitle(arc))} is active again, in normal focus, with its beats as they stand. Its phase and stall counts restart at #${formatNumber(arcMessageStart(getArcById(arcId)))}.`,
        { icon: 'fa-rotate-left', patch: () => placeArc(arcId) });
    managerRoot()?.querySelector(`#am-arc-${CSS.escape(arcId)} .am-expand`)?.focus();
}

async function changeBeatStatus(arcId, beatId, status) {
    const arc = getArcById(arcId);
    const index = arc?.beats.findIndex(beat => beat.id === beatId) ?? -1;
    if (index < 0) return;
    const isEpisode = arcTier(arc) === 'episode';
    const wasWarned = isStallNudgeShown(arc, chat.length);
    const statusWord = beatStatusWord(arc, status).toLowerCase();
    const openBefore = new Set(arc.beats.filter(isBeatOpen).map(beat => beat.id));
    const position = index + 1;
    const undoLabel = isEpisode
        ? uiFormat`Scene beat ${position} of ${arc.title} set to ${statusWord}`
        : uiFormat`Milestone ${position} of ${arc.title} set to ${statusWord}`;

    await commitEdit(undoLabel, () => setBeatStatusByHand(arcId, beatId, status), () => {
        const stored = getArcById(arcId);
        const title = safeHtml(boldTitle(stored));
        const sentences = [isEpisode
            ? htmlFormat`Scene beat ${position} of ${title} set to ${statusWord}.`
            : htmlFormat`Milestone ${position} of ${title} set to ${statusWord}.`];
        if (status === 'completed') {
            sentences.push(wasWarned
                ? htmlLabel('The stall count restarts here; the warning is gone.')
                : htmlFormat`It counts as landed at #${formatNumber(stored.lastFulfilledAt)}.`);
            const skippedCount = stored.beats.filter(beat => beat.status === 'skipped' && openBefore.has(beat.id)).length;
            if (skippedCount) {
                const countStr = formatNumber(skippedCount);
                if (isEpisode) {
                    sentences.push(skippedCount === 1
                        ? htmlFormat`${countStr} earlier scene beat skipped: the story moved past it.`
                        : htmlFormat`${countStr} earlier scene beats skipped: the story moved past them.`);
                } else {
                    sentences.push(skippedCount === 1
                        ? htmlFormat`${countStr} earlier milestone skipped: the story moved past it.`
                        : htmlFormat`${countStr} earlier milestones skipped: the story moved past them.`);
                }
            }
            if (areAllRequiredBeatsDone(stored)) {
                sentences.push(isEpisode
                    ? htmlLabel('That was the last open scene beat.')
                    : htmlLabel('That was the last open milestone.'));
            }
        }
        return sentences.join(' ');
    }, { seconds: 8, patch: () => patchArc(arcId) });
}

async function ignoreStallOf(arcId) {
    const arc = getArcById(arcId);
    if (!arc) return;
    const isEpisode = arcTier(arc) === 'episode';
    await commitEdit(uiFormat`Ignored the stall of ${arc.title}`, () => ignoreStall(arcId),
        () => (isEpisode
            ? htmlFormat`Stall warning of ${safeHtml(boldTitle(arc))} hidden until the next scene beat lands or you re-plan.`
            : htmlFormat`Stall warning of ${safeHtml(boldTitle(arc))} hidden until the next milestone lands or you re-plan.`),
        { icon: 'fa-eye-slash', patch: () => patchArc(arcId) });
    managerRoot()?.querySelector(`#am-arc-${CSS.escape(arcId)} .c-last .am-link-btn`)?.focus();
}

async function showStallOf(arcId) {
    const arc = getArcById(arcId);
    if (!arc) return;
    await commitEdit(uiFormat`Showed the stall of ${arc.title} again`, () => showIgnoredStall(arcId),
        () => htmlFormat`Stall warning of ${safeHtml(boldTitle(arc))} shown again.`,
        { icon: 'fa-eye', patch: () => patchArc(arcId) });
    managerRoot()?.querySelector(`#am-arc-${CSS.escape(arcId)} .am-alert-row .menu_button`)?.focus();
}

async function deleteBeat(arcId, beatId) {
    const arc = getArcById(arcId);
    const root = managerRoot();
    if (!arc || !root) return;
    const isEpisode = arcTier(arc) === 'episode';
    const message = root.querySelector(`[data-beats-msg="${CSS.escape(arcId)}"]`);
    // An arc without beats has nothing to drive it and can never complete.
    if (arc.beats.length === 1) {
        message.textContent = isEpisode
            ? uiLabel('An arc needs at least one scene beat. Abandon the arc instead.')
            : uiLabel('An arc needs at least one milestone. Abandon the arc instead.');
        message.classList.add('is-error');
        return;
    }
    const index = arc.beats.findIndex(beat => beat.id === beatId);
    const position = index + 1;
    let isNowCompleted = false;
    let isNowReadyToClose = false;
    const undoLabel = isEpisode
        ? uiFormat`Deleted scene beat ${position} of ${arc.title}`
        : uiFormat`Deleted milestone ${position} of ${arc.title}`;

    await commitEdit(undoLabel, async () => {
        const beats = removeBeat(arc.beats, beatId);
        // Same rule as recognition: episodes auto-complete; acts & sagas set readyToClose so secrets stay guarded.
        const openBeats = selectNonOptionalBeats(beats).filter(isBeatOpen);
        isNowCompleted = isEpisode && openBeats.length === 0;
        isNowReadyToClose = !isEpisode && openBeats.length === 0;
        await updateArc(arcId, {
            beats,
            status: isNowCompleted ? 'completed' : arc.status,
            ...(isNowReadyToClose ? { readyToClose: true } : {}),
        });
    }, () => {
        const title = safeHtml(boldTitle(arc));
        const sentences = [isEpisode
            ? htmlFormat`Scene beat ${position} deleted from ${title}; it left the plan and the prompt.`
            : htmlFormat`Milestone ${position} deleted from ${title}; it left the plan and the prompt.`];
        if (isNowCompleted) sentences.push(htmlLabel('No open one is left, so the arc is completed.'));
        else if (isNowReadyToClose) sentences.push(htmlLabel('No open one is left — re-plan or close the arc when ready.'));
        return sentences.join(' ');
    }, {
        icon: 'fa-trash',
        patch: () => {
            if (isNowCompleted || isNowReadyToClose) {
                placeArc(arcId);
                return;
            }
            const list = root.querySelector(`[data-beats="${CSS.escape(arcId)}"]`);
            const stored = getArcById(arcId);
            list.innerHTML = stored.beats.map((beat, beatPosition) => buildBeatItem(stored, beat, beatPosition, false)).join('');
            patchArc(arcId);
            list.querySelector(`.am-beat:nth-child(${Math.min(index + 1, stored.beats.length)}) [data-act="beat-delete"]`)?.focus();
        },
    });
}

function buildTogglePlanItemUndoLabel(list, position, title, isDone) {
    if (list === 'secrets') {
        return isDone
            ? uiFormat`Secret ${position} of ${title} revealed`
            : uiFormat`Secret ${position} of ${title} open`;
    }
    if (list === 'foreshadowing') {
        return isDone
            ? uiFormat`Clue ${position} of ${title} planted`
            : uiFormat`Clue ${position} of ${title} open`;
    }
    return isDone
        ? uiFormat`Trigger ${position} of ${title} happened`
        : uiFormat`Trigger ${position} of ${title} open`;
}

function buildTogglePlanItemStatusHtml(list, position, arc, isDone, hadMark) {
    const title = safeHtml(boldTitle(arc));
    if (list === 'secrets') {
        if (isDone) {
            return hadMark
                ? htmlFormat`Secret ${position} of ${title} marked revealed; it leaves the prompt, and the waiting report is used up.`
                : htmlFormat`Secret ${position} of ${title} marked revealed; it leaves the prompt.`;
        }
        return hadMark
            ? htmlFormat`Secret ${position} of ${title} marked open; it is back in the prompt, and the waiting report is used up.`
            : htmlFormat`Secret ${position} of ${title} marked open; it is back in the prompt.`;
    }
    if (list === 'foreshadowing') {
        if (isDone) {
            return hadMark
                ? htmlFormat`Clue ${position} of ${title} marked planted; it leaves the prompt, and the waiting report is used up.`
                : htmlFormat`Clue ${position} of ${title} marked planted; it leaves the prompt.`;
        }
        return hadMark
            ? htmlFormat`Clue ${position} of ${title} marked open; it is back in the prompt, and the waiting report is used up.`
            : htmlFormat`Clue ${position} of ${title} marked open; it is back in the prompt.`;
    }
    if (isDone) {
        return hadMark
            ? htmlFormat`Trigger ${position} of ${title} marked happened; it leaves the prompt, and the waiting report is used up.`
            : htmlFormat`Trigger ${position} of ${title} marked happened; it leaves the prompt.`;
    }
    return hadMark
        ? htmlFormat`Trigger ${position} of ${title} marked open; it is back in the prompt, and the waiting report is used up.`
        : htmlFormat`Trigger ${position} of ${title} marked open; it is back in the prompt.`;
}

async function togglePlanItemOf(arcId, list, itemId) {
    const arc = getArcById(arcId);
    const config = PLAN_ITEM_LISTS[list];
    const index = arc?.[list]?.findIndex(item => item.id === itemId) ?? -1;
    if (index < 0) return;
    const isDone = !arc[list][index][config.flag];
    const hadMark = waitingMarksOf(arc, pendingMarksOfChat()).some(mark => mark.list === list && mark.id === itemId);
    const position = index + 1;

    await commitEdit(buildTogglePlanItemUndoLabel(list, position, arc.title, isDone), async () => {
        // A queued model mark for this item would undo the hand toggle on
        // flush. Dropped first so updateArc's save covers it.
        dropPendingMark(arcId, list, itemId);
        await updateArc(arcId, { [list]: togglePlanItem(arc[list], itemId, config.flag) });
    }, () => buildTogglePlanItemStatusHtml(list, position, arc, isDone, hadMark), {
        seconds: 6,
        patch: () => patchPlanList(arcId, list, itemId),
    });
}

async function dropReport(arcId, list, itemId) {
    const arc = getArcById(arcId);
    const index = arc?.[list]?.findIndex(item => item.id === itemId) ?? -1;
    if (index < 0) return;
    const position = index + 1;
    let undoLabel;
    if (list === 'secrets') undoLabel = uiFormat`Dropped the report on secret ${position} of ${arc.title}`;
    else if (list === 'foreshadowing') undoLabel = uiFormat`Dropped the report on clue ${position} of ${arc.title}`;
    else undoLabel = uiFormat`Dropped the report on trigger ${position} of ${arc.title}`;

    await commitEdit(undoLabel, async () => {
        dropPendingMark(arcId, list, itemId);
        await saveMetadata();
    }, () => {
        const title = safeHtml(boldTitle(arc));
        if (list === 'secrets') return htmlFormat`Report dropped: secret ${position} of ${title} stays open and in the prompt.`;
        if (list === 'foreshadowing') return htmlFormat`Report dropped: clue ${position} of ${title} stays open and in the prompt.`;
        return htmlFormat`Report dropped: trigger ${position} of ${title} stays open and in the prompt.`;
    }, { icon: 'fa-hourglass-end', patch: () => patchPlanList(arcId, list, itemId) });
}

/** Rebuild one plan list, keep the focus on the item, and patch the row's report count */
function patchPlanList(arcId, list, itemId) {
    const root = managerRoot();
    const box = root?.querySelector(`[data-plan-list="${CSS.escape(`${arcId}:${list}`)}"]`);
    const arc = getArcById(arcId);
    if (box && arc) {
        box.outerHTML = buildPlanList(arc, list, pendingMarksOfChat(), false);
        root.querySelector(`[data-plan-list="${CSS.escape(`${arcId}:${list}`)}"] input[data-item="${CSS.escape(itemId)}"]`)?.focus();
    }
    patchArc(arcId);
}

// ─── Editors ────────────────────────────────────────────────────────────────

function openBeatEditor(arcId, beatId) {
    const item = managerRoot()?.querySelector(`[data-beats="${CSS.escape(arcId)}"] [data-beat-li="${CSS.escape(beatId)}"]`);
    const arc = getArcById(arcId);
    const beat = arc?.beats.find(candidate => candidate.id === beatId);
    if (!item || !beat) return;
    let form = item.querySelector('.am-beat-editor');
    if (!form) {
        item.insertAdjacentHTML('beforeend', buildBeatEditor(arc, beat));
        form = item.querySelector('.am-beat-editor');
    }
    form.querySelector('textarea').focus();
}

function closeBeatEditor(form) {
    const item = form.closest('.am-beat');
    form.remove();
    item?.querySelector('[data-act="beat-edit"]')?.focus();
}

async function saveBeat(form) {
    const arcId = form.dataset.beatForm;
    const beatId = form.dataset.beat;
    const arc = getArcById(arcId);
    const index = arc?.beats.findIndex(beat => beat.id === beatId) ?? -1;
    if (index < 0) return;
    const isEpisode = arcTier(arc) === 'episode';
    const position = index + 1;
    const message = form.querySelector('.am-inline-msg');
    const edit = {
        pressure: form.elements.pressure.value.trim(),
        intention: form.elements.intention.value.trim(),
    };
    form.elements.pressure.removeAttribute('aria-invalid');
    form.elements.intention.removeAttribute('aria-invalid');
    const error = checkBeatEdit(arc.tier, edit);
    if (error) {
        const field = /pressure/i.test(error) ? form.elements.pressure : form.elements.intention;
        field.setAttribute('aria-invalid', 'true');
        field.focus();
        if (error === '"Fulfilled when" cannot be empty.') {
            message.textContent = uiLabel('"Fulfilled when" cannot be empty. Nothing was saved.');
        } else if (error === 'A milestone needs a pressure.') {
            message.textContent = uiLabel('A milestone needs a pressure. Nothing was saved.');
        } else {
            message.textContent = uiFormat`${error} Nothing was saved.`;
        }
        message.classList.add('is-error');
        return;
    }

    const undoLabel = isEpisode
        ? uiFormat`Edited scene beat ${position} of ${arc.title}`
        : uiFormat`Edited milestone ${position} of ${arc.title}`;
    await commitEdit(undoLabel, async () => {
        const beats = arc.beats.map(beat => beat.id === beatId ? { ...beat, pressure: edit.pressure, intention: edit.intention } : beat);
        await updateArc(arcId, { beats });
    }, () => (isEpisode
        ? htmlFormat`Scene beat ${position} of ${safeHtml(boldTitle(arc))} updated.`
        : htmlFormat`Milestone ${position} of ${safeHtml(boldTitle(arc))} updated.`), {
        seconds: 6,
        patch: () => {
            const item = form.closest('.am-beat');
            item.querySelector('[data-f="pressure"]').textContent = edit.pressure;
            item.querySelector('[data-f="intention"]').textContent = edit.intention;
            closeBeatEditor(form);
            item.classList.remove('is-flash');
            void item.offsetWidth;
            item.classList.add('is-flash');
        },
    });
}

/** Enable Save and Revert once the form differs from the stored arc */
function updatePitchFormState(form) {
    const arc = getArcById(form.dataset.pitch);
    if (!arc) return;
    const isDirty = form.elements.title.value !== arc.title || form.elements.premise.value !== (arc.premise || '');
    form.querySelector('button[type="submit"]').disabled = !isDirty;
    form.querySelector('[data-act="pitch-revert"]').disabled = !isDirty;
    const message = form.querySelector('.am-inline-msg');
    if (!message.classList.contains('is-error')) message.textContent = isDirty ? uiLabel('Unsaved changes') : '';
}

async function savePitch(form) {
    const arcId = form.dataset.pitch;
    const arc = getArcById(arcId);
    if (!arc) return;
    const message = form.querySelector('.am-inline-msg');
    message.classList.remove('is-error');
    form.elements.title.removeAttribute('aria-invalid');
    const { updates, error } = applyTitleAndPremiseEdit(arc, { title: form.elements.title.value, premise: form.elements.premise.value });
    if (error) {
        const isTitle = error.startsWith('title');
        if (isTitle) {
            form.elements.title.setAttribute('aria-invalid', 'true');
            form.elements.title.focus();
        }
        if (error === 'title cannot be empty.') {
            message.textContent = uiLabel('Title cannot be empty. Nothing was saved.');
        } else if (error === 'premise cannot be empty.' && !session.revealed.has(arcId)) {
            message.textContent = uiLabel('Premise cannot be empty. Reveal the plan to fix it.');
        } else if (error === 'premise cannot be empty.') {
            message.textContent = uiLabel('Premise cannot be empty. Nothing was saved.');
        } else {
            const capitalized = `${error.charAt(0).toUpperCase()}${error.slice(1)}`;
            message.textContent = !isTitle && !session.revealed.has(arcId)
                ? uiFormat`${capitalized} Reveal the plan to fix it.`
                : uiFormat`${capitalized} Nothing was saved.`;
        }
        message.classList.add('is-error');
        return;
    }

    await commitEdit(uiFormat`Edited the title and premise of ${updates.title}`, () => updateArc(arcId, updates),
        () => htmlFormat`Title and premise of ${safeHtml(boldTitle(getArcById(arcId)))} changed.`, {
            patch: () => {
                form.elements.title.value = updates.title;
                form.elements.premise.value = updates.premise;
                patchArc(arcId);
                updatePitchFormState(form);
                message.textContent = uiLabel('Saved');
            },
        });
}

/** The arc as the JSON editor shows it: without the fields the save keeps anyway and the player cannot see elsewhere */
function arcForJsonEditor(arc) {
    const { rulings, stallIgnoredFrom, episodeBeats, creativeSeeds, ...shown } = arc;
    void rulings;
    void stallIgnoredFrom;
    void episodeBeats;
    void creativeSeeds;
    return shown;
}

function openJsonEditor(arcId) {
    const section = managerRoot()?.querySelector(`[data-json-sec="${CSS.escape(arcId)}"]`);
    const arc = getArcById(arcId);
    if (!section || !arc) return;
    section.hidden = false;
    const textarea = section.querySelector('textarea');
    textarea.value = JSON.stringify(arcForJsonEditor(arc), null, 2);
    section.querySelector('.am-inline-msg').textContent = '';
    section.scrollIntoView({ block: 'nearest' });
    textarea.focus();
}

async function saveJson(form) {
    const arcId = form.dataset.jsonForm;
    const storedArc = getArcById(arcId);
    if (!storedArc) return;
    const message = form.querySelector('.am-inline-msg');
    const textarea = form.querySelector('textarea');
    const { arc, error } = applyArcEdit(storedArc, textarea.value);
    if (error) {
        message.textContent = uiFormat`${error} Nothing was saved.`;
        message.classList.add('is-error');
        textarea.setAttribute('aria-invalid', 'true');
        return;
    }

    // Preserve stored creative seeds provenance: arcForJsonEditor omits it
    // and KEPT_ARC_FIELDS in planning/arc-edit.js does not list it.
    if ('creativeSeeds' in storedArc) {
        arc.creativeSeeds = storedArc.creativeSeeds;
    } else {
        delete arc.creativeSeeds;
    }

    await commitEdit(uiFormat`Edited ${arc.title} as JSON`, () => replaceArc(storedArc, arc),
        () => htmlFormat`${safeHtml(boldTitle(arc))} replaced from JSON.`, {
            patch: () => {
                rebuildDetail(arcId);
                patchArc(arcId);
                managerRoot()?.querySelector(`[data-reveal="${CSS.escape(arcId)}"]`)?.focus();
            },
        });
}

// ─── The ⋯ menu and the beat tooltip ────────────────────────────────────────

/** The button whose menu is open */
let menuOpener = null;

/**
 * The menu and the tooltip live in the popup's dialog, outside the
 * scrolling content, as fixed overlays: appended to the body they would
 * sit under the dialog's top layer.
 * @param {HTMLElement} root
 */
function addOverlays(root) {
    const dialog = root.closest('dialog') || root.parentElement;
    dialog.insertAdjacentHTML('beforeend', `<div class="am-menu" id="am-menu" role="menu" hidden></div><div class="am-tip" id="am-tip" role="tooltip" hidden></div>`);
}

/**
 * The items of an active arc's ⋯ menu: re-plan; edit title and premise,
 * beats, JSON; complete, abandon.
 * @param {object} arc
 * @param {boolean} isRevealed - Whether the arc shows its plan
 * @returns {string} HTML string
 */
export function buildArcMenuItems(arc, isRevealed) {
    const item = (act, icon, labelHtml, descriptionHtml) => `<button type="button" role="menuitem" tabindex="-1" data-act="${act}" data-id="${arc.id}">
        <i class="fa-solid ${icon}" aria-hidden="true"></i><span>${labelHtml}</span>${descriptionHtml ? `<span class="d">${descriptionHtml}</span>` : ''}</button>`;
    const replanDescription = openRulingsOf(arc).length
        ? htmlLabel('Regenerate the unfulfilled part from where the story is now, following your rulings')
        : htmlLabel('Regenerate the unfulfilled part from where the story is now');
    const editBeatsLabel = arcTier(arc) === 'episode'
        ? htmlLabel('Edit scene beats')
        : htmlLabel('Edit milestones');
    return `
        ${item('replan', 'fa-route', htmlLabel('Re-plan…'), replanDescription)}
        <hr>
        ${item('edit-pitch', 'fa-pen', htmlLabel('Edit title and premise'), isRevealed ? '' : htmlLabel('The premise stays hidden until you reveal the plan'))}
        ${item('edit-beats', 'fa-list-check', editBeatsLabel, isRevealed ? '' : htmlLabel('Reveals the plan of this arc'))}
        ${item('edit-json', 'fa-code', htmlLabel('Edit as JSON'), isRevealed ? '' : htmlLabel('Reveals the plan of this arc'))}
        <hr>
        ${item('complete', 'fa-check', htmlLabel('Complete'), htmlLabel('Leaves the prompt now; its beats are no longer checked. Undo while the Arc Manager is open.'))}
        ${item('abandon', 'fa-xmark', htmlLabel('Abandon'), htmlLabel('Leaves the prompt unfinished now. Undo while the Arc Manager is open; Reactivate later.'))}`;
}

function openMenu(button) {
    const menu = document.getElementById('am-menu');
    const arcId = button.dataset.id;
    const arc = getArcById(arcId);
    if (!menu || !arc) return;
    menuOpener = button;
    menu.innerHTML = buildArcMenuItems(arc, session.revealed.has(arcId));
    menu.setAttribute('aria-label', uiFormat`Actions for ${arc.title}`);
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    positionMenu();
    menu.querySelector('button').focus();
}

function positionMenu() {
    const menu = document.getElementById('am-menu');
    if (!menu || menu.hidden || !menuOpener) return;
    const openerBox = menuOpener.getBoundingClientRect();
    const menuBox = menu.getBoundingClientRect();
    const fitsBelow = openerBox.bottom + 4 + menuBox.height < window.innerHeight - 8;
    menu.style.top = `${fitsBelow ? openerBox.bottom + 4 : Math.max(8, openerBox.top - 4 - menuBox.height)}px`;
    menu.style.left = `${Math.max(8, openerBox.right - menuBox.width)}px`;
}

function closeMenu(returnFocus = true) {
    const menu = document.getElementById('am-menu');
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    menuOpener?.setAttribute('aria-expanded', 'false');
    if (returnFocus) menuOpener?.focus();
    menuOpener = null;
}

function showTip(element) {
    const tip = document.getElementById('am-tip');
    if (!tip) return;
    tip.textContent = element.dataset.tip;
    tip.hidden = false;
    const elementBox = element.getBoundingClientRect();
    const tipBox = tip.getBoundingClientRect();
    tip.style.top = `${elementBox.bottom + 6}px`;
    tip.style.left = `${Math.min(window.innerWidth - tipBox.width - 8, Math.max(8, elementBox.left + elementBox.width / 2 - tipBox.width / 2))}px`;
}

function hideTip() {
    const tip = document.getElementById('am-tip');
    if (tip) tip.hidden = true;
}

// ─── Event Wiring ───────────────────────────────────────────────────────────

/** Close the popup; `handoff` names what opens after it */
function closeManager(popup, handoff = null) {
    handoffAfterClose = handoff;
    if (typeof popup?.complete === 'function') popup.complete(0);
}

function wireManagerEvents(popup) {
    const root = managerRoot();
    if (!root) return;
    addOverlays(root);
    const $doc = $(document);
    $doc.off('.storyArcManager');
    const inManager = element => element.closest('#story-arc-manager, #am-menu');

    $doc.on('click.storyArcManager', '[data-act]', async function (event) {
        if (!inManager(this)) return;
        const act = this.dataset.act;
        const arcId = this.dataset.id;
        if (this.closest('#am-menu')) {
            closeMenu(false);
        }
        switch (act) {
            case 'expand': setExpanded(arcId, this.getAttribute('aria-expanded') !== 'true'); break;
            case 'toggle-seeds': setSeedsShown(arcId, this.getAttribute('aria-expanded') !== 'true'); break;
            case 'menu': {
                const menu = document.getElementById('am-menu');
                if (!menu.hidden && menuOpener === this) closeMenu(); else openMenu(this);
                break;
            }
            case 'cell': {
                setExpanded(arcId, true);
                const item = root.querySelector(`[data-beats="${CSS.escape(arcId)}"] [data-beat-li="${CSS.escape(this.dataset.beat)}"]`);
                item?.scrollIntoView({ block: 'nearest' });
                (item?.querySelector('input:checked') || item?.querySelector('input'))?.focus();
                item?.classList.remove('is-flash');
                void item?.offsetWidth;
                item?.classList.add('is-flash');
                break;
            }
            case 'replan': closeManager(popup, { kind: 'replan', arcId }); break;
            case 'plan-new': closeManager(popup, { kind: 'plan-new' }); break;
            case 'knowledge': closeManager(popup, { kind: 'knowledge' }); break;
            case 'close': closeManager(popup); break;
            case 'spotlight': await changeFocus(arcId, 'spotlight'); break;
            case 'ignore': await ignoreStallOf(arcId); break;
            case 'unignore': await showStallOf(arcId); break;
            case 'complete': await endArc(arcId, 'completed'); break;
            case 'abandon': await endArc(arcId, 'abandoned'); break;
            case 'reactivate': await reactivate(arcId); break;
            case 'open-past': {
                root.querySelector('#am-past').open = true;
                root.querySelector('#am-past [data-act="reactivate"]')?.focus();
                break;
            }
            case 'edit-pitch': {
                setExpanded(arcId, true);
                const titleInput = root.querySelector(`#am-pt-${CSS.escape(arcId)}`);
                titleInput?.focus();
                titleInput?.select();
                break;
            }
            case 'edit-beats': {
                setExpanded(arcId, true);
                setRevealed(arcId, true);
                const beats = root.querySelector(`[data-beats="${CSS.escape(arcId)}"]`);
                beats?.scrollIntoView({ block: 'nearest' });
                beats?.querySelector('[data-act="beat-edit"]')?.focus();
                break;
            }
            case 'edit-json':
                setExpanded(arcId, true);
                setRevealed(arcId, true);
                openJsonEditor(arcId);
                break;
            case 'beat-edit': openBeatEditor(arcId, this.dataset.beat); break;
            case 'beat-cancel': closeBeatEditor(this.closest('form')); break;
            case 'beat-delete': await deleteBeat(arcId, this.dataset.beat); break;
            case 'drop-report': await dropReport(arcId, this.dataset.list, this.dataset.item); break;
            case 'pitch-revert': {
                const form = this.closest('form');
                const arc = getArcById(arcId);
                form.elements.title.value = arc.title;
                form.elements.premise.value = arc.premise || '';
                form.querySelector('.am-inline-msg').classList.remove('is-error');
                updatePitchFormState(form);
                form.elements.title.focus();
                break;
            }
            case 'json-cancel': {
                this.closest('[data-json-sec]').hidden = true;
                root.querySelector(`[data-reveal="${CSS.escape(arcId)}"]`)?.focus();
                break;
            }
            case 'undo': {
                root.querySelector('#am-live').innerHTML = '';
                await undoInPopup();
                break;
            }
            case 'dismiss': dismissStatus(); break;
        }
        event.preventDefault();
    });

    $doc.on('change.storyArcManager', '#story-arc-manager input', async function () {
        if (this.dataset.focus) {
            await changeFocus(this.dataset.focus, this.value);
        } else if (this.dataset.beatStatus) {
            await changeBeatStatus(this.dataset.beatStatus, this.dataset.beat, this.value);
        } else if (this.dataset.reveal) {
            setRevealed(this.dataset.reveal, this.checked);
        } else if (this.dataset.plan) {
            await togglePlanItemOf(this.dataset.plan, this.dataset.list, this.dataset.item);
        }
    });

    $doc.on('input.storyArcManager', '#story-arc-manager form', function (event) {
        event.target.removeAttribute('aria-invalid');
        const message = this.querySelector('.am-inline-msg');
        message?.classList.remove('is-error');
        if (this.dataset.pitch) updatePitchFormState(this);
        if (this.dataset.jsonForm && message) message.textContent = uiLabel('Unsaved changes');
    });

    $doc.on('submit.storyArcManager', '#story-arc-manager form', async function (event) {
        event.preventDefault();
        if (this.dataset.pitch) await savePitch(this);
        else if (this.dataset.beatForm) await saveBeat(this);
        else if (this.dataset.jsonForm) await saveJson(this);
    });

    $doc.on('keydown.storyArcManager', function (event) {
        const menu = document.getElementById('am-menu');
        // The menu: arrows, Home/End, Escape back to its button; Escape never closes the popup from here
        if (menu && !menu.hidden && menu.contains(event.target)) {
            const items = [...menu.querySelectorAll('button')];
            const position = items.indexOf(document.activeElement);
            if (event.key === 'ArrowDown') items[(position + 1) % items.length].focus();
            else if (event.key === 'ArrowUp') items[(position - 1 + items.length) % items.length].focus();
            else if (event.key === 'Home') items[0].focus();
            else if (event.key === 'End') items[items.length - 1].focus();
            else if (event.key === 'Escape') closeMenu();
            else if (event.key === 'Tab') { closeMenu(false); return; }
            else return;
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        if (!event.target.closest?.('#story-arc-manager')) return;
        if (event.key === 'Escape' && event.target.closest('.am-beat-editor')) {
            event.preventDefault();
            event.stopPropagation();
            closeBeatEditor(event.target.closest('form'));
            return;
        }
        if (event.key === 'Escape') hideTip();
        // Beat strip: one tab stop, arrows move between beats
        const cell = event.target.closest('.am-cell, .am-shape[data-tip]');
        if (!cell || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        const cells = [...cell.closest('.am-strip-cells').querySelectorAll('.am-cell, .am-shape[data-tip]')];
        let position = cells.indexOf(cell);
        if (event.key === 'ArrowRight') position = Math.min(position + 1, cells.length - 1);
        if (event.key === 'ArrowLeft') position = Math.max(position - 1, 0);
        if (event.key === 'Home') position = 0;
        if (event.key === 'End') position = cells.length - 1;
        event.preventDefault();
        cells.forEach((candidate, candidatePosition) => { candidate.tabIndex = candidatePosition === position ? 0 : -1; });
        cells[position].focus();
    });

    $doc.on('mousedown.storyArcManager', function (event) {
        const menu = document.getElementById('am-menu');
        if (!menu || menu.hidden || menu.contains(event.target) || menuOpener?.contains(event.target)) return;
        closeMenu(false);
    });
    $doc.on('mouseover.storyArcManager', '#story-arc-manager [data-tip]', function () { showTip(this); });
    $doc.on('mouseout.storyArcManager', '#story-arc-manager [data-tip]', hideTip);
    $doc.on('focusin.storyArcManager', function (event) {
        const element = event.target.closest?.('#story-arc-manager [data-tip]');
        if (element && element.matches(':focus-visible')) showTip(element); else hideTip();
    });
    // The content scrolls inside the popup; fixed overlays would drift from their anchor
    root.querySelector('.am-scroll')?.addEventListener('scroll', () => { closeMenu(false); hideTip(); }, { passive: true });
    $(window).on('resize.storyArcManager', positionMenu);
}
