/**
 * @file Phase calculation and pacing directives
 * @module injection/pacing
 */

import { chat } from '/script.js';
import { ARC_PHASES, PHASE_ORDER, PACING_DIRECTIVES } from '../core/constants.js';
import { arcMessageStart, arcTier, currentMilestone, isBeatOpen } from '../core/settings.js';

/**
 * Calculate the current phase of an arc.
 *
 * For every tier (episode, act, saga), the phase is the one the plan gave
 * the beat the arc is working on (plannedPhase), never held back by message
 * count. messageCount and messageRatio are still computed for display.
 * @param {object} arc
 * @returns {{ phase: string, label: string, messageCount: number, messageRatio: number }}
 */
export function calculatePhase(arc) {
    const currentMessage = chat?.length || 0;
    const messagesSinceStart = currentMessage - arcMessageStart(arc);
    const messageCount = Math.max(0, messagesSinceStart);
    const messageRatio = arc.estimatedLength > 0
        ? messageCount / arc.estimatedLength
        : 0;

    const phase = plannedPhase(arc);
    const label = ARC_PHASES[phase].label;

    return {
        phase,
        label,
        messageCount,
        messageRatio,
    };
}

/**
 * The phase the plan gave the beat the arc is working on: an episode's
 * active scene beat, an act's or saga's current milestone.
 *
 * Until 2026-12-03 the phase was counted from the share of closed beats.
 * That count disagreed with the plan at several beat counts: with six or
 * seven milestones the arc stayed in setup while its second milestone,
 * planned for development, was current, so that milestone's secret and its
 * gated trigger were never sent (Luther Arkwright chat, replies 35 to 49);
 * with three milestones the arc never reached climax while one was open.
 * The planner writes a secret's revealPhase in the same words as the
 * beats' phases, so the beat's own phase is the one that fits.
 *
 * The phase never goes backwards: a closed beat's phase counts too, so a
 * later beat planned for an earlier phase does not hide what was shown. A
 * skipped beat or milestone counts like a completed one: the story moved
 * past it. With every non-optional beat closed the arc is in resolution.
 * @param {object} arc
 * @returns {string} A phase name
 */
function plannedPhase(arc) {
    const beats = arc.beats || [];
    const nonOptionalBeats = selectNonOptionalBeats(beats);
    const isEveryRequiredBeatClosed = nonOptionalBeats.length > 0 && !nonOptionalBeats.some(isBeatOpen);
    if (isEveryRequiredBeatClosed) return 'resolution';

    const reachedBeats = beats.filter(beat => !isBeatOpen(beat));
    const currentBeat = arcTier(arc) === 'episode'
        ? beats.find(beat => beat.status === 'active')
        : currentMilestone(arc);
    if (currentBeat) reachedBeats.push(currentBeat);

    let phaseIndex = 0;
    for (const beat of reachedBeats) {
        phaseIndex = Math.max(phaseIndex, plannedPhaseIndex(beat));
    }
    return PHASE_ORDER[phaseIndex];
}

/**
 * Where a beat's phase stands in PHASE_ORDER. A beat without a known phase
 * counts as development, the phase validation gives such a beat
 * (validateArcPlan); only a hand-edited arc can hold one.
 * @param {object} beat
 * @returns {number}
 */
function plannedPhaseIndex(beat) {
    const index = PHASE_ORDER.indexOf(beat.phase);
    return index >= 0 ? index : PHASE_ORDER.indexOf('development');
}

/**
 * The beats an arc must fulfill to complete: every beat not marked optional.
 * Phase, progress and arc completion all count these.
 * @param {object[]} beats
 * @returns {object[]}
 */
export function selectNonOptionalBeats(beats) {
    return beats.filter(beat => !beat.optional);
}

/**
 * Secret gating: a secret is shown once the arc's phase has reached its
 * revealPhase. Shared by every section that lists secrets.
 * @param {string} revealPhase - 'any' or a phase name
 * @param {string} currentPhase
 * @returns {boolean}
 */
export function shouldShowSecret(revealPhase, currentPhase) {
    if (revealPhase === 'any') return true;
    return PHASE_ORDER.indexOf(currentPhase) >= PHASE_ORDER.indexOf(revealPhase);
}

/**
 * Get the pacing directive text for a phase
 * @param {string} phase
 * @returns {string}
 */
export function getPacingDirective(phase) {
    return PACING_DIRECTIVES[phase] || PACING_DIRECTIVES.development;
}
