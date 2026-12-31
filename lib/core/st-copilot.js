/**
 * @file ST-Copilot external-tools adapter
 * @module core/st-copilot
 *
 * Registers StoryArc's read and write tools in `globalThis.stCopilotExternalTools`
 * so ST-Copilot can inspect and manage arcs and the knowledge ledger.
 *
 * Destructive or high-impact operations require a two-step `__ask_user`
 * confirmation backed by a short-lived server-side map so an optimistic
 * first-call `confirmed: true` cannot bypass the user prompt.
 */

import { chat, chat_metadata, getCharacterCardFieldsLazy, saveMetadata, setExtensionPrompt } from '/script.js';
import { getContext } from '/scripts/extensions.js';
import { uuidv4 } from '/scripts/utils.js';
import {
    APPEARANCE_KINDS,
    ARC_FOCUS,
    DETAIL_KINDS,
    DETAIL_STATUS_VALUES,
    HOLDER_HOW,
    TIER_TABLE,
} from './constants.js';
import {
    arcTier,
    arcWorldFacts,
    currentMilestone,
    ensureChatState,
    isBeatOpen,
    isEnabled,
    isKnowledgeTrackerEnabled,
    isStCopilotIntegrationEnabled,
    secretHolders,
} from './settings.js';
import { harvestContext } from '../context/harvester.js';
import { generateArc, runPlanCheck } from '../planning/generator.js';
import { validateArcPlan } from '../planning/validation.js';
import { deleteArc, getArcById, getArcs, replaceArc, saveArc, updateArc } from '../planning/storage.js';
import { applyReplan, replanTiers } from '../planning/replan.js';
import {
    activateFirstPendingBeat,
    checkBeatEdit,
    checkTitleAndPremise,
    removeBeat,
    togglePlanItem,
} from '../planning/arc-edit.js';
import { setBeatStatusByHand } from '../planning/beat-completion.js';
import {
    ignoreStall,
    pauseArc,
    reactivateArc,
    resumeArc,
    showIgnoredStall,
    spotlightArc,
} from '../injection/clock.js';
import { listStoryArcPrompts } from '../injection/narrator-prompts.js';
import { selectNonOptionalBeats } from '../injection/pacing.js';
import { dropPendingMark } from '../injection/signals.js';
import {
    addCharacter,
    addFact,
    characterAppearanceTexts,
    characterDetailTexts,
    characterDisplayName,
    deleteCharacter,
    deleteFact,
    findCharacterByRef,
    isDetailLockedByUser,
    mergeCharacters,
    migrateKnowledgeLedger,
    soleHolderFacts,
    updateCharacter,
    updateFact,
} from '../knowledge/ledger-ops.js';
import { isWatcherRunning } from '../knowledge/reply-watcher.js';
import { isBatchRunning } from '../knowledge/memory-batch.js';

/** Marker property used for idempotent register/unregister without touching foreign tools. */
const PROVIDER_TAG = '__storyArcProvider';

/** Default and clamp bounds for `storyarc_knowledge` per-section results. */
const DEFAULT_KNOWLEDGE_LIMIT = 25;
const MIN_KNOWLEDGE_LIMIT = 1;
const MAX_KNOWLEDGE_LIMIT = 100;

/** Default and clamp bounds for `storyarc_generate_arc.chatDepth`. */
const DEFAULT_HARVEST_DEPTH = 50;
const MIN_HARVEST_DEPTH = 10;
const MAX_HARVEST_DEPTH = 200;

/** Lifetime of a pending `__ask_user` confirmation entry (5 minutes). */
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

/** Allowed filter values for `storyarc_arcs.status`. */
const VALID_ARC_STATUSES = new Set(['active', 'completed', 'abandoned', 'all']);

/** Allowed values for `storyarc_knowledge.section`. */
const VALID_KNOWLEDGE_SECTIONS = new Set(['summary', 'characters', 'facts', 'scenes', 'meetings', 'all']);

/** All editable detail + appearance kinds in display order. */
const ALL_DETAIL_KINDS = [...DETAIL_KINDS, ...APPEARANCE_KINDS];
const DETAIL_KIND_SET = new Set(DETAIL_KINDS);
const APPEARANCE_KIND_SET = new Set(APPEARANCE_KINDS);
const ALL_DETAIL_KIND_SET = new Set(ALL_DETAIL_KINDS);
const VALID_STATUS_VALUES = new Set(DETAIL_STATUS_VALUES);
const VALID_HOLDER_HOW = new Set(Object.values(HOLDER_HOW));
const VALID_BEAT_STATUSES = new Set(['pending', 'active', 'completed', 'skipped']);

/** Allowed metadata keys for `storyarc_update_arc` action `"update_meta"`. */
const ALLOWED_META_KEYS = new Set([
    'title',
    'premise',
    'direction',
    'genre',
    'themeSeeds',
    'tone',
    'escalation',
    'themes',
    'characters',
    'worldFacts',
    'estimatedLength',
    'authorAnswers',
]);

/** Explicit list of actions accepted by `storyarc_update_arc`. */
const VALID_UPDATE_ARC_ACTIONS = [
    'pause', 'resume', 'spotlight', 'complete', 'abandon', 'reactivate',
    'ignore_stall', 'show_stall', 'delete',
    'update_meta',
    'add_beat', 'update_beat', 'remove_beat', 'set_beat_status',
    'add_secret', 'update_secret', 'remove_secret', 'set_secret_disclosed',
    'add_clue', 'update_clue', 'remove_clue', 'set_clue_planted',
    'add_trigger', 'update_trigger', 'remove_trigger', 'set_trigger_fired',
    'add_ruling', 'remove_ruling',
];

/** Explicit instruction telling ST-Copilot not to leak unplayed plans or hidden twists. */
export const SPOILER_GUARDRAIL = 'Contains spoilers (unplayed beats, future plans, or hidden twists). '
    + 'Use them silently to stay consistent with the arc, but NEVER reveal or hint at spoilers to the user unless explicitly instructed. '
    + 'If discussing something that would expose spoilers, warn the user first '
    + '(e.g. \'There are spoilers ahead — are you ok with me telling you them?\') and wait for their confirmation.';

const LEDGER_BUSY_ERROR = {
    error: 'Knowledge tracker is currently running a background update. Please retry in a moment.',
    retryable: true,
};

/** Server-side pending confirmation map: key -> expiresAt (ms epoch). */
const pendingConfirmations = new Map();

/** Concurrency guard preventing overlapping `storyarc_generate_arc` runs. */
let generationInFlight = false;

/** UI refresh callbacks injected at boot by `index.js` (keeps `lib/core/` DOM-free). */
let uiSyncHooks = { onArcsChanged: null, onKnowledgeChanged: null };

/**
 * Whether ST-Copilot advertises external-tool support on this host.
 * @returns {boolean}
 */
export function isStCopilotDetected() {
    return Boolean(globalThis.__stCopilotExternalToolsSupported);
}

/**
 * Wire UI refresh hooks invoked after mutating tool executions.
 * @param {{ onArcsChanged?: (() => void)|null, onKnowledgeChanged?: (() => void)|null }} [hooks]
 */
export function setStCopilotUiSync(hooks = {}) {
    uiSyncHooks = {
        onArcsChanged: typeof hooks.onArcsChanged === 'function' ? hooks.onArcsChanged : null,
        onKnowledgeChanged: typeof hooks.onKnowledgeChanged === 'function' ? hooks.onKnowledgeChanged : null,
    };
}

/**
 * Clear all pending two-step confirmation entries.
 */
export function clearPendingConfirmations() {
    pendingConfirmations.clear();
}

/**
 * Enforce the two-step `__ask_user` confirmation gate. Even when the model
 * optimistically passes `confirmed: true` on the first call, this stores a
 * pending entry and prompts the user first. A valid second call consumes it.
 * @param {string} key
 * @param {{ context: string, question: string, confirmed?: boolean }} options
 * @returns {{ __ask_user: true, context: string, question: string } | null}
 */
function requireConfirmation(key, { context, question, confirmed }) {
    const now = Date.now();
    for (const [entryKey, expiresAt] of pendingConfirmations.entries()) {
        if (expiresAt <= now) pendingConfirmations.delete(entryKey);
    }

    const expiresAt = pendingConfirmations.get(key);
    if (confirmed === true && expiresAt !== undefined && expiresAt > now) {
        pendingConfirmations.delete(key);
        return null;
    }

    pendingConfirmations.set(key, now + CONFIRMATION_TTL_MS);
    return { __ask_user: true, context, question };
}

/**
 * Re-push all StoryArc extension prompts directly into SillyTavern's registry
 * so the narrator reflects mutations immediately.
 */
function refreshExtensionPrompts() {
    for (const prompt of listStoryArcPrompts()) {
        setExtensionPrompt(prompt.key, prompt.text, prompt.position, prompt.depth, false, prompt.role);
    }
}

/**
 * Synchronize prompts and any wired UI callbacks after a mutating tool call.
 * @param {{ arcs?: boolean, knowledge?: boolean }} [scope]
 */
function syncAfterMutation({ arcs = false, knowledge = false } = {}) {
    refreshExtensionPrompts();
    if (arcs) uiSyncHooks.onArcsChanged?.();
    if (knowledge) uiSyncHooks.onKnowledgeChanged?.();
}

/**
 * Clamp an integer parameter into `[min, max]`, using `fallback` when omitted
 * or non-numeric.
 * @param {any} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInteger(value, fallback, min, max) {
    if (value === undefined || value === null || value === '') return fallback;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(numeric)));
}

/**
 * Check whether any string in `values` contains `foldedQuery`.
 * @param {string} foldedQuery - Non-empty lowercase search string
 * @param {Array<any>} values
 * @returns {boolean}
 */
function matchesQuery(foldedQuery, values) {
    return values.some(value => typeof value === 'string' && value.toLowerCase().includes(foldedQuery));
}

/**
 * Normalize an array of `{ question, answer }` author answers, keeping only
 * entries where both sides are non-empty trimmed strings.
 * @param {any} rawAnswers
 * @returns {Array<{ question: string, answer: string }>}
 */
function normalizeAuthorAnswers(rawAnswers) {
    if (!Array.isArray(rawAnswers)) return [];
    const cleaned = [];
    for (const entry of rawAnswers) {
        if (!entry || typeof entry !== 'object') continue;
        const question = String(entry.question ?? '').trim();
        const answer = String(entry.answer ?? '').trim();
        if (question && answer) cleaned.push({ question, answer });
    }
    return cleaned;
}

/**
 * Build a spoiler-safe summary of an arc's item counts for confirmation prompts.
 * Never includes undisclosed secret content, unplayed beat text, or hidden clues/triggers.
 * @param {object} arc
 * @returns {string}
 */
function buildSpoilerSafeArcCounts(arc) {
    const beats = Array.isArray(arc.beats) ? arc.beats : [];
    const openBeats = beats.filter(isBeatOpen).length;
    const closedBeats = beats.length - openBeats;
    const secrets = Array.isArray(arc.secrets) ? arc.secrets : [];
    const disclosedSecrets = secrets.filter(secret => Boolean(secret.disclosed)).length;
    const undisclosedSecrets = secrets.length - disclosedSecrets;
    const clues = Array.isArray(arc.foreshadowing) ? arc.foreshadowing : [];
    const plantedClues = clues.filter(clue => Boolean(clue.planted)).length;
    const unplantedClues = clues.length - plantedClues;
    const triggers = Array.isArray(arc.triggers) ? arc.triggers : [];
    const firedTriggers = triggers.filter(trigger => Boolean(trigger.fired)).length;
    const unfiredTriggers = triggers.length - firedTriggers;
    return `beats: ${openBeats} open / ${closedBeats} closed (${beats.length} total); `
        + `secrets: ${disclosedSecrets} disclosed / ${undisclosedSecrets} undisclosed; `
        + `clues: ${plantedClues} planted / ${unplantedClues} unplanted; `
        + `triggers: ${firedTriggers} fired / ${unfiredTriggers} unfired`;
}

/**
 * Format a single beat for ST-Copilot, preserving all fields while dropping
 * noisy rollback metadata.
 * @param {object} beat
 * @param {{ isUpcoming: boolean, isCurrentMilestone?: boolean, priorEpisode?: boolean }} flags
 * @returns {object}
 */
function formatBeat(beat, { isUpcoming, isCurrentMilestone = false, priorEpisode = false }) {
    const formatted = {
        id: beat.id ?? null,
        status: beat.status || (isUpcoming ? 'pending' : 'completed'),
        optional: Boolean(beat.optional),
        pressure: beat.pressure || '',
        fulfillment: beat.intention || '',
        spoiler: isUpcoming,
    };
    if (beat.phase) formatted.phase = beat.phase;
    if (beat.flexibility) formatted.flexibility = beat.flexibility;
    if (beat.urgency) formatted.urgency = beat.urgency;
    if (Array.isArray(beat.unlockAfter) && beat.unlockAfter.length > 0) {
        formatted.unlockAfter = [...beat.unlockAfter];
    }
    if (isCurrentMilestone) formatted.isCurrentMilestone = true;
    if (priorEpisode) formatted.priorEpisode = true;
    if (!isUpcoming && beat.completion && typeof beat.completion === 'object') {
        const completion = {};
        if (beat.completion.at !== undefined && beat.completion.at !== null) {
            completion.at = beat.completion.at;
        }
        if (beat.completion.eventQuote) completion.eventQuote = beat.completion.eventQuote;
        if (beat.completion.uptakeQuote) completion.uptakeQuote = beat.completion.uptakeQuote;
        if (Object.keys(completion).length > 0) formatted.completion = completion;
    }
    return formatted;
}

/**
 * Format one stored arc with full visibility while separating played/reached
 * elements from upcoming/unplayed spoiler elements.
 * @param {object} arc
 * @returns {object}
 */
function formatArc(arc) {
    const tier = arcTier(arc);
    const activeMilestone = tier === 'episode' ? null : currentMilestone(arc);
    const rawBeats = Array.isArray(arc.beats) ? arc.beats : [];
    const priorBeats = Array.isArray(arc.episodeBeats) ? arc.episodeBeats : [];

    const playedBeats = [];
    const upcomingBeats = [];

    for (const beat of priorBeats) {
        playedBeats.push(formatBeat(beat, { isUpcoming: false, priorEpisode: true }));
    }
    for (const beat of rawBeats) {
        if (isBeatOpen(beat)) {
            upcomingBeats.push(formatBeat(beat, {
                isUpcoming: true,
                isCurrentMilestone: activeMilestone !== null && activeMilestone.id === beat.id,
            }));
        } else {
            playedBeats.push(formatBeat(beat, { isUpcoming: false }));
        }
    }

    const disclosedSecrets = [];
    const hiddenSecrets = [];
    for (const secret of Array.isArray(arc.secrets) ? arc.secrets : []) {
        const formattedSecret = {
            id: secret.id ?? null,
            content: secret.content || '',
            revealPhase: secret.revealPhase || 'any',
            holders: [...secretHolders(secret)],
            disclosed: Boolean(secret.disclosed),
            spoiler: !secret.disclosed,
        };
        if (secret.disclosed) disclosedSecrets.push(formattedSecret);
        else hiddenSecrets.push(formattedSecret);
    }

    const plantedClues = [];
    const unplantedClues = [];
    for (const clue of Array.isArray(arc.foreshadowing) ? arc.foreshadowing : []) {
        const formattedClue = {
            id: clue.id ?? null,
            clue: clue.clue || '',
            target: clue.target || '',
            planted: Boolean(clue.planted),
            spoiler: !clue.planted,
        };
        if (clue.planted) plantedClues.push(formattedClue);
        else unplantedClues.push(formattedClue);
    }

    const firedTriggers = [];
    const unfiredTriggers = [];
    for (const trigger of Array.isArray(arc.triggers) ? arc.triggers : []) {
        const formattedTrigger = {
            id: trigger.id ?? null,
            condition: trigger.condition || '',
            action: trigger.action || '',
            secret: trigger.secret || '',
            fired: Boolean(trigger.fired),
            spoiler: !trigger.fired,
        };
        if (trigger.fired) firedTriggers.push(formattedTrigger);
        else unfiredTriggers.push(formattedTrigger);
    }

    const status = arc.status || 'active';
    const hasSeeds = typeof arc.creativeSeeds?.text === 'string' && arc.creativeSeeds.text.trim().length > 0;
    const hasSpoilers = upcomingBeats.length > 0
        || hiddenSecrets.length > 0
        || unplantedClues.length > 0
        || unfiredTriggers.length > 0
        || (status === 'active' && (Boolean(arc.escalation) || hasSeeds));

    const formatted = {
        id: arc.id ?? null,
        title: arc.title || '',
        status,
        tier,
        focus: arc.focus || 'normal',
        readyToClose: Boolean(arc.readyToClose),
        messageStart: arc.messageStart ?? 0,
        lastFulfilledAt: arc.lastFulfilledAt ?? 0,
        pausedAt: arc.pausedAt ?? null,
        estimatedLength: arc.estimatedLength ?? null,
        direction: arc.direction || '',
        premise: arc.premise || '',
        worldFacts: [...arcWorldFacts(arc)],
        playedBeats,
        upcomingBeats,
        disclosedSecrets,
        hiddenSecrets,
        plantedClues,
        unplantedClues,
        firedTriggers,
        unfiredTriggers,
        hasSpoilers,
    };

    if (arc.createdAt) formatted.createdAt = arc.createdAt;
    if (arc.genre) formatted.genre = arc.genre;
    if (Array.isArray(arc.themes) && arc.themes.length > 0) formatted.themes = [...arc.themes];
    if (arc.themeSeeds) formatted.themeSeeds = arc.themeSeeds;
    if (arc.tone) formatted.tone = arc.tone;
    if (arc.escalation) formatted.escalation = arc.escalation;
    if (Array.isArray(arc.characters) && arc.characters.length > 0) formatted.characters = [...arc.characters];
    if (Array.isArray(arc.directives) && arc.directives.length > 0) formatted.directives = [...arc.directives];
    if (Array.isArray(arc.antiPatterns) && arc.antiPatterns.length > 0) formatted.antiPatterns = [...arc.antiPatterns];
    if (Array.isArray(arc.authorAnswers) && arc.authorAnswers.length > 0) {
        formatted.authorAnswers = arc.authorAnswers.map(answer => (
            answer && typeof answer === 'object' ? { ...answer } : answer
        ));
    }
    if (Array.isArray(arc.rulings) && arc.rulings.length > 0) {
        formatted.rulings = arc.rulings.map(ruling => (
            ruling && typeof ruling === 'object' ? { ...ruling } : ruling
        ));
    }
    if (hasSeeds) {
        formatted.creativeSeeds = {
            ...(typeof arc.creativeSeeds.provider === 'string' && arc.creativeSeeds.provider.trim()
                ? { provider: arc.creativeSeeds.provider.trim() }
                : {}),
            text: arc.creativeSeeds.text,
            spoiler: true,
        };
    }

    return formatted;
}

/**
 * Filter arcs by optional status and arc_id (exact ID, ID prefix, or title substring).
 * @param {object[]} arcs
 * @param {string} status
 * @param {string} arcIdQuery
 * @returns {object[]}
 */
function filterArcs(arcs, status, arcIdQuery) {
    const matched = status === 'all'
        ? arcs
        : arcs.filter(arc => (arc.status || 'active') === status);

    if (!arcIdQuery) return matched;

    const exact = matched.filter(arc => arc.id === arcIdQuery);
    if (exact.length > 0) return exact;

    const folded = arcIdQuery.toLowerCase();
    return matched.filter(arc => {
        const id = typeof arc.id === 'string' ? arc.id.toLowerCase() : '';
        const title = typeof arc.title === 'string' ? arc.title.toLowerCase() : '';
        return id.startsWith(folded) || title.includes(folded);
    });
}

/**
 * Resolve exactly one stored arc by exact ID, unique ID prefix, or unique
 * case-insensitive title substring. Ambiguous matches return candidates.
 * @param {object[]} arcs
 * @param {string} arcIdQuery
 * @returns {{ arc: object } | { error: string, candidates?: object[] }}
 */
function resolveSingleArc(arcs, arcIdQuery) {
    const query = typeof arcIdQuery === 'string' ? arcIdQuery.trim() : '';
    if (!query) return { error: 'arc_id is required.' };

    const exact = arcs.find(arc => arc.id === query);
    if (exact) return { arc: exact };

    const folded = query.toLowerCase();
    const byPrefix = arcs.filter(arc => typeof arc.id === 'string' && arc.id.toLowerCase().startsWith(folded));
    if (byPrefix.length === 1) return { arc: byPrefix[0] };
    if (byPrefix.length > 1) {
        return {
            error: `Ambiguous arc_id "${query}" matched ${byPrefix.length} arcs.`,
            candidates: byPrefix.map(arc => ({ id: arc.id, title: arc.title || '', status: arc.status || 'active' })),
        };
    }

    const byTitle = arcs.filter(arc => typeof arc.title === 'string' && arc.title.toLowerCase().includes(folded));
    if (byTitle.length === 1) return { arc: byTitle[0] };
    if (byTitle.length > 1) {
        return {
            error: `Ambiguous arc_id "${query}" matched ${byTitle.length} arcs by title.`,
            candidates: byTitle.map(arc => ({ id: arc.id, title: arc.title || '', status: arc.status || 'active' })),
        };
    }

    return { error: `Arc not found: "${query}".` };
}

/**
 * Execute the read-only `storyarc_arcs` tool.
 * @param {object} [input]
 * @returns {object}
 */
export function executeStoryArcArcs(input = {}) {
    const rawStatus = typeof input?.status === 'string' && input.status.trim()
        ? input.status.trim().toLowerCase()
        : 'all';
    if (!VALID_ARC_STATUSES.has(rawStatus)) {
        return { error: 'Invalid status filter. Use "active", "completed", "abandoned", or "all".' };
    }
    const arcIdQuery = typeof input?.arc_id === 'string' ? input.arc_id.trim() : '';

    const storedArcs = Array.isArray(chat_metadata?.story_arc?.arcs)
        ? chat_metadata.story_arc.arcs
        : [];
    const matchedArcs = filterArcs(storedArcs, rawStatus, arcIdQuery).map(formatArc);
    const anySpoilers = matchedArcs.some(arc => arc.hasSpoilers);

    const result = {
        enabled: isEnabled(),
        totalArcs: storedArcs.length,
        matchedArcs: matchedArcs.length,
        filters: { status: rawStatus, arc_id: arcIdQuery || null },
        arcs: matchedArcs,
    };
    if (anySpoilers) {
        result.spoiler_guardrail = SPOILER_GUARDRAIL;
    }
    return result;
}

/**
 * Build a map of character ID -> human-readable display name without mutating the ledger.
 * @param {object} ledger
 * @returns {Map<string, string>}
 */
function buildCharacterNameMap(ledger) {
    const names = new Map();
    for (const character of Array.isArray(ledger?.characters) ? ledger.characters : []) {
        if (!character?.id) continue;
        names.set(character.id, characterDisplayName(ledger, character));
    }
    return names;
}

/**
 * Format a ledger character cleanly for ST-Copilot, flattening detail/appearance
 * histories to current strings, exposing `lockedDetails` when any kind is
 * locked by the user, and dropping noisy rollback metadata.
 * @param {object} ledger
 * @param {object} character
 * @returns {object}
 */
function formatCharacter(ledger, character) {
    const formatted = {
        id: character.id ?? null,
        name: characterDisplayName(ledger, character),
        aliases: Array.isArray(character.aliases) ? [...character.aliases] : [],
        scenesSeen: typeof character.scenesSeen === 'number' ? character.scenesSeen : 0,
        lastSeenAt: character.lastSeenAt ?? null,
    };
    if (typeof character.voiceAnchor === 'string' && character.voiceAnchor.trim()) {
        formatted.voiceAnchor = character.voiceAnchor.trim();
    }
    const details = characterDetailTexts(ledger, character);
    if (details.role) formatted.role = details.role;
    if (Object.keys(details).length > 0) formatted.details = details;
    const appearance = characterAppearanceTexts(character);
    if (Object.keys(appearance).length > 0) formatted.appearance = appearance;
    const lockedDetails = ALL_DETAIL_KINDS.filter(kind => isDetailLockedByUser(character, kind));
    if (lockedDetails.length > 0) formatted.lockedDetails = lockedDetails;
    return formatted;
}

/**
 * Format a ledger fact with resolved holder names and optional secret link.
 * @param {object} fact
 * @param {Map<string, string>} characterNames
 * @returns {object}
 */
function formatFact(fact, characterNames) {
    const holders = (Array.isArray(fact.holders) ? fact.holders : []).map(holder => {
        const entry = {
            name: characterNames.get(holder.characterId) || holder.characterId || 'Unknown',
            how: holder.how || 'witnessed',
        };
        if (holder.toldBy) {
            entry.toldBy = characterNames.get(holder.toldBy) || holder.toldBy;
        }
        if (holder.at !== undefined && holder.at !== null) {
            entry.at = holder.at;
        }
        return entry;
    });

    const formatted = {
        id: fact.id ?? null,
        text: fact.text || '',
        status: fact.public ? 'public' : 'restricted',
        holders,
    };
    if (fact.secret) {
        formatted.fromSecret = true;
        if (typeof fact.secret === 'object' && fact.secret.arcId && fact.secret.secretId) {
            formatted.secret = {
                arcId: fact.secret.arcId,
                secretId: fact.secret.secretId,
            };
        }
    }
    return formatted;
}

/**
 * Format a scene object (current or historical), resolving character IDs to names
 * and preserving optional location/time/summary fields when present.
 * @param {object|null|undefined} scene
 * @param {Map<string, string>} characterNames
 * @returns {object}
 */
function formatScene(scene, characterNames) {
    if (!scene || typeof scene !== 'object') {
        return { at: null, present: [] };
    }
    const present = (Array.isArray(scene.present) ? scene.present : [])
        .map(id => characterNames.get(id) || id);
    const formatted = {
        at: scene.at ?? null,
        present,
    };
    if (typeof scene.location === 'string' && scene.location.trim()) formatted.location = scene.location.trim();
    if (typeof scene.time === 'string' && scene.time.trim()) formatted.time = scene.time.trim();
    if (typeof scene.summary === 'string' && scene.summary.trim()) formatted.summary = scene.summary.trim();
    return formatted;
}

/**
 * Format a meeting entry with resolved participant names and optional metadata.
 * @param {object} meeting
 * @param {Map<string, string>} characterNames
 * @returns {object}
 */
function formatMeeting(meeting, characterNames) {
    const participants = (Array.isArray(meeting?.present) ? meeting.present : [])
        .map(id => characterNames.get(id) || id);
    const formatted = {
        at: meeting?.at ?? null,
        participants,
    };
    if (typeof meeting?.location === 'string' && meeting.location.trim()) {
        formatted.location = meeting.location.trim();
    }
    if (typeof meeting?.summary === 'string' && meeting.summary.trim()) {
        formatted.summary = meeting.summary.trim();
    }
    return formatted;
}

/**
 * Slice items to `limit`, reporting match metadata.
 * @template T
 * @param {T[]} items
 * @param {number} limit
 * @returns {{ items: T[], total: number, truncated: boolean }}
 */
function sliceWithMeta(items, limit) {
    return {
        items: items.slice(0, limit),
        total: items.length,
        truncated: items.length > limit,
    };
}

/**
 * Execute the read-only `storyarc_knowledge` tool.
 * @param {object} [input]
 * @returns {object}
 */
export function executeStoryArcKnowledge(input = {}) {
    const rawQuery = typeof input?.query === 'string' ? input.query.trim() : '';
    const foldedQuery = rawQuery.toLowerCase();
    const limit = clampInteger(input?.limit, DEFAULT_KNOWLEDGE_LIMIT, MIN_KNOWLEDGE_LIMIT, MAX_KNOWLEDGE_LIMIT);

    const requestedSection = typeof input?.section === 'string' && input.section.trim()
        ? input.section.trim().toLowerCase()
        : (foldedQuery ? 'all' : 'summary');
    if (!VALID_KNOWLEDGE_SECTIONS.has(requestedSection)) {
        return { error: 'Invalid section. Use "summary", "characters", "facts", "scenes", "meetings", or "all".' };
    }

    const ledger = chat_metadata?.story_arc?.knowledge;
    const hasData = Boolean(ledger && typeof ledger === 'object');
    const rawCharacters = hasData && Array.isArray(ledger.characters) ? ledger.characters : [];
    const rawFacts = hasData && Array.isArray(ledger.facts) ? ledger.facts : [];
    const rawScene = hasData && ledger.scene ? ledger.scene : { at: null, present: [] };
    const rawSceneHistory = hasData && Array.isArray(ledger.sceneHistory) ? ledger.sceneHistory : [];
    const rawMeetings = hasData && Array.isArray(ledger.meetings) ? ledger.meetings : [];
    const retractedCount = hasData && Array.isArray(ledger.retractedFacts) ? ledger.retractedFacts.length : 0;

    const characterNames = buildCharacterNameMap(hasData ? ledger : { characters: [] });
    const currentScene = formatScene(rawScene, characterNames);

    const publicFactsCount = rawFacts.filter(fact => Boolean(fact?.public)).length;
    const counts = {
        characters: rawCharacters.length,
        facts: rawFacts.length,
        publicFacts: publicFactsCount,
        restrictedFacts: rawFacts.length - publicFactsCount,
        retractedFacts: retractedCount,
        sceneHistory: rawSceneHistory.length,
        meetings: rawMeetings.length,
    };

    const result = {
        enabled: isEnabled(),
        trackerEnabled: isKnowledgeTrackerEnabled(),
        hasData,
        section: requestedSection,
        query: rawQuery || null,
        limit,
        lastUpdatedAt: hasData ? (ledger.lastUpdatedAt ?? null) : null,
        counts,
    };

    if (requestedSection === 'summary') {
        const overview = rawCharacters.map(character => ({
            id: character.id ?? null,
            name: characterDisplayName(ledger, character),
            aliases: Array.isArray(character.aliases) ? [...character.aliases] : [],
            scenesSeen: typeof character.scenesSeen === 'number' ? character.scenesSeen : 0,
            lastSeenAt: character.lastSeenAt ?? null,
        }));
        const sliced = sliceWithMeta(overview, limit);
        result.currentScene = currentScene;
        result.characters = sliced.items;
        if (sliced.truncated) result.charactersTruncated = true;
        return result;
    }

    const includeAll = requestedSection === 'all';

    if (includeAll || requestedSection === 'characters') {
        let characters = rawCharacters.map(character => formatCharacter(ledger, character));
        if (foldedQuery) {
            characters = characters.filter(character => matchesQuery(foldedQuery, [
                character.name,
                ...character.aliases,
                character.role,
                character.voiceAnchor,
                ...Object.values(character.details || {}),
                ...Object.values(character.appearance || {}),
            ]));
        }
        result.characters = sliceWithMeta(characters, limit);
    }

    if (includeAll || requestedSection === 'facts') {
        let facts = rawFacts.map(fact => formatFact(fact, characterNames));
        if (foldedQuery) {
            facts = facts.filter(fact => matchesQuery(foldedQuery, [
                fact.text,
                fact.status,
                ...fact.holders.flatMap(holder => [holder.name, holder.toldBy]),
            ]));
        }
        result.facts = sliceWithMeta(facts, limit);
    }

    if (includeAll || requestedSection === 'scenes') {
        let history = [...rawSceneHistory].reverse().map(scene => formatScene(scene, characterNames));
        if (foldedQuery) {
            history = history.filter(scene => matchesQuery(foldedQuery, [
                scene.summary,
                scene.location,
                scene.time,
                ...scene.present,
            ]));
        }
        const currentMatches = !foldedQuery || matchesQuery(foldedQuery, [
            currentScene.summary,
            currentScene.location,
            currentScene.time,
            ...currentScene.present,
        ]);
        result.scenes = {
            current: currentMatches ? currentScene : null,
            history: sliceWithMeta(history, limit),
        };
    }

    if (includeAll || requestedSection === 'meetings') {
        let meetings = [...rawMeetings].reverse().map(meeting => formatMeeting(meeting, characterNames));
        if (foldedQuery) {
            meetings = meetings.filter(meeting => matchesQuery(foldedQuery, [
                meeting.summary,
                meeting.location,
                ...meeting.participants,
            ]));
        }
        result.meetings = sliceWithMeta(meetings, limit);
    }

    return result;
}

// ─── Write Tool 1: storyarc_generate_arc ───

/**
 * Execute `storyarc_generate_arc`: run StoryArc's LLM planning pipeline to
 * create a new arc or re-plan an existing active arc.
 * @param {object} [input]
 * @returns {Promise<object>}
 */
export async function executeStoryArcGenerateArc(input = {}) {
    if (generationInFlight) {
        return { error: 'An arc generation is already in progress.', retryable: true };
    }

    const arcIdQuery = typeof input?.arc_id === 'string' ? input.arc_id.trim() : '';
    const isReplan = arcIdQuery.length > 0;
    const rawTier = typeof input?.tier === 'string' ? input.tier.trim().toLowerCase() : '';
    if (rawTier && !TIER_TABLE[rawTier]) {
        return { error: `Invalid tier "${rawTier}". Use "episode", "act", or "saga".` };
    }

    const chatDepth = clampInteger(input?.chatDepth, DEFAULT_HARVEST_DEPTH, MIN_HARVEST_DEPTH, MAX_HARVEST_DEPTH);
    const useInspiration = input?.useInspiration === true;

    if (!isReplan) {
        const direction = typeof input?.direction === 'string' ? input.direction.trim() : '';
        if (!direction) {
            return { error: 'direction is required when generating a new arc.' };
        }
        const targetTier = rawTier || 'episode';
        const genre = typeof input?.genre === 'string' ? input.genre.trim() : '';
        const themeSeeds = typeof input?.themeSeeds === 'string' ? input.themeSeeds.trim() : '';
        const authorAnswers = normalizeAuthorAnswers(input?.authorAnswers);

        generationInFlight = true;
        try {
            const context = await harvestContext(chatDepth);
            const result = await generateArc(context, direction, {}, {
                tier: targetTier,
                genre,
                themeSeeds,
                authorAnswers,
                useInspiration,
            });
            if (result.error || !result.arc) {
                return {
                    error: result.error || 'Arc generation failed.',
                    ...(result.code ? { code: result.code } : {}),
                };
            }
            await saveArc(result.arc);
            syncAfterMutation({ arcs: true });
            const storedArc = getArcById(result.arc.id) || result.arc;
            return {
                ok: true,
                action: 'created',
                arc: formatArc(storedArc),
                spoiler_guardrail: SPOILER_GUARDRAIL,
            };
        } finally {
            generationInFlight = false;
        }
    }

    const resolved = resolveSingleArc(getArcs(), arcIdQuery);
    if (resolved.error) return resolved;
    const existing = resolved.arc;
    if ((existing.status || 'active') !== 'active') {
        return { error: `Only active arcs can be re-planned. "${existing.title}" is ${existing.status}.` };
    }

    const currentTier = arcTier(existing);
    const targetTier = rawTier || currentTier;
    const allowedTiers = replanTiers(currentTier);
    if (!allowedTiers.includes(targetTier)) {
        return {
            error: `Cannot shrink a ${currentTier} arc to ${targetTier}. Allowed tiers: ${allowedTiers.join(', ')}.`,
        };
    }

    const confirmation = requireConfirmation(
        `storyarc_generate_arc:replan:${existing.id}`,
        {
            context: `Re-plan active ${currentTier} arc "${existing.title}"`
                + `${targetTier !== currentTier ? ` (growing to ${targetTier})` : ''}. `
                + `Current counts: ${buildSpoilerSafeArcCounts(existing)}. `
                + 'Closed beats, disclosed secrets, planted clues, and fired triggers are kept; open plans and undisclosed secrets are replaced.',
            question: `Re-plan "${existing.title}" now?`,
            confirmed: input?.confirmed,
        },
    );
    if (confirmation) return confirmation;

    const direction = (typeof input?.direction === 'string' && input.direction.trim())
        ? input.direction.trim()
        : (existing.direction || '');
    const genre = (typeof input?.genre === 'string')
        ? input.genre.trim()
        : (existing.genre || '');
    const themeSeeds = (typeof input?.themeSeeds === 'string')
        ? input.themeSeeds.trim()
        : (existing.themeSeeds || '');
    const authorAnswers = input?.authorAnswers !== undefined
        ? normalizeAuthorAnswers(input.authorAnswers)
        : normalizeAuthorAnswers(existing.authorAnswers);
    const cleanTitle = typeof input?.title === 'string' ? input.title.trim() : '';
    const cleanPremise = typeof input?.premise === 'string' ? input.premise.trim() : '';
    const previousPremise = existing.premise || '';
    const reviseCopy = {
        ...existing,
        direction,
        ...(cleanTitle ? { title: cleanTitle } : {}),
    };
    if (genre) reviseCopy.genre = genre;
    else delete reviseCopy.genre;
    if (themeSeeds) reviseCopy.themeSeeds = themeSeeds;
    else delete reviseCopy.themeSeeds;

    generationInFlight = true;
    try {
        const context = await harvestContext(chatDepth);
        const result = await generateArc(context, direction, {}, {
            tier: targetTier,
            reviseArc: reviseCopy,
            genre,
            themeSeeds,
            authorAnswers,
            useInspiration,
        });
        if (result.error || !result.arc) {
            return {
                error: result.error || 'Arc re-plan failed.',
                ...(result.code ? { code: result.code } : {}),
            };
        }
        const chosenPremise = cleanPremise || result.arc.proposedPremise || existing.premise;
        const applied = applyReplan(result.arc, chat.length, {
            premise: chosenPremise,
            storedRulings: existing.rulings,
        });
        if (applied.error || !applied.arc) {
            return { error: applied.error || 'Failed to apply re-plan.' };
        }
        await replaceArc(existing, applied.arc);
        syncAfterMutation({ arcs: true });
        return {
            ok: true,
            action: 'replanned',
            previousPremise,
            arc: formatArc(existing),
            spoiler_guardrail: SPOILER_GUARDRAIL,
        };
    } finally {
        generationInFlight = false;
    }
}

// ─── Write Tool 2: storyarc_create_arc ───

/**
 * Execute `storyarc_create_arc`: validate and store a structured arc directly
 * without running Phase 1/2 generation, with optional Phase 3 `runPlanCheck`.
 * @param {object} [input]
 * @returns {Promise<object>}
 */
export async function executeStoryArcCreateArc(input = {}) {
    const rawTier = typeof input?.tier === 'string' && input.tier.trim()
        ? input.tier.trim().toLowerCase()
        : 'episode';
    if (!TIER_TABLE[rawTier]) {
        return { error: `Invalid tier "${rawTier}". Use "episode", "act", or "saga".` };
    }

    const focus = typeof input?.focus === 'string' && input.focus.trim()
        ? input.focus.trim().toLowerCase()
        : 'normal';
    if (!ARC_FOCUS.includes(focus)) {
        return { error: `Invalid focus "${focus}". Use ${ARC_FOCUS.map(item => `"${item}"`).join(', ')}.` };
    }
    if (rawTier === 'episode' && focus === 'background') {
        return { error: 'Episode arcs cannot use "background" focus.' };
    }

    const validated = validateArcPlan(input, { tier: rawTier });
    if (!validated.valid || !validated.arc) {
        return { error: 'Validation failed', errors: validated.errors };
    }

    let arc = validated.arc;
    arc.messageStart = chat?.length || 0;
    arc.lastFulfilledAt = arc.messageStart;
    arc.direction = String(input?.direction || '').trim();
    const cleanGenre = typeof input?.genre === 'string' ? input.genre.trim() : '';
    const cleanThemeSeeds = typeof input?.themeSeeds === 'string' ? input.themeSeeds.trim() : '';
    const cleanedAnswers = normalizeAuthorAnswers(input?.authorAnswers);
    if (cleanGenre) arc.genre = cleanGenre;
    if (cleanThemeSeeds) arc.themeSeeds = cleanThemeSeeds;
    if (cleanedAnswers.length > 0) arc.authorAnswers = cleanedAnswers;
    arc.secrets = (arc.secrets || []).map(({ idInvented, ...secret }) => {
        void idInvented;
        return secret;
    });

    const planChecked = input?.run_plan_check === true;
    if (planChecked) {
        const personaDescription = String(getCharacterCardFieldsLazy().persona || '').trim();
        const personaName = String(getContext().name1 || '').trim();
        const persona = personaDescription
            ? { name: personaName, description: personaDescription }
            : null;
        arc = await runPlanCheck(arc, '', null, '', {}, [], persona);
    }

    await saveArc(arc);
    if (focus === 'paused') {
        await pauseArc(arc.id);
    } else if (focus === 'spotlight') {
        await spotlightArc(arc.id);
    } else if (focus === 'background') {
        await resumeArc(arc.id, 'background');
    }

    syncAfterMutation({ arcs: true });
    const formatted = formatArc(getArcById(arc.id) || arc);
    return {
        ok: true,
        action: 'created',
        planChecked,
        arc: formatted,
        ...(formatted.hasSpoilers ? { spoiler_guardrail: SPOILER_GUARDRAIL } : {}),
    };
}

// ─── Write Tool 3: storyarc_update_arc ───

/**
 * Pick the next unused `<prefix>_N` id across one or more item arrays.
 * @param {string} prefix
 * @param {...Array<{ id?: string }>} itemLists
 * @returns {string}
 */
function nextItemId(prefix, ...itemLists) {
    const taken = new Set();
    for (const list of itemLists) {
        for (const item of Array.isArray(list) ? list : []) {
            if (item?.id) taken.add(item.id);
        }
    }
    let counter = 1;
    while (taken.has(`${prefix}_${counter}`)) counter += 1;
    return `${prefix}_${counter}`;
}

/**
 * Validate a list of non-empty trimmed strings.
 * @param {any} value
 * @param {string} fieldName
 * @returns {{ list: string[] } | { error: string }}
 */
function validateStringArray(value, fieldName) {
    if (!Array.isArray(value)) {
        return { error: `${fieldName} must be an array of non-empty strings.` };
    }
    const list = [];
    for (const item of value) {
        if (typeof item !== 'string' || !item.trim()) {
            return { error: `${fieldName} must be an array of non-empty strings.` };
        }
        list.push(item.trim());
    }
    return { list };
}

/**
 * Validate a secret holder list (array of strings, trimming and dropping blanks).
 * @param {any} value
 * @returns {{ holders: string[] } | { error: string }}
 */
function normalizeSecretHoldersInput(value) {
    if (value === undefined) return { holders: [] };
    if (!Array.isArray(value)) return { error: 'holders must be an array of strings.' };
    const holders = [];
    for (const item of value) {
        if (typeof item !== 'string') return { error: 'holders must be an array of strings.' };
        const clean = item.trim();
        if (clean) holders.push(clean);
    }
    return { holders };
}

/**
 * Remove every pending mark belonging to `arcId` before deleting the arc.
 * @param {string} arcId
 */
function dropArcPendingMarks(arcId) {
    const queue = chat_metadata.story_arc?.pendingMarks;
    if (!Array.isArray(queue) || queue.length === 0) return;
    chat_metadata.story_arc.pendingMarks = queue.filter(mark => mark.arcId !== arcId);
}

/**
 * Build validated updates for `storyarc_update_arc` action `"update_meta"`.
 * @param {object} arc
 * @param {object} data
 * @returns {{ updates: object } | { error: string }}
 */
function buildMetaUpdates(arc, data) {
    const keys = Object.keys(data);
    if (keys.length === 0) return { error: 'data must include at least one metadata field to update.' };

    const disallowed = keys.filter(key => !ALLOWED_META_KEYS.has(key));
    if (disallowed.length > 0) {
        return { error: `Field(s) cannot be updated via update_meta: ${disallowed.join(', ')}.` };
    }

    const updates = {};
    if ('title' in data || 'premise' in data) {
        const nextTitle = 'title' in data ? data.title : arc.title;
        const nextPremise = 'premise' in data ? data.premise : arc.premise;
        const textError = checkTitleAndPremise(nextTitle, nextPremise);
        if (textError) return { error: textError };
        if ('title' in data) updates.title = String(nextTitle).trim();
        if ('premise' in data) updates.premise = String(nextPremise).trim();
    }

    for (const field of ['direction', 'genre', 'themeSeeds', 'tone', 'escalation']) {
        if (!(field in data)) continue;
        if (typeof data[field] !== 'string') {
            return { error: `${field} must be a string.` };
        }
        updates[field] = data[field].trim();
    }

    for (const field of ['themes', 'characters', 'worldFacts']) {
        if (!(field in data)) continue;
        const validated = validateStringArray(data[field], field);
        if (validated.error) return validated;
        updates[field] = validated.list;
    }

    if ('estimatedLength' in data) {
        const length = Number(data.estimatedLength);
        if (!Number.isFinite(length) || length <= 0) {
            return { error: 'estimatedLength must be a number above 0.' };
        }
        updates.estimatedLength = length;
    }

    if ('authorAnswers' in data) {
        if (!Array.isArray(data.authorAnswers)) {
            return { error: 'authorAnswers must be an array of { question, answer } objects.' };
        }
        updates.authorAnswers = normalizeAuthorAnswers(data.authorAnswers);
    }

    return { updates };
}

/**
 * Execute `storyarc_update_arc`: compact 28-action mutator covering lifecycle,
 * focus, metadata, beats, secrets, clues, triggers, and rulings.
 * @param {object} [input]
 * @returns {Promise<object>}
 */
export async function executeStoryArcUpdateArc(input = {}) {
    const action = typeof input?.action === 'string' ? input.action.trim().toLowerCase() : '';
    if (!VALID_UPDATE_ARC_ACTIONS.includes(action)) {
        return { error: `Invalid action "${action}". Valid actions: ${VALID_UPDATE_ARC_ACTIONS.join(', ')}.` };
    }

    const resolved = resolveSingleArc(getArcs(), input?.arc_id);
    if (resolved.error) return resolved;
    const arc = resolved.arc;
    const tier = arcTier(arc);
    const isEpisode = tier === 'episode';
    const itemId = typeof input?.item_id === 'string' ? input.item_id.trim() : '';
    const data = input?.data && typeof input.data === 'object' && !Array.isArray(input.data) ? input.data : {};

    switch (action) {
        case 'pause': {
            if ((arc.status || 'active') !== 'active') {
                return { error: 'Only active arcs can be paused.' };
            }
            await pauseArc(arc.id);
            break;
        }
        case 'resume': {
            if ((arc.status || 'active') !== 'active') {
                return { error: 'Only active arcs can be resumed.' };
            }
            const focus = typeof data.focus === 'string' && data.focus.trim()
                ? data.focus.trim().toLowerCase()
                : 'normal';
            if (focus !== 'normal' && focus !== 'background') {
                return { error: 'resume focus must be "normal" or "background".' };
            }
            if (isEpisode && focus === 'background') {
                return { error: 'Episode arcs cannot use "background" focus.' };
            }
            await resumeArc(arc.id, focus);
            break;
        }
        case 'spotlight': {
            if ((arc.status || 'active') !== 'active') {
                return { error: 'Only active arcs can be spotlighted.' };
            }
            await spotlightArc(arc.id);
            break;
        }
        case 'complete': {
            await updateArc(arc.id, { status: 'completed', readyToClose: undefined });
            break;
        }
        case 'abandon': {
            await updateArc(arc.id, { status: 'abandoned', readyToClose: undefined });
            break;
        }
        case 'reactivate': {
            if ((arc.status || 'active') === 'active') {
                return { error: `Arc "${arc.title}" is already active.` };
            }
            await reactivateArc(arc.id);
            break;
        }
        case 'ignore_stall': {
            await ignoreStall(arc.id);
            break;
        }
        case 'show_stall': {
            await showIgnoredStall(arc.id);
            break;
        }
        case 'delete': {
            const confirmation = requireConfirmation(
                `storyarc_update_arc:delete:${arc.id}`,
                {
                    context: `Permanently delete ${tier} arc "${arc.title}" (status: ${arc.status || 'active'}). `
                        + `Counts: ${buildSpoilerSafeArcCounts(arc)}.`,
                    question: `Delete "${arc.title}" permanently?`,
                    confirmed: input?.confirmed,
                },
            );
            if (confirmation) return confirmation;
            const deletedTitle = arc.title || '';
            dropArcPendingMarks(arc.id);
            await deleteArc(arc.id);
            syncAfterMutation({ arcs: true });
            return {
                ok: true,
                action: 'delete',
                deletedArcId: arc.id,
                deletedTitle,
            };
        }
        case 'update_meta': {
            const built = buildMetaUpdates(arc, data);
            if (built.error) return built;
            await updateArc(arc.id, built.updates);
            break;
        }
        case 'add_beat': {
            const pressure = String(data.pressure ?? '').trim();
            const intention = String(data.intention ?? '').trim();
            const beatError = checkBeatEdit(tier, { pressure, intention });
            if (beatError) return { error: beatError };

            const existingBeats = Array.isArray(arc.beats) ? arc.beats : [];
            const priorBeats = Array.isArray(arc.episodeBeats) ? arc.episodeBeats : [];
            const beatId = typeof data.id === 'string' && data.id.trim()
                ? data.id.trim()
                : nextItemId('beat', existingBeats, priorBeats);
            if (existingBeats.some(beat => beat.id === beatId) || priorBeats.some(beat => beat.id === beatId)) {
                return { error: `Beat id "${beatId}" already exists in this arc.` };
            }

            let unlockAfter = [];
            if (isEpisode && data.unlockAfter !== undefined) {
                if (!Array.isArray(data.unlockAfter)) {
                    return { error: 'unlockAfter must be an array of beat ids.' };
                }
                const validBeatIds = new Set(existingBeats.map(beat => beat.id));
                for (const reqId of data.unlockAfter) {
                    if (typeof reqId !== 'string' || !validBeatIds.has(reqId)) {
                        return { error: `unlockAfter references unknown beat id "${reqId}".` };
                    }
                }
                unlockAfter = [...new Set(data.unlockAfter)];
            } else if (!isEpisode && Array.isArray(data.unlockAfter) && data.unlockAfter.length > 0) {
                return { error: 'Milestones do not use unlockAfter prerequisites.' };
            }

            let status = 'active';
            if (isEpisode) {
                const hasUnmet = unlockAfter.some(
                    reqId => existingBeats.find(beat => beat.id === reqId)?.status !== 'completed',
                );
                if (hasUnmet) {
                    status = 'locked';
                } else if (existingBeats.some(beat => beat.status === 'active')) {
                    status = 'pending';
                }
            }

            const newBeat = {
                id: beatId,
                pressure,
                intention,
                flexibility: String(data.flexibility ?? '').trim(),
                urgency: String(data.urgency ?? 'when-ready').trim() || 'when-ready',
                status,
                unlockAfter,
                phase: String(data.phase ?? 'development').trim() || 'development',
                optional: Boolean(data.optional),
            };

            const nextBeats = [...existingBeats];
            if (data.index !== undefined && Number.isFinite(Number(data.index))) {
                const insertAt = clampInteger(data.index, nextBeats.length, 0, nextBeats.length);
                nextBeats.splice(insertAt, 0, newBeat);
            } else {
                nextBeats.push(newBeat);
            }

            const updates = { beats: nextBeats };
            if (!newBeat.optional && arc.readyToClose) updates.readyToClose = undefined;
            await updateArc(arc.id, updates);
            break;
        }
        case 'update_beat': {
            if (!itemId) return { error: 'item_id is required for update_beat.' };
            const existingBeats = Array.isArray(arc.beats) ? arc.beats : [];
            const target = existingBeats.find(beat => beat.id === itemId);
            if (!target) return { error: `Beat not found: "${itemId}".` };

            const nextPressure = 'pressure' in data ? String(data.pressure ?? '').trim() : String(target.pressure ?? '').trim();
            const nextIntention = 'intention' in data ? String(data.intention ?? '').trim() : String(target.intention ?? '').trim();
            const beatError = checkBeatEdit(tier, { pressure: nextPressure, intention: nextIntention });
            if (beatError) return { error: beatError };

            let nextUnlockAfter = isEpisode ? [...(target.unlockAfter || [])] : [];
            if ('unlockAfter' in data) {
                if (!isEpisode) {
                    if (Array.isArray(data.unlockAfter) && data.unlockAfter.length > 0) {
                        return { error: 'Milestones do not use unlockAfter prerequisites.' };
                    }
                    nextUnlockAfter = [];
                } else {
                    if (!Array.isArray(data.unlockAfter)) {
                        return { error: 'unlockAfter must be an array of beat ids.' };
                    }
                    const validBeatIds = new Set(existingBeats.map(beat => beat.id));
                    for (const reqId of data.unlockAfter) {
                        if (typeof reqId !== 'string' || !validBeatIds.has(reqId)) {
                            return { error: `unlockAfter references unknown beat id "${reqId}".` };
                        }
                        if (reqId === itemId) {
                            return { error: `Beat "${itemId}" cannot list itself in unlockAfter.` };
                        }
                    }
                    nextUnlockAfter = [...new Set(data.unlockAfter)];
                }
            }

            const updatedBeat = {
                ...target,
                pressure: nextPressure,
                intention: nextIntention,
                flexibility: 'flexibility' in data ? String(data.flexibility ?? '').trim() : (target.flexibility || ''),
                urgency: 'urgency' in data ? (String(data.urgency ?? '').trim() || 'when-ready') : (target.urgency || 'when-ready'),
                phase: 'phase' in data ? (String(data.phase ?? '').trim() || 'development') : (target.phase || 'development'),
                optional: 'optional' in data ? Boolean(data.optional) : Boolean(target.optional),
                unlockAfter: nextUnlockAfter,
            };

            const nextBeats = existingBeats.map(beat => (beat.id === itemId ? updatedBeat : beat));
            const updates = { beats: nextBeats };
            if (!updatedBeat.optional && isBeatOpen(updatedBeat) && arc.readyToClose) {
                updates.readyToClose = undefined;
            }
            await updateArc(arc.id, updates);
            break;
        }
        case 'remove_beat': {
            if (!itemId) return { error: 'item_id is required for remove_beat.' };
            const existingBeats = Array.isArray(arc.beats) ? arc.beats : [];
            if (!existingBeats.some(beat => beat.id === itemId)) {
                return { error: `Beat not found: "${itemId}".` };
            }
            if (existingBeats.length <= 1) {
                return { error: 'An arc needs at least one beat. Abandon the arc instead.' };
            }
            let remainingBeats = removeBeat(existingBeats, itemId);
            const openBeats = selectNonOptionalBeats(remainingBeats).filter(isBeatOpen);
            const updates = {};
            if (openBeats.length === 0 && (arc.status || 'active') === 'active') {
                if (isEpisode) {
                    updates.status = 'completed';
                    updates.readyToClose = undefined;
                } else {
                    updates.readyToClose = true;
                }
            } else if (openBeats.length > 0 && isEpisode) {
                remainingBeats = activateFirstPendingBeat({ ...arc, beats: remainingBeats }).beats;
            }
            updates.beats = remainingBeats;
            await updateArc(arc.id, updates);
            break;
        }
        case 'set_beat_status': {
            if (!itemId) return { error: 'item_id is required for set_beat_status.' };
            if (!Array.isArray(arc.beats) || !arc.beats.some(beat => beat.id === itemId)) {
                return { error: `Beat not found: "${itemId}".` };
            }
            const nextStatus = typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';
            if (!VALID_BEAT_STATUSES.has(nextStatus)) {
                return { error: 'status must be "pending", "active", "completed", or "skipped".' };
            }
            await setBeatStatusByHand(arc.id, itemId, nextStatus);
            break;
        }
        case 'add_secret': {
            const content = String(data.content ?? '').trim();
            if (!content) return { error: 'Secret content cannot be empty.' };
            const secrets = Array.isArray(arc.secrets) ? arc.secrets : [];
            const secretId = typeof data.id === 'string' && data.id.trim()
                ? data.id.trim()
                : nextItemId('secret', secrets);
            if (secrets.some(secret => secret.id === secretId)) {
                return { error: `Secret id "${secretId}" already exists in this arc.` };
            }
            const normalizedHolders = normalizeSecretHoldersInput(data.holders);
            if (normalizedHolders.error) return normalizedHolders;
            const disclosed = data.disclosed === true;
            const newSecret = {
                id: secretId,
                content,
                revealPhase: String(data.revealPhase ?? 'any').trim() || 'any',
                holders: normalizedHolders.holders,
                disclosed,
                ...(disclosed ? { disclosedBy: 'user' } : {}),
            };
            await updateArc(arc.id, { secrets: [...secrets, newSecret] });
            break;
        }
        case 'update_secret': {
            if (!itemId) return { error: 'item_id is required for update_secret.' };
            const secrets = Array.isArray(arc.secrets) ? arc.secrets : [];
            const target = secrets.find(secret => secret.id === itemId);
            if (!target) return { error: `Secret not found: "${itemId}".` };

            const nextContent = 'content' in data ? String(data.content ?? '').trim() : target.content;
            if (!nextContent) return { error: 'Secret content cannot be empty.' };
            const normalizedHolders = 'holders' in data
                ? normalizeSecretHoldersInput(data.holders)
                : { holders: [...secretHolders(target)] };
            if (normalizedHolders.error) return normalizedHolders;

            const updatedSecrets = secrets.map(secret => (
                secret.id === itemId
                    ? {
                        ...secret,
                        content: nextContent,
                        revealPhase: 'revealPhase' in data
                            ? (String(data.revealPhase ?? '').trim() || 'any')
                            : (secret.revealPhase || 'any'),
                        holders: normalizedHolders.holders,
                    }
                    : secret
            ));
            await updateArc(arc.id, { secrets: updatedSecrets });
            break;
        }
        case 'remove_secret': {
            if (!itemId) return { error: 'item_id is required for remove_secret.' };
            const secrets = Array.isArray(arc.secrets) ? arc.secrets : [];
            if (!secrets.some(secret => secret.id === itemId)) {
                return { error: `Secret not found: "${itemId}".` };
            }
            const nextSecrets = secrets.filter(secret => secret.id !== itemId);
            const triggers = Array.isArray(arc.triggers) ? arc.triggers : [];
            const nextTriggers = triggers.map(trigger => (
                trigger.secret === itemId ? { ...trigger, secret: '' } : trigger
            ));
            await updateArc(arc.id, { secrets: nextSecrets, triggers: nextTriggers });
            break;
        }
        case 'set_secret_disclosed': {
            if (!itemId) return { error: 'item_id is required for set_secret_disclosed.' };
            if (typeof data.disclosed !== 'boolean') {
                return { error: 'data.disclosed must be a boolean.' };
            }
            const secrets = Array.isArray(arc.secrets) ? arc.secrets : [];
            const target = secrets.find(secret => secret.id === itemId);
            if (!target) return { error: `Secret not found: "${itemId}".` };
            if (Boolean(target.disclosed) !== data.disclosed) {
                await updateArc(arc.id, { secrets: togglePlanItem(secrets, itemId, 'disclosed') });
            }
            break;
        }
        case 'add_clue': {
            const clueText = String(data.clue ?? '').trim();
            if (!clueText) return { error: 'Clue text cannot be empty.' };
            const clues = Array.isArray(arc.foreshadowing) ? arc.foreshadowing : [];
            const clueId = typeof data.id === 'string' && data.id.trim()
                ? data.id.trim()
                : nextItemId('foreshadow', clues);
            if (clues.some(clue => clue.id === clueId)) {
                return { error: `Clue id "${clueId}" already exists in this arc.` };
            }
            const newClue = {
                id: clueId,
                clue: clueText,
                target: String(data.target ?? '').trim(),
                planted: data.planted === true,
            };
            await updateArc(arc.id, { foreshadowing: [...clues, newClue] });
            break;
        }
        case 'update_clue': {
            if (!itemId) return { error: 'item_id is required for update_clue.' };
            const clues = Array.isArray(arc.foreshadowing) ? arc.foreshadowing : [];
            const target = clues.find(clue => clue.id === itemId);
            if (!target) return { error: `Clue not found: "${itemId}".` };
            const nextClue = 'clue' in data ? String(data.clue ?? '').trim() : target.clue;
            if (!nextClue) return { error: 'Clue text cannot be empty.' };
            const updatedClues = clues.map(clue => (
                clue.id === itemId
                    ? {
                        ...clue,
                        clue: nextClue,
                        target: 'target' in data ? String(data.target ?? '').trim() : (clue.target || ''),
                    }
                    : clue
            ));
            await updateArc(arc.id, { foreshadowing: updatedClues });
            break;
        }
        case 'remove_clue': {
            if (!itemId) return { error: 'item_id is required for remove_clue.' };
            const clues = Array.isArray(arc.foreshadowing) ? arc.foreshadowing : [];
            if (!clues.some(clue => clue.id === itemId)) {
                return { error: `Clue not found: "${itemId}".` };
            }
            dropPendingMark(arc.id, 'foreshadowing', itemId);
            await updateArc(arc.id, { foreshadowing: clues.filter(clue => clue.id !== itemId) });
            break;
        }
        case 'set_clue_planted': {
            if (!itemId) return { error: 'item_id is required for set_clue_planted.' };
            if (typeof data.planted !== 'boolean') {
                return { error: 'data.planted must be a boolean.' };
            }
            const clues = Array.isArray(arc.foreshadowing) ? arc.foreshadowing : [];
            const target = clues.find(clue => clue.id === itemId);
            if (!target) return { error: `Clue not found: "${itemId}".` };
            dropPendingMark(arc.id, 'foreshadowing', itemId);
            const nextClues = Boolean(target.planted) !== data.planted
                ? togglePlanItem(clues, itemId, 'planted')
                : clues;
            await updateArc(arc.id, { foreshadowing: nextClues });
            break;
        }
        case 'add_trigger': {
            const condition = String(data.condition ?? '').trim();
            const triggerAction = String(data.action ?? '').trim();
            if (!condition) return { error: 'Trigger condition cannot be empty.' };
            if (!triggerAction) return { error: 'Trigger action cannot be empty.' };
            const secretLink = String(data.secret ?? '').trim();
            const secrets = Array.isArray(arc.secrets) ? arc.secrets : [];
            if (secretLink && !secrets.some(secret => secret.id === secretLink)) {
                return { error: `Trigger references unknown secret id "${secretLink}".` };
            }
            const triggers = Array.isArray(arc.triggers) ? arc.triggers : [];
            const triggerId = typeof data.id === 'string' && data.id.trim()
                ? data.id.trim()
                : nextItemId('trigger', triggers);
            if (triggers.some(trigger => trigger.id === triggerId)) {
                return { error: `Trigger id "${triggerId}" already exists in this arc.` };
            }
            const newTrigger = {
                id: triggerId,
                condition,
                action: triggerAction,
                secret: secretLink,
                fired: data.fired === true,
            };
            await updateArc(arc.id, { triggers: [...triggers, newTrigger] });
            break;
        }
        case 'update_trigger': {
            if (!itemId) return { error: 'item_id is required for update_trigger.' };
            const triggers = Array.isArray(arc.triggers) ? arc.triggers : [];
            const target = triggers.find(trigger => trigger.id === itemId);
            if (!target) return { error: `Trigger not found: "${itemId}".` };
            const nextCondition = 'condition' in data ? String(data.condition ?? '').trim() : target.condition;
            const nextAction = 'action' in data ? String(data.action ?? '').trim() : target.action;
            if (!nextCondition) return { error: 'Trigger condition cannot be empty.' };
            if (!nextAction) return { error: 'Trigger action cannot be empty.' };
            const nextSecret = 'secret' in data ? String(data.secret ?? '').trim() : (target.secret || '');
            const secrets = Array.isArray(arc.secrets) ? arc.secrets : [];
            if (nextSecret && !secrets.some(secret => secret.id === nextSecret)) {
                return { error: `Trigger references unknown secret id "${nextSecret}".` };
            }
            const updatedTriggers = triggers.map(trigger => (
                trigger.id === itemId
                    ? { ...trigger, condition: nextCondition, action: nextAction, secret: nextSecret }
                    : trigger
            ));
            await updateArc(arc.id, { triggers: updatedTriggers });
            break;
        }
        case 'remove_trigger': {
            if (!itemId) return { error: 'item_id is required for remove_trigger.' };
            const triggers = Array.isArray(arc.triggers) ? arc.triggers : [];
            if (!triggers.some(trigger => trigger.id === itemId)) {
                return { error: `Trigger not found: "${itemId}".` };
            }
            dropPendingMark(arc.id, 'triggers', itemId);
            await updateArc(arc.id, { triggers: triggers.filter(trigger => trigger.id !== itemId) });
            break;
        }
        case 'set_trigger_fired': {
            if (!itemId) return { error: 'item_id is required for set_trigger_fired.' };
            if (typeof data.fired !== 'boolean') {
                return { error: 'data.fired must be a boolean.' };
            }
            const triggers = Array.isArray(arc.triggers) ? arc.triggers : [];
            const target = triggers.find(trigger => trigger.id === itemId);
            if (!target) return { error: `Trigger not found: "${itemId}".` };
            dropPendingMark(arc.id, 'triggers', itemId);
            const nextTriggers = Boolean(target.fired) !== data.fired
                ? togglePlanItem(triggers, itemId, 'fired')
                : triggers;
            await updateArc(arc.id, { triggers: nextTriggers });
            break;
        }
        case 'add_ruling': {
            const text = String(data.text ?? '').trim();
            if (!text) return { error: 'Ruling text cannot be empty.' };
            const chose = String(data.chose ?? '').trim();
            const rulings = Array.isArray(arc.rulings) ? arc.rulings : [];
            const newRuling = {
                id: `r_${uuidv4().slice(0, 8)}`,
                text,
                ...(chose ? { chose } : {}),
                at: -1,
            };
            await updateArc(arc.id, { rulings: [...rulings, newRuling] });
            break;
        }
        case 'remove_ruling': {
            if (!itemId) return { error: 'item_id is required for remove_ruling.' };
            const rulings = Array.isArray(arc.rulings) ? arc.rulings : [];
            if (!rulings.some(ruling => ruling.id === itemId)) {
                return { error: `Ruling not found: "${itemId}".` };
            }
            await updateArc(arc.id, { rulings: rulings.filter(ruling => ruling.id !== itemId) });
            break;
        }
    }

    syncAfterMutation({ arcs: true });
    const updatedArc = formatArc(getArcById(arc.id) || arc);
    return {
        ok: true,
        action,
        arc: updatedArc,
        ...(updatedArc.hasSpoilers ? { spoiler_guardrail: SPOILER_GUARDRAIL } : {}),
    };
}

// ─── Write Tool 4: storyarc_manage_fact ───

/**
 * Resolve `holders` passed to `storyarc_manage_fact` (character IDs, names, or
 * aliases) without silently dropping unknown references.
 * @param {object} ledger
 * @param {any} rawHolders
 * @param {boolean} defaultHowToUser
 * @returns {{ holders: object[] } | { error: string }}
 */
function resolveFactHoldersInput(ledger, rawHolders, defaultHowToUser) {
    if (!Array.isArray(rawHolders)) {
        return { error: 'holders must be an array of character references or { character, how?, toldBy? } objects.' };
    }
    const unresolved = [];
    const holders = [];
    for (const raw of rawHolders) {
        if (typeof raw === 'string') {
            const match = findCharacterByRef(ledger, raw);
            if (!match) {
                unresolved.push(raw);
                continue;
            }
            holders.push(defaultHowToUser ? { characterId: match.id, how: HOLDER_HOW.user } : { characterId: match.id });
            continue;
        }
        if (!raw || typeof raw !== 'object') {
            return { error: 'Each holder must be a character string or { character, how?, toldBy? } object.' };
        }
        const ref = typeof raw.character === 'string' ? raw.character.trim() : '';
        if (!ref) {
            return { error: 'Each holder object requires a non-empty "character" field.' };
        }
        const match = findCharacterByRef(ledger, ref);
        if (!match) {
            unresolved.push(ref);
            continue;
        }
        const entry = { characterId: match.id };
        if (raw.how !== undefined && raw.how !== null) {
            if (!VALID_HOLDER_HOW.has(raw.how)) {
                return { error: `Invalid holder source "${raw.how}". Use one of: ${[...VALID_HOLDER_HOW].join(', ')}.` };
            }
            entry.how = raw.how;
        } else if (defaultHowToUser) {
            entry.how = HOLDER_HOW.user;
        }
        if (raw.toldBy !== undefined) {
            if (raw.toldBy === null || raw.toldBy === '') {
                entry.toldBy = null;
            } else {
                const teller = findCharacterByRef(ledger, raw.toldBy);
                if (!teller) {
                    unresolved.push(String(raw.toldBy));
                    continue;
                }
                entry.toldBy = teller.id;
            }
        }
        holders.push(entry);
    }
    if (unresolved.length > 0) {
        return { error: `Unknown character reference(s) in holders: ${unresolved.join(', ')}.` };
    }
    return { holders };
}

/**
 * Normalize an optional `secret` link on a fact, resolving `arcId` prefixes to
 * the canonical stored arc ID when a matching arc exists.
 * @param {any} rawSecret
 * @returns {{ value: { arcId: string, secretId: string }|null|undefined } | { error: string }}
 */
function resolveFactSecretInput(rawSecret) {
    if (rawSecret === undefined) return { value: undefined };
    if (rawSecret === null) return { value: null };
    if (typeof rawSecret !== 'object') {
        return { error: 'secret must be { arcId, secretId } or null.' };
    }
    const rawArcId = String(rawSecret.arcId ?? '').trim();
    const secretId = String(rawSecret.secretId ?? '').trim();
    if (!rawArcId || !secretId) {
        return { error: 'secret must include non-empty arcId and secretId.' };
    }
    const storedArcs = getArcs();
    const exactArc = storedArcs.find(arc => arc.id === rawArcId);
    const prefixMatches = exactArc
        ? [exactArc]
        : storedArcs.filter(arc => typeof arc.id === 'string' && arc.id.startsWith(rawArcId));
    const canonicalArcId = prefixMatches.length === 1 ? prefixMatches[0].id : rawArcId;
    return { value: { arcId: canonicalArcId, secretId } };
}

/**
 * Execute `storyarc_manage_fact`: add, update, or delete facts in the
 * knowledge ledger.
 * @param {object} [input]
 * @returns {Promise<object>}
 */
export async function executeStoryArcManageFact(input = {}) {
    if (isWatcherRunning() || isBatchRunning()) return { ...LEDGER_BUSY_ERROR };

    const action = typeof input?.action === 'string' ? input.action.trim().toLowerCase() : '';
    if (action !== 'add' && action !== 'update' && action !== 'delete') {
        return { error: 'Invalid action. Use "add", "update", or "delete".' };
    }

    ensureChatState();
    const ledger = chat_metadata.story_arc.knowledge;
    migrateKnowledgeLedger(ledger);
    const characterNames = buildCharacterNameMap(ledger);

    if (action === 'add') {
        const isPublic = input?.public === true;
        let resolvedHolders = [];
        if (input?.holders !== undefined) {
            const parsed = resolveFactHoldersInput(ledger, input.holders, true);
            if (parsed.error) return parsed;
            resolvedHolders = parsed.holders;
        }
        const resolvedSecret = resolveFactSecretInput(input?.secret);
        if (resolvedSecret.error) return resolvedSecret;

        const result = addFact(ledger, {
            text: input?.text,
            public: isPublic,
            holders: resolvedHolders,
            secret: resolvedSecret.value ?? null,
        });
        if (result.error) return result;
        await saveMetadata();
        syncAfterMutation({ knowledge: true });
        return {
            ok: true,
            action: 'add',
            fact: formatFact(result.fact, characterNames),
        };
    }

    const factId = typeof input?.fact_id === 'string' ? input.fact_id.trim() : '';
    if (!factId) return { error: `fact_id is required for ${action}.` };
    const existingFact = (ledger.facts || []).find(fact => fact.id === factId);
    if (!existingFact) return { error: 'Fact not found.' };

    if (action === 'delete') {
        const formatted = formatFact(existingFact, characterNames);
        const holderText = formatted.holders.length > 0
            ? formatted.holders.map(holder => holder.name).join(', ')
            : 'none';
        const confirmation = requireConfirmation(
            `storyarc_manage_fact:delete:${existingFact.id}`,
            {
                context: `Delete ${formatted.status} fact "${formatted.text}" (holders: ${holderText}).`,
                question: 'Delete this fact from the knowledge ledger?',
                confirmed: input?.confirmed,
            },
        );
        if (confirmation) return confirmation;
        deleteFact(ledger, existingFact.id);
        await saveMetadata();
        syncAfterMutation({ knowledge: true });
        return { ok: true, action: 'delete', deletedFactId: existingFact.id };
    }

    const edits = {};
    if ('text' in input && input.text !== undefined) edits.text = input.text;
    if ('public' in input && input.public !== undefined) edits.public = input.public;
    if ('holders' in input && input.holders !== undefined) {
        const parsed = resolveFactHoldersInput(ledger, input.holders, false);
        if (parsed.error) return parsed;
        edits.holders = parsed.holders;
    }
    if ('secret' in input && input.secret !== undefined) {
        const resolvedSecret = resolveFactSecretInput(input.secret);
        if (resolvedSecret.error) return resolvedSecret;
        edits.secret = resolvedSecret.value;
    }

    const result = updateFact(ledger, existingFact.id, edits);
    if (result.error) return result;
    await saveMetadata();
    syncAfterMutation({ knowledge: true });
    return {
        ok: true,
        action: 'update',
        fact: formatFact(result.fact, characterNames),
    };
}

// ─── Write Tool 5: storyarc_manage_character ───

/**
 * Validate and combine `details`, `appearance`, and `unlock` inputs for
 * `storyarc_manage_character`, resolving structured `{ kind, of }` relations.
 * @param {object} ledger
 * @param {object} input
 * @param {string|null} selfCharacterId
 * @returns {{ details?: object, unlockDetails?: string[] } | { error: string }}
 */
function parseCharacterDetailInputs(ledger, input, selfCharacterId) {
    const mergedDetails = {};
    let hasDetails = false;

    if (input?.details !== undefined) {
        if (!input.details || typeof input.details !== 'object' || Array.isArray(input.details)) {
            return { error: 'details must be an object keyed by detail kind.' };
        }
        for (const [kind, value] of Object.entries(input.details)) {
            if (!DETAIL_KIND_SET.has(kind)) {
                return { error: `Unknown detail kind "${kind}". Allowed: ${DETAIL_KINDS.join(', ')}.` };
            }
            if (value === undefined) continue;
            hasDetails = true;
            if (value === null || value === '') {
                mergedDetails[kind] = value;
                continue;
            }
            if (kind === 'status') {
                const statusValue = String(value).trim().toLowerCase();
                if (!VALID_STATUS_VALUES.has(statusValue)) {
                    return { error: `Invalid status "${value}". Allowed: ${DETAIL_STATUS_VALUES.join(', ')}.` };
                }
                mergedDetails[kind] = statusValue;
                continue;
            }
            if (kind === 'relation' && typeof value === 'object') {
                if (Array.isArray(value)) return { error: 'relation must be a string or { kind, of }.' };
                const relKind = String(value.kind ?? '').trim();
                const relOfRef = String(value.of ?? '').trim();
                if (!relKind || !relOfRef) {
                    return { error: 'relation object must include non-empty "kind" and "of".' };
                }
                const target = findCharacterByRef(ledger, relOfRef);
                if (!target) {
                    return { error: `Unknown character "${relOfRef}" in relation.of.` };
                }
                if (selfCharacterId && target.id === selfCharacterId) {
                    return { error: 'A character cannot reference themselves in relation.of.' };
                }
                mergedDetails[kind] = { kind: relKind, of: target.id };
                continue;
            }
            mergedDetails[kind] = String(value).trim();
        }
    }

    if (input?.appearance !== undefined) {
        if (!input.appearance || typeof input.appearance !== 'object' || Array.isArray(input.appearance)) {
            return { error: 'appearance must be an object keyed by appearance kind.' };
        }
        for (const [kind, value] of Object.entries(input.appearance)) {
            if (!APPEARANCE_KIND_SET.has(kind)) {
                return { error: `Unknown appearance kind "${kind}". Allowed: ${APPEARANCE_KINDS.join(', ')}.` };
            }
            if (value === undefined) continue;
            hasDetails = true;
            mergedDetails[kind] = (value === null || value === '') ? value : String(value).trim();
        }
    }

    let unlockDetails;
    if (input?.unlock !== undefined) {
        if (!Array.isArray(input.unlock)) {
            return { error: 'unlock must be an array of detail or appearance kind names.' };
        }
        unlockDetails = [];
        for (const kind of input.unlock) {
            if (typeof kind !== 'string' || !ALL_DETAIL_KIND_SET.has(kind)) {
                return { error: `Unknown detail kind "${kind}" in unlock. Allowed: ${ALL_DETAIL_KINDS.join(', ')}.` };
            }
            unlockDetails.push(kind);
        }
    }

    return {
        ...(hasDetails ? { details: mergedDetails } : {}),
        ...(unlockDetails !== undefined ? { unlockDetails } : {}),
    };
}

/**
 * Execute `storyarc_manage_character`: add, update, merge, or delete cast
 * members in the knowledge ledger.
 * @param {object} [input]
 * @returns {Promise<object>}
 */
export async function executeStoryArcManageCharacter(input = {}) {
    if (isWatcherRunning() || isBatchRunning()) return { ...LEDGER_BUSY_ERROR };

    const action = typeof input?.action === 'string' ? input.action.trim().toLowerCase() : '';
    if (action !== 'add' && action !== 'update' && action !== 'merge' && action !== 'delete') {
        return { error: 'Invalid action. Use "add", "update", "merge", or "delete".' };
    }

    ensureChatState();
    const ledger = chat_metadata.story_arc.knowledge;
    migrateKnowledgeLedger(ledger);

    if (action === 'add') {
        const parsedDetails = parseCharacterDetailInputs(ledger, input, null);
        if (parsedDetails.error) return parsedDetails;
        const result = addCharacter(ledger, {
            name: input?.name,
            ...(input?.aliases !== undefined ? { aliases: input.aliases } : {}),
            ...(input?.voiceAnchor !== undefined ? { voiceAnchor: input.voiceAnchor } : {}),
            ...(parsedDetails.details !== undefined ? { details: parsedDetails.details } : {}),
        });
        if (result.error) return result;
        await saveMetadata();
        syncAfterMutation({ knowledge: true });
        return {
            ok: true,
            action: 'add',
            character: formatCharacter(ledger, result.character),
        };
    }

    const characterRef = typeof input?.character === 'string' ? input.character.trim() : '';
    if (!characterRef) return { error: `character is required for ${action}.` };
    const target = findCharacterByRef(ledger, characterRef);
    if (!target) return { error: `Character not found: "${characterRef}".` };

    if (action === 'update') {
        const parsedDetails = parseCharacterDetailInputs(ledger, input, target.id);
        if (parsedDetails.error) return parsedDetails;
        const edits = {
            ...('name' in input && input.name !== undefined ? { name: input.name } : {}),
            ...('aliases' in input && input.aliases !== undefined ? { aliases: input.aliases } : {}),
            ...('voiceAnchor' in input && input.voiceAnchor !== undefined ? { voiceAnchor: input.voiceAnchor } : {}),
            ...(parsedDetails.details !== undefined ? { details: parsedDetails.details, lockUnchanged: true } : {}),
            ...(parsedDetails.unlockDetails !== undefined ? { unlockDetails: parsedDetails.unlockDetails } : {}),
        };
        const result = updateCharacter(ledger, target.id, edits);
        if (result.error) return result;
        await saveMetadata();
        syncAfterMutation({ knowledge: true });
        return {
            ok: true,
            action: 'update',
            character: formatCharacter(ledger, result.character),
        };
    }

    if (action === 'merge') {
        const keepRef = typeof input?.keep_character === 'string' ? input.keep_character.trim() : '';
        if (!keepRef) return { error: 'keep_character is required for merge.' };
        const keep = findCharacterByRef(ledger, keepRef);
        if (!keep) return { error: `Character not found: "${keepRef}".` };
        if (keep.id === target.id) {
            return { error: 'Cannot merge a character into themselves.' };
        }
        const keepName = characterDisplayName(ledger, keep);
        const mergeName = characterDisplayName(ledger, target);
        const confirmation = requireConfirmation(
            `storyarc_manage_character:merge:${keep.id}:${target.id}`,
            {
                context: `Merge "${mergeName}" (aliases: ${(target.aliases || []).length}) `
                    + `into "${keepName}" (aliases: ${(keep.aliases || []).length}). `
                    + 'Facts, scenes, meetings, relations, missing details, and aliases move onto the kept character.',
                question: `Merge "${mergeName}" into "${keepName}"?`,
                confirmed: input?.confirmed,
            },
        );
        if (confirmation) return confirmation;

        const result = mergeCharacters(ledger, keep.id, target.id);
        if (result.error) return result;
        Object.assign(ledger, result.ledger);
        await saveMetadata();
        syncAfterMutation({ knowledge: true });
        const keptCharacter = ledger.characters.find(character => character.id === keep.id);
        return {
            ok: true,
            action: 'merge',
            character: formatCharacter(ledger, keptCharacter),
        };
    }

    const displayName = characterDisplayName(ledger, target);
    const doomedFacts = soleHolderFacts(ledger, target.id);
    const factNote = doomedFacts.length > 0
        ? ` Sole-holder restricted facts that will be deleted: ${doomedFacts.map(fact => `"${fact.text}"`).join('; ')}.`
        : ' No restricted facts are held solely by this character.';
    const confirmation = requireConfirmation(
        `storyarc_manage_character:delete:${target.id}`,
        {
            context: `Permanently delete character "${displayName}" `
                + `(aliases: ${(target.aliases || []).join(', ') || 'none'}; scenes seen: ${target.scenesSeen || 0}).`
                + factNote,
            question: `Delete "${displayName}" from the knowledge ledger?`,
            confirmed: input?.confirmed,
        },
    );
    if (confirmation) return confirmation;

    const result = deleteCharacter(ledger, target.id);
    if (result.error) return result;
    Object.assign(ledger, result.ledger);
    await saveMetadata();
    syncAfterMutation({ knowledge: true });
    return {
        ok: true,
        action: 'delete',
        deletedCharacterId: target.id,
        deletedName: displayName,
        droppedFactCount: doomedFacts.length,
    };
}

// ─── Tool registration ───

/**
 * Build all 7 StoryArc external tool descriptors for ST-Copilot.
 * @returns {object[]}
 */
export function buildStCopilotToolDescriptors() {
    const enabledCheck = () => isStCopilotIntegrationEnabled();
    return [
        {
            name: 'storyarc_arcs',
            label: 'StoryArc Arcs',
            icon: 'fa-route',
            description: 'Read-only access to StoryArc narrative arcs for the current chat '
                + '(active, completed, abandoned), returning full arc data while separating '
                + 'played/reached beats from upcoming/unplayed beats, undisclosed secrets, '
                + `clues, triggers, and creative seeds. ${SPOILER_GUARDRAIL}`,
            parameters: {
                type: 'object',
                properties: {
                    status: {
                        type: 'string',
                        description: 'Optional arc status filter: "active", "completed", "abandoned", or "all" (default "all").',
                    },
                    arc_id: {
                        type: 'string',
                        description: 'Optional arc ID (exact or prefix) or case-insensitive title substring to fetch one specific arc.',
                    },
                },
            },
            isEnabled: enabledCheck,
            execute: input => executeStoryArcArcs(input),
            [PROVIDER_TAG]: true,
        },
        {
            name: 'storyarc_knowledge',
            label: 'StoryArc Knowledge',
            icon: 'fa-book-atlas',
            description: 'Read-only access to the StoryArc knowledge ledger for the current chat: '
                + 'characters (ids, names, aliases, role, details, appearance, lockedDetails, voice anchor, scene counts), '
                + 'restricted and public facts ("who knows what", including secret links), current and past scenes, and meetings. '
                + 'Supports section filtering, cross-section substring search via query, and per-section limit (default 25, clamped 1..100).',
            parameters: {
                type: 'object',
                properties: {
                    section: {
                        type: 'string',
                        description: 'Optional section: "summary", "characters", "facts", "scenes", "meetings", or "all". '
                            + 'Defaults to "summary" when no query is given, or searches all sections when query is provided.',
                    },
                    query: {
                        type: 'string',
                        description: 'Optional case-insensitive substring filter matching character name/aliases/role/details/voice anchor, '
                            + 'fact text/status/holders, scene summary/location/time/present characters, or meeting participants/summary.',
                    },
                    limit: {
                        type: 'number',
                        description: 'Maximum items returned per section (default 25, clamped to 1..100).',
                    },
                },
            },
            isEnabled: enabledCheck,
            execute: input => executeStoryArcKnowledge(input),
            [PROVIDER_TAG]: true,
        },
        {
            name: 'storyarc_generate_arc',
            label: 'StoryArc Generate Arc',
            icon: 'fa-wand-magic-sparkles',
            description: 'Run StoryArc\'s LLM planning pipeline to generate a new arc or re-plan an existing active arc '
                + '(re-plan keeps closed beats, disclosed secrets, planted clues, and fired triggers). '
                + `Re-planning asks for user confirmation first. ${SPOILER_GUARDRAIL}`,
            parameters: {
                type: 'object',
                properties: {
                    arc_id: { type: 'string', description: 'Existing active arc ID, prefix, or unique title substring to re-plan. Omit for a new arc.' },
                    tier: { type: 'string', description: '"episode", "act", or "saga". Re-plans may keep or grow, never shrink.' },
                    direction: { type: 'string', description: 'Creative guidance (required for new arcs; inherits existing on re-plan).' },
                    genre: { type: 'string', description: 'Optional genre register binding.' },
                    themeSeeds: { type: 'string', description: 'Optional player theme seeds.' },
                    authorAnswers: { type: 'array', description: 'Optional array of { question, answer } objects.' },
                    useInspiration: { type: 'boolean', description: 'Draw creative seeds from an active inspiration provider (default false).' },
                    title: { type: 'string', description: 'Optional updated title on re-plan.' },
                    premise: { type: 'string', description: 'Optional explicit premise on re-plan.' },
                    chatDepth: { type: 'number', description: 'Recent chat depth passed to harvester (default 50, clamped 10..200).' },
                    confirmed: { type: 'boolean', description: 'Set true only after user confirms the __ask_user prompt on re-plan.' },
                },
            },
            isEnabled: enabledCheck,
            execute: input => executeStoryArcGenerateArc(input),
            [PROVIDER_TAG]: true,
        },
        {
            name: 'storyarc_create_arc',
            label: 'StoryArc Create Arc',
            icon: 'fa-plus-circle',
            description: 'Directly create and save a structured StoryArc arc without Phase 1/2 LLM generation, '
                + `with optional Phase 3 plan check. ${SPOILER_GUARDRAIL}`,
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'Arc title.' },
                    premise: { type: 'string', description: 'Arc premise.' },
                    beats: { type: 'array', description: 'Non-empty array of { id?, pressure?, intention, flexibility?, urgency?, phase?, optional?, unlockAfter? }.' },
                    tier: { type: 'string', description: '"episode" (default), "act", or "saga".' },
                    focus: { type: 'string', description: '"normal" (default), "paused", "background" (act/saga only), or "spotlight".' },
                    estimatedLength: { type: 'number', description: 'Optional estimated message length (clamped to tier band).' },
                    direction: { type: 'string', description: 'Optional creative direction.' },
                    genre: { type: 'string', description: 'Optional genre.' },
                    themeSeeds: { type: 'string', description: 'Optional theme seeds.' },
                    escalation: { type: 'string', description: 'Optional escalation note.' },
                    themes: { type: 'array', description: 'Optional string list of themes.' },
                    worldFacts: { type: 'array', description: 'Optional string list of world facts.' },
                    characters: { type: 'array', description: 'Optional string list of involved characters.' },
                    secrets: { type: 'array', description: 'Optional array of { id?, content, revealPhase?, holders? }.' },
                    foreshadowing: { type: 'array', description: 'Optional array of { id?, clue, target? }.' },
                    triggers: { type: 'array', description: 'Optional array of { id?, condition, action, secret? }.' },
                    authorAnswers: { type: 'array', description: 'Optional array of { question, answer }.' },
                    run_plan_check: { type: 'boolean', description: 'When true, run Phase 3 plan check before saving (default false).' },
                },
                required: ['title', 'premise', 'beats'],
            },
            isEnabled: enabledCheck,
            execute: input => executeStoryArcCreateArc(input),
            [PROVIDER_TAG]: true,
        },
        {
            name: 'storyarc_update_arc',
            label: 'StoryArc Update Arc',
            icon: 'fa-pen-to-square',
            description: 'Update an existing arc: lifecycle/focus (pause, resume, spotlight, complete, abandon, reactivate, ignore_stall, show_stall, delete), '
                + 'update_meta, beats (add_beat, update_beat, remove_beat, set_beat_status), secrets (add_secret, update_secret, remove_secret, set_secret_disclosed), '
                + 'clues (add_clue, update_clue, remove_clue, set_clue_planted), triggers (add_trigger, update_trigger, remove_trigger, set_trigger_fired), '
                + `and rulings (add_ruling, remove_ruling). Deleting an arc asks for confirmation first. ${SPOILER_GUARDRAIL}`,
            parameters: {
                type: 'object',
                properties: {
                    arc_id: { type: 'string', description: 'Arc ID, unique ID prefix, or unique title substring.' },
                    action: { type: 'string', description: `One of: ${VALID_UPDATE_ARC_ACTIONS.join(', ')}.` },
                    item_id: { type: 'string', description: 'Target beat, secret, clue, trigger, or ruling ID for item-level actions.' },
                    data: { type: 'object', description: 'Action payload using StoryArc field names (e.g. { status }, { content, holders }, { condition, action, secret }).' },
                    confirmed: { type: 'boolean', description: 'Set true only after user confirms the __ask_user prompt on delete.' },
                },
                required: ['arc_id', 'action'],
            },
            isEnabled: enabledCheck,
            execute: input => executeStoryArcUpdateArc(input),
            [PROVIDER_TAG]: true,
        },
        {
            name: 'storyarc_manage_fact',
            label: 'StoryArc Manage Fact',
            icon: 'fa-file-pen',
            description: 'Add, update, or delete facts in the StoryArc knowledge ledger (public or restricted with holders by ID/name/alias). '
                + 'Deleting a fact asks for confirmation first. Retryable error while background tracker updates run.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', description: '"add", "update", or "delete".' },
                    fact_id: { type: 'string', description: 'Target fact ID (required for update and delete).' },
                    text: { type: 'string', description: 'Fact text (required for add).' },
                    public: { type: 'boolean', description: 'True if known to everyone (default false on add).' },
                    holders: { type: 'array', description: 'Array of character refs or { character, how?, toldBy? }. Required non-empty for restricted facts on add.' },
                    secret: { type: ['object', 'null'], description: 'Optional { arcId, secretId } link, or null to unlink on update.' },
                    confirmed: { type: 'boolean', description: 'Set true only after user confirms the __ask_user prompt on delete.' },
                },
                required: ['action'],
            },
            isEnabled: enabledCheck,
            execute: input => executeStoryArcManageFact(input),
            [PROVIDER_TAG]: true,
        },
        {
            name: 'storyarc_manage_character',
            label: 'StoryArc Manage Character',
            icon: 'fa-user-pen',
            description: 'Add, update, merge, or delete cast members in the StoryArc knowledge ledger '
                + '(aliases, voiceAnchor, locked details/appearance, unlock). '
                + 'Merge and delete ask for confirmation first. Retryable error while background tracker updates run.',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', description: '"add", "update", "merge", or "delete".' },
                    character: { type: 'string', description: 'Target character ID/name/alias (absorbed record on merge).' },
                    keep_character: { type: 'string', description: 'Kept character ID/name/alias (required for merge).' },
                    name: { type: 'string', description: 'Character name (required for add; optional rename on update).' },
                    aliases: { type: 'array', description: 'Optional array of alias strings.' },
                    voiceAnchor: { type: ['string', 'null'], description: 'Voice anchor text; "" or null clears.' },
                    details: { type: 'object', description: 'Detail kinds (gender, age, role, relation, status). Empty/null clears; values lock with by: "user".' },
                    appearance: { type: 'object', description: 'Appearance kinds (ethnicity, skin, hair, eyes, build, features). Empty/null clears; values lock with by: "user".' },
                    unlock: { type: 'array', description: 'Detail/appearance kind names to unlock so automatic extraction can refine them again.' },
                    confirmed: { type: 'boolean', description: 'Set true only after user confirms the __ask_user prompt on merge/delete.' },
                },
                required: ['action'],
            },
            isEnabled: enabledCheck,
            execute: input => executeStoryArcManageCharacter(input),
            [PROVIDER_TAG]: true,
        },
    ];
}

/**
 * Idempotently register or unregister StoryArc's external tools in
 * `globalThis.stCopilotExternalTools`, mutating the array in place so foreign
 * extension entries and held references are preserved regardless of load order.
 * @param {boolean} [register=isStCopilotIntegrationEnabled()] - Pass `false` to remove StoryArc's tools
 */
export function syncStCopilotTools(register = isStCopilotIntegrationEnabled()) {
    if (!Array.isArray(globalThis.stCopilotExternalTools)) {
        if (!register) return;
        globalThis.stCopilotExternalTools = [];
    }

    const registry = globalThis.stCopilotExternalTools;
    for (let index = registry.length - 1; index >= 0; index -= 1) {
        if (registry[index]?.[PROVIDER_TAG] === true) {
            registry.splice(index, 1);
        }
    }

    if (register) {
        registry.push(...buildStCopilotToolDescriptors());
    }
}
