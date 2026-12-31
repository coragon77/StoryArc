/**
 * @file Shared pure operations on the knowledge ledger
 * @module knowledge/ledger-ops
 *
 * Primitives shared by the per-reply watcher, the settled-text batch memory,
 * the harvester, the narrator sent-view, rejected-span take-out, and the
 * Cast & Facts editor. Preserves the StoryImage read-only contract on
 * `chat_metadata.story_arc.knowledge`.
 */

import { uuidv4 } from '/scripts/utils.js';
import { APPEARANCE_KINDS, DETAIL_KINDS, HOLDER_HOW } from '../core/constants.js';

/** Marker separating a fact's text from its holder list in the depth-1 block. */
export const KNOWLEDGE_HOLDERS_MARK = ' — known only to ';

/** Generic article-prefixed phrases ("the guard", "a barista") that are not proper character names. */
const UNNAMED_GENERIC_NAME = /^(?:a|an|the|some|two|three|several)\s+/i;

/** HTML inline tags: what they wrap is story text, so only their markup goes. */
const HTML_INLINE_TAG = /<\/?(?:a|i|b|em|strong|u|s|del|ins|mark|small|sub|sup|span|font|q|code)(?:\s[^>]*)?>/gi;

/** HTML block tags: story text too, and their markup becomes a line break. */
const HTML_BLOCK_TAG = /<\/?(?:p|div|br|hr|blockquote|center|h[1-6]|ul|ol|li)(?:\s[^>]*)?\/?>/gi;

/**
 * Strip non-story tagged blocks (`<thinking>`, `<details>`, `<bst>` status
 * blocks, HTML comments, nested custom elements, or an unclosed trailing custom
 * tag) while preserving story text wrapped in ordinary HTML formatting tags.
 * @param {string} text
 * @returns {string}
 */
export function withoutTaggedElements(text) {
    const taggedElement = /<([A-Za-z][\w:-]*)(?:\s[^>]*)?>(?:(?!<\/?\1[\s>/])[\s\S])*?<\/\1\s*>/gi;
    let remainingText = String(text || '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(HTML_INLINE_TAG, '')
        .replace(HTML_BLOCK_TAG, '\n');
    let previousText;
    do {
        previousText = remainingText;
        remainingText = remainingText.replace(taggedElement, ' ');
    } while (remainingText !== previousText);
    return remainingText.replace(/<[A-Za-z][\w:-]*(?:\s[^>]*)?>[\s\S]*$/, ' ').trim();
}

/**
 * Case-folded, whitespace-collapsed form of a character name for matching.
 * @param {string} name
 * @returns {string}
 */
export function foldName(name) {
    return String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Display name for a ledger character. Named characters return `character.name`;
 * legacy unnamed relative records (`name: ''`) fall back to `"<Other>'s <kind>"`.
 * @param {object} ledger
 * @param {object} character
 * @returns {string}
 */
export function characterDisplayName(ledger, character) {
    const name = String(character?.name || '').trim();
    if (name) return name;
    const relation = currentDetailValue(character, 'relation');
    if (relation && typeof relation === 'object' && relation.kind && relation.of) {
        const other = (ledger?.characters || []).find(candidate => candidate.id === relation.of);
        const otherName = String(other?.name || '').trim();
        if (otherName) return `${otherName}'s ${relation.kind}`;
    }
    return character?.id || 'Unknown';
}

/**
 * Latest recorded value for one detail or appearance kind, or null when unset.
 * @param {object} character
 * @param {string} kind
 * @returns {any}
 */
export function currentDetailValue(character, kind) {
    const history = character?.details?.[kind];
    if (!Array.isArray(history) || history.length === 0) return null;
    return history[history.length - 1]?.value ?? null;
}

/**
 * Whether the player hand-set (locked) a character's detail kind. Locked kinds
 * are never overwritten by automatic extraction.
 * @param {object} character
 * @param {string} kind
 * @returns {boolean}
 */
export function isDetailLockedByUser(character, kind) {
    const history = character?.details?.[kind];
    if (!Array.isArray(history) || history.length === 0) return false;
    return history[history.length - 1]?.by === 'user';
}

/**
 * Current basic details (`DETAIL_KINDS`) of a character as plain text strings,
 * resolving a `{ kind, of }` relation against the ledger. Used by the planner's
 * cast harvest and the depth-1 knowledge block.
 * @param {object} ledger
 * @param {object} character
 * @returns {Record<string, string>}
 */
export function characterDetailTexts(ledger, character) {
    const result = {};
    for (const kind of DETAIL_KINDS) {
        const value = currentDetailValue(character, kind);
        if (!value) continue;
        if (kind === 'relation' && typeof value === 'object') {
            const other = (ledger?.characters || []).find(candidate => candidate.id === value.of);
            const otherName = other ? characterDisplayName(ledger, other) : '';
            if (value.kind && otherName) {
                result[kind] = `${otherName}'s ${value.kind}`;
            } else if (value.kind) {
                result[kind] = String(value.kind);
            }
            continue;
        }
        const text = String(value).trim();
        if (text) result[kind] = text;
    }
    return result;
}

/**
 * Current appearance fields (`APPEARANCE_KINDS`) of a character as plain strings.
 * @param {object} character
 * @returns {Record<string, string>}
 */
export function characterAppearanceTexts(character) {
    const result = {};
    for (const kind of APPEARANCE_KINDS) {
        const value = currentDetailValue(character, kind);
        const text = typeof value === 'string' ? value.trim() : '';
        if (text) result[kind] = text;
    }
    return result;
}

/**
 * Find a character in the ledger by exact id, name, or alias (case-insensitive).
 * @param {object} ledger
 * @param {string} ref - Character id, name, or alias
 * @returns {object|null}
 */
export function findCharacterByRef(ledger, ref) {
    const raw = String(ref || '').trim();
    if (!raw) return null;
    const characters = ledger?.characters || [];
    const byId = characters.find(character => character.id === raw);
    if (byId) return byId;
    const folded = foldName(raw);
    return characters.find(character => {
        if (foldName(character.name) === folded) return true;
        return (character.aliases || []).some(alias => foldName(alias) === folded);
    }) || null;
}

/**
 * Return an existing character matching `ref`, or create and append a minimal
 * named character record so `StoryImage` always finds a named record for every
 * `scene.present` id. Ignores blank or generic unnamed phrases ("the guard").
 * @param {object} ledger - Mutated when creating a new character
 * @param {string} ref
 * @returns {{ character: object|null, created: boolean }}
 */
export function ensureCharacterRecord(ledger, ref) {
    const existing = findCharacterByRef(ledger, ref);
    if (existing) return { character: existing, created: false };
    const cleanName = String(ref || '').trim().replace(/\s+/g, ' ');
    if (!cleanName || cleanName.length < 2 || UNNAMED_GENERIC_NAME.test(cleanName)) {
        return { character: null, created: false };
    }
    const character = {
        id: uuidv4(),
        name: cleanName,
        aliases: [],
        scenesSeen: 0,
    };
    ledger.characters.push(character);
    return { character, created: true };
}

/**
 * Delete a character from a copy of the ledger, cleaning every reference in
 * facts, scenes, meetings, and other characters' relations/stances.
 * @param {object} ledger
 * @param {string} characterId
 * @returns {{ ledger: object } | { error: string }}
 */
export function deleteCharacter(ledger, characterId) {
    if (!ledger?.characters?.some(character => character.id === characterId)) {
        return { error: 'Character not found.' };
    }
    const next = structuredClone(ledger);
    next.characters = next.characters.filter(character => character.id !== characterId);
    for (const character of next.characters) {
        if (!character.details) continue;
        for (const kind of Object.keys(character.details)) {
            const history = character.details[kind];
            if (!Array.isArray(history)) continue;
            const filtered = history.filter(entry => entry?.value?.of !== characterId);
            if (filtered.length > 0) character.details[kind] = filtered;
            else delete character.details[kind];
        }
    }
    next.facts = (next.facts || [])
        .map(fact => ({
            ...fact,
            holders: (fact.holders || [])
                .filter(holder => holder.characterId !== characterId)
                .map(holder => (holder.toldBy === characterId ? { ...holder, toldBy: null } : holder)),
        }))
        .filter(fact => fact.public || fact.holders.length > 0);
    if (next.scene?.present) {
        next.scene.present = next.scene.present.filter(id => id !== characterId);
    }
    if (Array.isArray(next.sceneHistory)) {
        next.sceneHistory = next.sceneHistory.map(scene => ({
            ...scene,
            present: (scene.present || []).filter(id => id !== characterId),
        }));
    }
    if (Array.isArray(next.meetings)) {
        next.meetings = next.meetings
            .map(scene => ({ ...scene, present: (scene.present || []).filter(id => id !== characterId) }))
            .filter(scene => scene.present.length >= 2);
    }
    return { ledger: next };
}

/**
 * Merge `mergeId` into `keepId` on a copy of the ledger: moves aliases,
 * missing details/voiceAnchor, fact holders, scene presence, meetings, and
 * relation targets, then removes `mergeId`. User-locked details on `keepId`
 * always win.
 * @param {object} ledger
 * @param {string} keepId
 * @param {string} mergeId
 * @returns {{ ledger: object } | { error: string }}
 */
export function mergeCharacters(ledger, keepId, mergeId) {
    if (keepId === mergeId) return { error: 'Cannot merge a character into themselves.' };
    const next = structuredClone(ledger);
    const keep = next.characters.find(character => character.id === keepId);
    const merge = next.characters.find(character => character.id === mergeId);
    if (!keep || !merge) return { error: 'Character not found.' };

    // Move name and aliases from merge onto keep (case-insensitive dedupe).
    const seenNames = new Set([keep.name, ...(keep.aliases || [])].map(foldName).filter(Boolean));
    keep.aliases = [...(keep.aliases || [])];
    for (const candidate of [merge.name, ...(merge.aliases || [])]) {
        const clean = String(candidate || '').trim();
        const folded = foldName(clean);
        if (clean && !seenNames.has(folded)) {
            seenNames.add(folded);
            keep.aliases.push(clean);
        }
    }

    // Preserve voiceAnchor and sum scene counts.
    if (!keep.voiceAnchor && merge.voiceAnchor) keep.voiceAnchor = merge.voiceAnchor;
    keep.scenesSeen = (keep.scenesSeen || 0) + (merge.scenesSeen || 0);
    if (typeof merge.lastSeenAt === 'number' && (keep.lastSeenAt == null || merge.lastSeenAt > keep.lastSeenAt)) {
        keep.lastSeenAt = merge.lastSeenAt;
    }

    // Merge details: keep's user-locked values always win; merge's user-locked
    // values override unlocked entries on keep; otherwise fill missing kinds.
    if (merge.details) {
        keep.details = keep.details || {};
        for (const [kind, history] of Object.entries(merge.details)) {
            if (!Array.isArray(history) || history.length === 0) continue;
            if (isDetailLockedByUser(keep, kind)) continue;
            if (!keep.details[kind]?.length || isDetailLockedByUser(merge, kind)) {
                keep.details[kind] = history;
            }
        }
    }

    // Redirect references across other characters, facts, scenes, and meetings.
    const replaceId = id => (id === mergeId ? keepId : id);
    const dedupeIds = ids => [...new Set((ids || []).map(replaceId))];

    for (const character of next.characters) {
        if (character.id === mergeId || !character.details) continue;
        for (const history of Object.values(character.details)) {
            if (!Array.isArray(history)) continue;
            for (const entry of history) {
                if (entry?.value?.of === mergeId) entry.value.of = keepId;
            }
        }
    }

    for (const fact of next.facts || []) {
        const seenHolders = new Set();
        const mergedHolders = [];
        for (const holder of fact.holders || []) {
            const characterId = replaceId(holder.characterId);
            const toldBy = holder.toldBy === mergeId ? keepId : holder.toldBy;
            if (seenHolders.has(characterId)) continue;
            seenHolders.add(characterId);
            mergedHolders.push({ ...holder, characterId, toldBy: toldBy === characterId ? null : toldBy });
        }
        fact.holders = mergedHolders;
    }

    if (next.scene?.present) next.scene.present = dedupeIds(next.scene.present);
    if (Array.isArray(next.sceneHistory)) {
        for (const scene of next.sceneHistory) scene.present = dedupeIds(scene.present);
    }
    if (Array.isArray(next.meetings)) {
        next.meetings = next.meetings
            .map(scene => ({ ...scene, present: dedupeIds(scene.present) }))
            .filter(scene => scene.present.length >= 2);
    }

    next.characters = next.characters.filter(character => character.id !== mergeId);
    return { ledger: next };
}

const VALID_HOLDER_HOW = new Set(Object.values(HOLDER_HOW));
const EDITABLE_DETAIL_KINDS = [...DETAIL_KINDS, ...APPEARANCE_KINDS];

/**
 * Add a manual character to `ledger`.
 * @param {object} ledger - Mutated in place
 * @param {{ name: string, aliases?: string[], voiceAnchor?: string|null, details?: Record<string, string|object|null> }} [input]
 * @returns {{ character: object } | { error: string }}
 */
export function addCharacter(ledger, input = {}) {
    const cleanName = String(input.name ?? '').trim();
    if (!cleanName) return { error: 'Name cannot be empty.' };
    if (!Array.isArray(ledger.characters)) ledger.characters = [];
    const folded = foldName(cleanName);
    if (ledger.characters.some(character => foldName(character.name) === folded)) {
        return { error: `"${cleanName}" is already in the cast.` };
    }
    const character = { id: uuidv4(), name: cleanName, aliases: [], scenesSeen: 0 };
    ledger.characters.push(character);
    const hasEdits = input.aliases !== undefined || input.voiceAnchor !== undefined || input.details !== undefined;
    if (!hasEdits) return { character };
    const updated = updateCharacter(ledger, character.id, {
        ...(input.aliases !== undefined ? { aliases: input.aliases } : {}),
        ...(input.voiceAnchor !== undefined ? { voiceAnchor: input.voiceAnchor } : {}),
        ...(input.details !== undefined ? { details: input.details } : {}),
    });
    if (updated.error) {
        ledger.characters = ledger.characters.filter(candidate => candidate.id !== character.id);
        return updated;
    }
    return { character };
}

/**
 * Apply edits to a character on `ledger` in place. Detail and appearance fields
 * changed by the player are stored with `{ value, at: null, by: 'user' }` so
 * automatic batch updates respect the player's lock. Passing `""` or `null`
 * clears a kind or `voiceAnchor`. Unchanged string values (including rendered
 * text matching an existing structured `{ kind, of }` relation) and matching
 * `{ kind, of }` objects are preserved as stored; when `lockUnchanged` is
 * `true`, an existing unlocked match appends `{ value: existing.value, at:
 * null, by: 'user' }` (skipping only entries already locked with `by: 'user'`).
 * Entries named in `unlockDetails` lose their `by: 'user'` lock on the latest
 * history entry.
 * @param {object} ledger - Mutated in place
 * @param {string} characterId
 * @param {{ name?: string, aliases?: string[], voiceAnchor?: string|null, details?: Record<string, string|object|null>, unlockDetails?: string[], lockUnchanged?: boolean }} [edits]
 * @returns {{ character: object } | { error: string }}
 */
export function updateCharacter(ledger, characterId, edits = {}) {
    const character = (ledger?.characters || []).find(candidate => candidate.id === characterId);
    if (!character) return { error: 'Character not found.' };

    let nextName;
    if ('name' in edits && edits.name !== undefined) {
        nextName = String(edits.name ?? '').trim();
        if (!nextName) return { error: 'Name cannot be empty.' };
    }

    if (edits.details && typeof edits.details === 'object' && edits.details.relation !== undefined && edits.details.relation !== null && edits.details.relation !== '') {
        const rawRelation = edits.details.relation;
        if (typeof rawRelation === 'object') {
            const relKind = String(rawRelation.kind ?? '').trim();
            const relOf = String(rawRelation.of ?? '').trim();
            if (!relKind || !relOf) {
                return { error: 'Relation must include kind and of.' };
            }
        }
    }

    if (nextName !== undefined) character.name = nextName;

    if (Array.isArray(edits.aliases)) {
        const seen = new Set([foldName(character.name)]);
        character.aliases = [];
        for (const rawAlias of edits.aliases) {
            const alias = String(rawAlias ?? '').trim();
            if (!alias || seen.has(foldName(alias))) continue;
            seen.add(foldName(alias));
            character.aliases.push(alias);
        }
    }

    if ('voiceAnchor' in edits && edits.voiceAnchor !== undefined) {
        const anchor = String(edits.voiceAnchor ?? '').trim();
        if (anchor) character.voiceAnchor = anchor;
        else delete character.voiceAnchor;
    }

    if (edits.details && typeof edits.details === 'object') {
        character.details = character.details || {};
        const rendered = characterDetailTexts(ledger, character);
        for (const kind of EDITABLE_DETAIL_KINDS) {
            if (!(kind in edits.details) || edits.details[kind] === undefined) continue;
            const rawValue = edits.details[kind];
            if (rawValue === null || rawValue === '') {
                delete character.details[kind];
                continue;
            }
            const existing = character.details[kind]?.at(-1);
            if (kind === 'relation' && typeof rawValue === 'object') {
                const relKind = String(rawValue.kind ?? '').trim();
                const relOf = String(rawValue.of ?? '').trim();
                if (existing?.value && typeof existing.value === 'object'
                    && existing.value.kind === relKind && existing.value.of === relOf) {
                    if (edits.lockUnchanged === true && existing.by !== 'user') {
                        character.details[kind] = [...(character.details[kind] || []), { value: existing.value, at: null, by: 'user' }];
                    }
                    continue;
                }
                character.details[kind] = [...(character.details[kind] || []), { value: { kind: relKind, of: relOf }, at: null, by: 'user' }];
                continue;
            }
            const text = String(rawValue).trim();
            if (!text) {
                delete character.details[kind];
                continue;
            }
            const renderedExisting = rendered[kind] ?? (existing ? String(existing.value) : '');
            if (existing && renderedExisting === text) {
                if (edits.lockUnchanged === true && existing.by !== 'user') {
                    character.details[kind] = [...(character.details[kind] || []), { value: existing.value, at: null, by: 'user' }];
                }
                continue;
            }
            character.details[kind] = [...(character.details[kind] || []), { value: text, at: null, by: 'user' }];
        }
    }

    if (Array.isArray(edits.unlockDetails)) {
        for (const kind of edits.unlockDetails) {
            const topEntry = character.details?.[kind]?.at(-1);
            if (topEntry?.by === 'user') delete topEntry.by;
        }
    }

    return { character };
}

function normalizeFactSecret(secret) {
    if (secret === null || secret === undefined) return { value: null };
    if (typeof secret !== 'object') return { error: 'Secret link must include arcId and secretId.' };
    const arcId = String(secret.arcId ?? '').trim();
    const secretId = String(secret.secretId ?? '').trim();
    if (!arcId || !secretId) return { error: 'Secret link must include arcId and secretId.' };
    return { value: { arcId, secretId } };
}

function normalizeFactHolders(ledger, rawHolders, existingById = new Map()) {
    const validCharIds = new Set((ledger?.characters || []).map(character => character.id));
    const seen = new Set();
    const holders = [];
    for (const raw of rawHolders || []) {
        let characterId;
        let howOverride;
        let hasToldBy = false;
        let rawToldBy;
        let rawAt;
        let rawMessageId;
        if (typeof raw === 'string') {
            characterId = raw;
        } else if (raw && typeof raw === 'object') {
            characterId = raw.characterId;
            if (raw.how !== undefined && raw.how !== null) {
                if (!VALID_HOLDER_HOW.has(raw.how)) {
                    return { error: `Invalid holder source "${raw.how}".` };
                }
                howOverride = raw.how;
            }
            if ('toldBy' in raw && raw.toldBy !== undefined) {
                hasToldBy = true;
                rawToldBy = raw.toldBy;
            }
            rawAt = raw.at;
            rawMessageId = raw.messageId;
        } else {
            continue;
        }
        if (!characterId || !validCharIds.has(characterId) || seen.has(characterId)) continue;
        seen.add(characterId);

        const existing = existingById.get(characterId);
        const how = howOverride ?? existing?.how ?? HOLDER_HOW.user;
        const toldBy = hasToldBy
            ? (rawToldBy && rawToldBy !== characterId && validCharIds.has(rawToldBy) ? rawToldBy : null)
            : (existing?.toldBy ?? null);
        const at = rawAt !== undefined ? rawAt : (existing ? existing.at : null);
        const holder = { characterId, how, toldBy, at };
        if (rawMessageId !== undefined) {
            holder.messageId = rawMessageId;
        } else if (existing?.messageId !== undefined && rawAt === undefined) {
            holder.messageId = existing.messageId;
        }
        holders.push(holder);
    }
    return { holders };
}

/**
 * Add a manual fact (restricted or public) to `ledger`.
 * @param {object} ledger - Mutated in place
 * @param {{ text: string, public?: boolean, holders?: Array<string|object>, secret?: { arcId: string, secretId: string }|null }} [input]
 * @returns {{ fact: object } | { error: string }}
 */
export function addFact(ledger, input = {}) {
    const clean = String(input.text ?? '').trim();
    if (!clean) return { error: 'Fact text cannot be empty.' };
    const isPublic = input.public === true;
    const normalizedHolders = normalizeFactHolders(ledger, input.holders);
    if (normalizedHolders.error) return normalizedHolders;
    if (!isPublic && normalizedHolders.holders.length === 0) {
        return { error: 'Pick at least one character who knows this fact.' };
    }
    const normalizedSecret = normalizeFactSecret(input.secret);
    if (normalizedSecret.error) return normalizedSecret;
    if (!Array.isArray(ledger.facts)) ledger.facts = [];
    const fact = {
        id: uuidv4().slice(0, 8),
        text: clean,
        public: isPublic,
        holders: normalizedHolders.holders,
        ...(normalizedSecret.value ? { secret: normalizedSecret.value } : {}),
    };
    ledger.facts.push(fact);
    return { fact };
}

/**
 * Update an existing fact on `ledger` in place. Existing holder entries keep
 * their `at`, `messageId`, `how`, and `toldBy` when retained without explicit
 * overrides. Passing `secret: null` removes the secret link.
 * @param {object} ledger - Mutated in place
 * @param {string} factId
 * @param {{ text?: string, public?: boolean, holders?: Array<string|object>, secret?: { arcId: string, secretId: string }|null }} [edits]
 * @returns {{ fact: object } | { error: string }}
 */
export function updateFact(ledger, factId, edits = {}) {
    const fact = (ledger?.facts || []).find(candidate => candidate.id === factId);
    if (!fact) return { error: 'Fact not found.' };

    let nextText;
    if ('text' in edits && edits.text !== undefined) {
        nextText = String(edits.text ?? '').trim();
        if (!nextText) return { error: 'Fact text cannot be empty.' };
    }

    const nextPublic = ('public' in edits && edits.public !== undefined) ? Boolean(edits.public) : Boolean(fact.public);

    let nextHolders = fact.holders || [];
    if ('holders' in edits && edits.holders !== undefined) {
        const existingById = new Map((fact.holders || []).map(holder => [holder.characterId, holder]));
        const normalizedHolders = normalizeFactHolders(ledger, edits.holders, existingById);
        if (normalizedHolders.error) return normalizedHolders;
        nextHolders = normalizedHolders.holders;
    }

    if (!nextPublic && nextHolders.length === 0) {
        return { error: 'Pick at least one character who knows this fact.' };
    }

    let nextSecret;
    if ('secret' in edits && edits.secret !== undefined) {
        const normalizedSecret = normalizeFactSecret(edits.secret);
        if (normalizedSecret.error) return normalizedSecret;
        nextSecret = normalizedSecret.value;
    }

    if (nextText !== undefined) fact.text = nextText;
    fact.public = nextPublic;
    if ('holders' in edits && edits.holders !== undefined) fact.holders = nextHolders;
    if ('secret' in edits && edits.secret !== undefined) {
        if (nextSecret) fact.secret = nextSecret;
        else delete fact.secret;
    }
    return { fact };
}

/**
 * Delete a fact from `ledger` by id.
 * @param {object} ledger - Mutated in place
 * @param {string} factId
 * @returns {boolean} True when a fact was removed
 */
export function deleteFact(ledger, factId) {
    if (!Array.isArray(ledger?.facts)) return false;
    const before = ledger.facts.length;
    ledger.facts = ledger.facts.filter(fact => fact.id !== factId);
    return ledger.facts.length !== before;
}

/**
 * Return all non-public facts whose sole holder is `characterId`.
 * Deleting that character would remove these facts from the ledger.
 * @param {object} ledger
 * @param {string} characterId
 * @returns {object[]}
 */
export function soleHolderFacts(ledger, characterId) {
    if (!characterId) return [];
    return (ledger?.facts || []).filter(fact => {
        if (fact.public) return false;
        const holders = fact.holders || [];
        return holders.length > 0 && holders.every(holder => holder.characterId === characterId);
    });
}

/**
 * One-time safe normalization of a stored knowledge ledger on load: guarantees
 * arrays/objects exist and seeds `scenesSeen` from existing `meetings` /
 * `sceneHistory` when missing. Never discards existing characters, scenes, or
 * hand-set (`by: 'user'`) details.
 * @param {object} ledger - Mutated in place
 * @returns {boolean} True when anything was migrated
 */
export function migrateKnowledgeLedger(ledger) {
    if (!ledger || typeof ledger !== 'object') return false;
    let changed = false;
    if (!Array.isArray(ledger.characters)) { ledger.characters = []; changed = true; }
    if (!Array.isArray(ledger.facts)) { ledger.facts = []; changed = true; }
    if (!ledger.scene || typeof ledger.scene !== 'object') {
        ledger.scene = { at: null, present: [] };
        changed = true;
    }
    if (!Array.isArray(ledger.scene.present)) { ledger.scene.present = []; changed = true; }
    if (!Array.isArray(ledger.sceneHistory)) { ledger.sceneHistory = []; changed = true; }
    if (!Array.isArray(ledger.meetings)) {
        ledger.meetings = [...ledger.sceneHistory, ledger.scene]
            .filter(scene => scene && scene.at != null && (scene.present?.length || 0) >= 2)
            .map(scene => ({ at: scene.at, ...(scene.messageId ? { messageId: scene.messageId } : {}), present: [...scene.present] }));
        changed = true;
    }

    // Seed scenesSeen once from existing scene history / meetings so returning
    // characters in long chats don't wait 3 more scenes for a voice anchor.
    const countsById = new Map();
    const seenAtById = new Map();
    const allScenes = [...ledger.meetings, ...ledger.sceneHistory, ledger.scene]
        .filter(scene => scene && scene.at != null);
    for (const scene of allScenes) {
        for (const id of scene.present || []) {
            if (!seenAtById.has(id)) seenAtById.set(id, new Set());
            seenAtById.get(id).add(scene.at);
        }
    }
    for (const [id, ats] of seenAtById) countsById.set(id, ats.size);

    if (ledger.lastBatchAt === undefined && typeof ledger.lastUpdatedAt === 'number') {
        ledger.lastBatchAt = ledger.lastUpdatedAt;
        changed = true;
    }

    for (const character of ledger.characters) {
        if (!Array.isArray(character.aliases)) { character.aliases = []; changed = true; }
        if (typeof character.scenesSeen !== 'number') {
            character.scenesSeen = countsById.get(character.id) || 0;
            changed = true;
        }
    }
    return changed;
}

/**
 * Normalize prose for quote verification: lowercase, strip markdown emphasis,
 * unify smart quotes/apostrophes/dashes, collapse whitespace.
 * @param {string} text
 * @returns {string}
 */
export function normalizeForQuoteMatch(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[\u2018\u2019\u2032]/g, '\'')
        .replace(/[\u201c\u201d]/g, '"')
        .replace(/[\u2013\u2014]/g, '-')
        .replace(/[*_`~]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Verify that an LLM-supplied verbatim quote actually appears in the message
 * text. Rejects empty or trivially short quotes (< 10 normalized characters)
 * so single common words cannot satisfy the check.
 * @param {string} quote
 * @param {string} text
 * @returns {boolean}
 */
export function findQuoteInText(quote, text) {
    const cleanQuote = normalizeForQuoteMatch(quote);
    if (cleanQuote.length < 10) return false;
    const cleanText = normalizeForQuoteMatch(text);
    return cleanText.includes(cleanQuote);
}

/**
 * Escape a string for use inside a RegExp.
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether a named character (or any alias of length >= 3) is mentioned as a
 * whole word in `text`.
 * @param {object} character
 * @param {string} text
 * @returns {boolean}
 */
export function isNameInText(character, text) {
    if (!text) return false;
    const names = [character?.name, ...(character?.aliases || [])]
        .map(name => String(name || '').trim())
        .filter(name => name.length >= 3);
    for (const name of names) {
        const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'iu');
        if (pattern.test(text)) return true;
    }
    return false;
}
