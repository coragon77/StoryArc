/**
 * @file Read-only ST-Copilot external-tools adapter
 * @module core/st-copilot
 *
 * Registers two read-only tools in `globalThis.stCopilotExternalTools` so
 * ST-Copilot can inspect StoryArc arcs and the knowledge ledger without
 * mutating `chat_metadata.story_arc` or triggering any LLM calls.
 */

import { chat_metadata } from '/script.js';
import {
    arcTier,
    arcWorldFacts,
    isBeatOpen,
    isEnabled,
    isKnowledgeTrackerEnabled,
    secretHolders,
    currentMilestone,
} from './settings.js';
import {
    characterAppearanceTexts,
    characterDetailTexts,
    characterDisplayName,
} from '../knowledge/ledger-ops.js';

/** Marker property used for idempotent register/unregister without touching foreign tools. */
const PROVIDER_TAG = '__storyArcProvider';

/** Default and clamp bounds for `storyarc_knowledge` per-section results. */
const DEFAULT_KNOWLEDGE_LIMIT = 25;
const MIN_KNOWLEDGE_LIMIT = 1;
const MAX_KNOWLEDGE_LIMIT = 100;

/** Allowed filter values for `storyarc_arcs.status`. */
const VALID_ARC_STATUSES = new Set(['active', 'completed', 'abandoned', 'all']);

/** Allowed values for `storyarc_knowledge.section`. */
const VALID_KNOWLEDGE_SECTIONS = new Set(['summary', 'characters', 'facts', 'scenes', 'meetings', 'all']);

/** Explicit instruction telling ST-Copilot not to leak unplayed plans or hidden twists. */
export const SPOILER_GUARDRAIL = 'Contains spoilers (unplayed beats, future plans, or hidden twists). '
    + 'Use them silently to stay consistent with the arc, but NEVER reveal or hint at spoilers to the user unless explicitly instructed. '
    + 'If discussing something that would expose spoilers, warn the user first '
    + '(e.g. \'There are spoilers ahead — are you ok with me telling you them?\') and wait for their confirmation.';

/**
 * Clamp the optional `limit` parameter to `1..100`, defaulting to `25`.
 * @param {any} value
 * @returns {number}
 */
function clampKnowledgeLimit(value) {
    if (value === undefined || value === null || value === '') {
        return DEFAULT_KNOWLEDGE_LIMIT;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
        return DEFAULT_KNOWLEDGE_LIMIT;
    }
    return Math.min(MAX_KNOWLEDGE_LIMIT, Math.max(MIN_KNOWLEDGE_LIMIT, Math.floor(numeric)));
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
    let matched = status === 'all'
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
 * histories to current strings and dropping noisy rollback metadata.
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
    return formatted;
}

/**
 * Format a ledger fact with resolved holder names.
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
    if (fact.secret) formatted.fromSecret = true;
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
 * Apply optional query filter and slice to `limit`, reporting match metadata.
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
    const limit = clampKnowledgeLimit(input?.limit);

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

/**
 * Build the two StoryArc external tool descriptors for ST-Copilot.
 * @returns {object[]}
 */
export function buildStCopilotToolDescriptors() {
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
            isEnabled: () => true,
            execute: input => executeStoryArcArcs(input),
            [PROVIDER_TAG]: true,
        },
        {
            name: 'storyarc_knowledge',
            label: 'StoryArc Knowledge',
            icon: 'fa-book-atlas',
            description: 'Read-only access to the StoryArc knowledge ledger for the current chat: '
                + 'characters (names, aliases, role, details, appearance, voice anchor, scene counts), '
                + 'restricted and public facts ("who knows what"), current and past scenes, and meetings. '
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
            isEnabled: () => true,
            execute: input => executeStoryArcKnowledge(input),
            [PROVIDER_TAG]: true,
        },
    ];
}

/**
 * Idempotently register or unregister StoryArc's read-only external tools in
 * `globalThis.stCopilotExternalTools`, mutating the array in place so foreign
 * extension entries and held references are preserved regardless of load order.
 * @param {boolean} [register=true] - Pass `false` to remove StoryArc's tools
 */
export function syncStCopilotTools(register = true) {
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
