/**
 * @file Slim Cast & Facts popup
 * @module ui/knowledge-popup
 *
 * Replaces the 5,611-line review-inbox/map popup with a clean two-tab editor:
 * - Cast: search named characters, edit name/aliases/voice-anchor/details/appearance
 *   (hand-saved details are locked with `by: 'user'`), merge duplicates, delete, add.
 * - Facts: view, add, edit, and delete restricted ("who knows what") facts.
 */

import { htmlFormat, htmlLabel, uiFormat, uiLabel } from './i18n.js';
import { saveMetadata } from '/script.js';
import { Popup, POPUP_TYPE } from '/scripts/popup.js';
import { delay, escapeHtml } from '/scripts/utils.js';
import { APPEARANCE_KINDS, DETAIL_KINDS } from '../core/constants.js';
import { getKnowledgeLedger, isAppearanceEnabled, isCharacterDetailsEnabled } from '../core/settings.js';
import {
    addCharacter, addFact, characterAppearanceTexts, characterDetailTexts, characterDisplayName,
    deleteCharacter, deleteFact as deleteLedgerFact, foldName, mergeCharacters, migrateKnowledgeLedger,
    updateCharacter, updateFact,
} from '../knowledge/ledger-ops.js';
import { runMemoryBatch } from '../knowledge/memory-batch.js';
import { updateKnowledgeStatus } from './knowledge-status.js';

/** Current open popup session, or null. */
let session = null;

// ─── Pure state edits (exported for tests) ───

/**
 * Apply edits to a character on `ledger` in place. Detail and appearance fields
 * changed by the player are stored with `{ value, at: null, by: 'user' }` so
 * automatic batch updates respect the player's lock.
 * @param {object} ledger
 * @param {string} characterId
 * @param {{ name: string, aliases?: string[], voiceAnchor?: string, details?: Record<string, string> }} edits
 * @returns {{ error?: string }}
 */
export function saveCharacterEdits(ledger, characterId, edits) {
    const result = updateCharacter(ledger, characterId, {
        ...edits,
        name: edits?.name ?? '',
    });
    if (result.error) return { error: translateLedgerError(result.error) };
    return {};
}

/**
 * Add a manual character to `ledger`.
 * @param {object} ledger
 * @param {string} name
 * @returns {{ character?: object, error?: string }}
 */
export function addManualCharacter(ledger, name) {
    const result = addCharacter(ledger, { name });
    if (result.error) return { error: translateLedgerError(result.error) };
    return { character: result.character };
}

/**
 * Add a manual restricted fact to `ledger`.
 * @param {object} ledger
 * @param {string} text
 * @param {string[]} holderIds
 * @returns {{ fact?: object, error?: string }}
 */
export function addManualFact(ledger, text, holderIds) {
    const result = addFact(ledger, { text, public: false, holders: holderIds || [] });
    if (result.error) return { error: translateLedgerError(result.error) };
    return { fact: result.fact };
}

/**
 * Edit an existing fact's text and holder list.
 * @param {object} ledger
 * @param {string} factId
 * @param {string} text
 * @param {string[]} holderIds
 * @returns {{ error?: string }}
 */
export function editManualFact(ledger, factId, text, holderIds) {
    const result = updateFact(ledger, factId, { text, public: false, holders: holderIds || [] });
    if (result.error) return { error: translateLedgerError(result.error) };
    return {};
}

/**
 * Delete a fact from `ledger` by id.
 * @param {object} ledger
 * @param {string} factId
 * @returns {boolean}
 */
export function deleteFact(ledger, factId) {
    return deleteLedgerFact(ledger, factId);
}

// ─── Pure HTML rendering (exported for tests) ───

/**
 * Build the complete Cast & Facts popup HTML.
 * @param {object} ledger
 * @param {{ tab: 'cast'|'facts', search: string, selectedCharId: string|null, editingFactId: string|null, addingFact: boolean, batchRunning?: boolean }} view
 * @param {{ withDetails: boolean, withAppearance: boolean }} flags
 * @returns {string}
 */
export function buildCastFactsContent(ledger, view, { withDetails = true, withAppearance = true } = {}) {
    const namedCharacters = (ledger.characters || []).filter(character => String(character.name || '').trim());
    const restrictedFacts = (ledger.facts || []).filter(fact => !fact.public);
    let updatedLabel;
    if (ledger.lastUpdatedAt == null) {
        updatedLabel = uiLabel('Not updated yet');
    } else if (typeof ledger.lastBatchAt === 'number') {
        updatedLabel = uiFormat`Watched through #${ledger.lastUpdatedAt} · memory batch #${ledger.lastBatchAt}`;
    } else {
        updatedLabel = uiFormat`Watched through #${ledger.lastUpdatedAt}`;
    }
    const charsPart = namedCharacters.length === 1
        ? uiLabel('1 character')
        : uiFormat`${namedCharacters.length} characters`;
    const factsPart = restrictedFacts.length === 1
        ? uiLabel('1 restricted fact')
        : uiFormat`${restrictedFacts.length} restricted facts`;
    const batchButtonLabel = view.batchRunning ? htmlLabel('Updating…') : htmlLabel('Update memory');

    const body = view.tab === 'facts'
        ? buildFactsTab(ledger, namedCharacters, restrictedFacts, view)
        : buildCastTab(ledger, namedCharacters, view, { withDetails, withAppearance });

    return `
        <div class="am-head">
            <div class="am-head-text">
                <h2>${htmlLabel("Cast & Facts", "Cast &amp; Facts")}</h2>
                <p class="am-summary">${htmlFormat`${charsPart} · ${factsPart} · ${updatedLabel}`}</p>
            </div>
            <div class="am-head-actions">
                <fieldset class="am-seg" role="radiogroup" aria-label="${htmlLabel("View")}">
                    <label class="am-seg-opt"><input type="radio" name="cf-tab" value="cast" ${view.tab === 'cast' ? 'checked' : ''}><i class="fa-solid fa-users" aria-hidden="true"></i><span>${htmlFormat`Cast (${namedCharacters.length})`}</span></label>
                    <label class="am-seg-opt"><input type="radio" name="cf-tab" value="facts" ${view.tab === 'facts' ? 'checked' : ''}><i class="fa-solid fa-user-secret" aria-hidden="true"></i><span>${htmlFormat`Facts (${restrictedFacts.length})`}</span></label>
                </fieldset>
                <button type="button" class="menu_button" id="cf-run-batch" ${view.batchRunning ? 'disabled' : ''} title="${htmlLabel("Run a memory batch update over recent story messages now")}">
                    <i class="fa-solid fa-rotate" aria-hidden="true"></i> ${batchButtonLabel}
                </button>
            </div>
        </div>
        <div class="cf-body">${body}</div>
        <div class="am-controls">
            <span class="sv-status">${htmlLabel("Edits save immediately and lock changed details against automatic overwrites.")}</span>
            <button type="button" class="menu_button" id="cf-close">${htmlLabel("Close")}</button>
        </div>`;
}

function buildCastTab(ledger, namedCharacters, view, { withDetails, withAppearance }) {
    const query = foldName(view.search);
    const presentSet = new Set(ledger.scene?.present || []);
    const filtered = namedCharacters.filter(character => {
        if (!query) return true;
        return foldName(character.name).includes(query)
            || (character.aliases || []).some(alias => foldName(alias).includes(query));
    });

    const sorted = [...filtered].sort((a, b) => {
        const aPresent = presentSet.has(a.id) ? 1 : 0;
        const bPresent = presentSet.has(b.id) ? 1 : 0;
        if (aPresent !== bPresent) return bPresent - aPresent;
        return a.name.localeCompare(b.name);
    });

    const selected = sorted.find(c => c.id === view.selectedCharId) || sorted[0] || null;
    const listHtml = sorted.length
        ? sorted.map(character => {
            const isSelected = selected?.id === character.id;
            const badge = presentSet.has(character.id) ? `<span class="cf-badge">${htmlLabel("here")}</span>` : '';
            const aliases = character.aliases?.length ? `<span class="cf-sub">${escapeHtml(character.aliases.join(', '))}</span>` : '';
            return `<button type="button" class="cf-row" data-cf-char="${escapeHtml(character.id)}" aria-current="${isSelected}">
                <span class="cf-row-main"><b>${escapeHtml(character.name)}</b>${badge}</span>
                ${aliases}
            </button>`;
        }).join('')
        : `<p class="cf-empty">${htmlLabel('No characters match.')}</p>`;

    const detailHtml = selected
        ? buildCharacterEditor(ledger, selected, namedCharacters, { withDetails, withAppearance })
        : `<p class="cf-empty">${htmlLabel('Select or add a character to edit their voice, details, and appearance.')}</p>`;

    return `
        <div class="cf-split">
            <div class="cf-list-col">
                <div class="cf-search-bar">
                    <input type="search" id="cf-search" class="text_pole" placeholder="${htmlLabel("Search cast…")}" value="${escapeHtml(view.search)}" />
                    <button type="button" class="menu_button" id="cf-add-char" title="${htmlLabel("Add character")}"><i class="fa-solid fa-plus" aria-hidden="true"></i></button>
                </div>
                <div class="cf-list">${listHtml}</div>
            </div>
            <div class="cf-detail-col">${detailHtml}</div>
        </div>`;
}

function detailKindHtml(kind) {
    switch (kind) {
        case 'gender': return htmlLabel('gender');
        case 'age': return htmlLabel('age');
        case 'role': return htmlLabel('role');
        case 'relation': return htmlLabel('relation');
        case 'status': return htmlLabel('status');
        case 'ethnicity': return htmlLabel('ethnicity');
        case 'skin': return htmlLabel('skin');
        case 'hair': return htmlLabel('hair');
        case 'eyes': return htmlLabel('eyes');
        case 'build': return htmlLabel('build');
        case 'features': return htmlLabel('features');
        default: return escapeHtml(kind);
    }
}

function translateLedgerError(error) {
    switch (error) {
        case 'Character not found.': return uiLabel('Character not found.');
        case 'Cannot merge a character into themselves.': return uiLabel('Cannot merge a character into themselves.');
        case 'Name cannot be empty.': return uiLabel('Name cannot be empty.');
        case 'Fact not found.': return uiLabel('Fact not found.');
        case 'Fact text cannot be empty.': return uiLabel('Fact text cannot be empty.');
        case 'Pick at least one character who knows this fact.': return uiLabel('Pick at least one character who knows this fact.');
        default: {
            const duplicateMatch = typeof error === 'string' && error.match(/^"(.+)" is already in the cast\.$/);
            if (duplicateMatch) return uiFormat`"${duplicateMatch[1]}" is already in the cast.`;
            return error;
        }
    }
}

function buildCharacterEditor(ledger, character, allCharacters, { withDetails, withAppearance }) {
    const details = characterDetailTexts(ledger, character);
    const appearance = characterAppearanceTexts(character);
    const otherCharacters = allCharacters.filter(other => other.id !== character.id);
    const mergeOptions = otherCharacters
        .map(other => `<option value="${escapeHtml(other.id)}">${escapeHtml(other.name)}</option>`)
        .join('');

    const detailFields = withDetails
        ? `<div class="cf-grid">${DETAIL_KINDS.map(kind => `
            <label class="cf-field">
                <span>${detailKindHtml(kind)}</span>
                <input type="text" class="text_pole" data-cf-detail="${kind}" value="${escapeHtml(details[kind] || '')}" />
            </label>`).join('')}</div>`
        : '';

    const appearanceFields = withAppearance
        ? `<h4>${htmlLabel("Appearance (StoryImage & narrator)", "Appearance (StoryImage &amp; narrator)")}</h4>
           <div class="cf-grid">${APPEARANCE_KINDS.map(kind => `
            <label class="cf-field">
                <span>${detailKindHtml(kind)}</span>
                <input type="text" class="text_pole" data-cf-detail="${kind}" value="${escapeHtml(appearance[kind] || '')}" />
            </label>`).join('')}</div>`
        : '';

    return `
        <form id="cf-char-form" data-char-id="${escapeHtml(character.id)}">
            <div class="cf-grid">
                <label class="cf-field">
                    <span>${htmlLabel("Name")}</span>
                    <input type="text" id="cf-char-name" class="text_pole" value="${escapeHtml(character.name)}" />
                </label>
                <label class="cf-field">
                    <span>${htmlLabel("Aliases (comma-separated)")}</span>
                    <input type="text" id="cf-char-aliases" class="text_pole" value="${escapeHtml((character.aliases || []).join(', '))}" />
                </label>
            </div>
            <label class="cf-field">
                <span>${htmlLabel("Voice & look anchor (injected at depth 1 when present)", "Voice &amp; look anchor (injected at depth 1 when present)")}</span>
                <textarea id="cf-char-anchor" class="text_pole" rows="2" placeholder="${htmlLabel("One concise line: voice, manner, standout look")}">${escapeHtml(character.voiceAnchor || '')}</textarea>
            </label>
            ${detailFields}
            ${appearanceFields}
            <div class="cf-form-actions">
                <button type="submit" class="menu_button" id="cf-save-char"><i class="fa-solid fa-check" aria-hidden="true"></i> ${htmlLabel("Save changes")}</button>
                ${otherCharacters.length ? `
                <div class="cf-merge-group">
                    <select id="cf-merge-target" class="text_pole">${mergeOptions}</select>
                    <button type="button" class="menu_button" id="cf-merge-char" title="${htmlLabel("Merge this character into the selected character")}">${htmlLabel("Merge into…")}</button>
                </div>` : ''}
                <button type="button" class="menu_button cf-danger" id="cf-delete-char"><i class="fa-solid fa-trash" aria-hidden="true"></i> ${htmlLabel("Delete")}</button>
            </div>
        </form>`;
}

function buildFactsTab(ledger, namedCharacters, restrictedFacts, view) {
    const holderCheckboxes = (selectedIds = []) => namedCharacters.map(character => `
        <label class="cf-holder-opt">
            <input type="checkbox" name="cf-fact-holder" value="${escapeHtml(character.id)}" ${selectedIds.includes(character.id) ? 'checked' : ''} />
            <span>${escapeHtml(character.name)}</span>
        </label>`).join('');

    const addForm = view.addingFact ? `
        <form id="cf-fact-form" data-fact-id="">
            <label class="cf-field">
                <span>${htmlLabel("Restricted fact (who knows what)")}</span>
                <textarea id="cf-fact-text" class="text_pole" rows="2" placeholder="${htmlLabel("e.g. Ellie is Dice")}"></textarea>
            </label>
            <div class="cf-holders-list">${holderCheckboxes([])}</div>
            <div class="cf-form-actions">
                <button type="submit" class="menu_button"><i class="fa-solid fa-check" aria-hidden="true"></i> ${htmlLabel("Add fact")}</button>
                <button type="button" class="menu_button" id="cf-cancel-fact">${htmlLabel("Cancel")}</button>
            </div>
        </form>` : '';

    const rows = [...restrictedFacts].reverse().map(fact => {
        if (view.editingFactId === fact.id) {
            const currentIds = (fact.holders || []).map(h => h.characterId);
            return `<li class="cf-fact-item is-editing">
                <form id="cf-fact-form" data-fact-id="${escapeHtml(fact.id)}">
                    <textarea id="cf-fact-text" class="text_pole" rows="2">${escapeHtml(fact.text)}</textarea>
                    <div class="cf-holders-list">${holderCheckboxes(currentIds)}</div>
                    <div class="cf-form-actions">
                        <button type="submit" class="menu_button"><i class="fa-solid fa-check" aria-hidden="true"></i> ${htmlLabel("Save")}</button>
                        <button type="button" class="menu_button" id="cf-cancel-fact">${htmlLabel("Cancel")}</button>
                    </div>
                </form>
            </li>`;
        }
        const holderNames = (fact.holders || [])
            .map(holder => ledger.characters.find(c => c.id === holder.characterId))
            .filter(Boolean)
            .map(character => characterDisplayName(ledger, character));
        const knownLine = holderNames.length
            ? htmlFormat`Known only to: ${holderNames.join(', ')}`
            : htmlLabel('Known only to: nobody');
        return `<li class="cf-fact-item">
            <div class="cf-fact-text">
                <p>${escapeHtml(fact.text)}</p>
                <span class="cf-sub">${knownLine}</span>
            </div>
            <div class="cf-fact-actions">
                <button type="button" class="menu_button" data-cf-edit-fact="${escapeHtml(fact.id)}" title="${htmlLabel("Edit")}"><i class="fa-solid fa-pen" aria-hidden="true"></i></button>
                <button type="button" class="menu_button cf-danger" data-cf-del-fact="${escapeHtml(fact.id)}" title="${htmlLabel("Delete")}"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>
            </div>
        </li>`;
    }).join('');

    return `
        <div class="cf-facts-head">
            <button type="button" class="menu_button" id="cf-add-fact"><i class="fa-solid fa-plus" aria-hidden="true"></i> ${htmlLabel("Add restricted fact")}</button>
        </div>
        ${addForm}
        ${rows ? `<ul class="cf-facts-list">${rows}</ul>` : `<p class="cf-empty">${htmlLabel('No restricted facts tracked yet.')}</p>`}`;
}

// ─── Popup lifecycle ───

/**
 * Open the Cast & Facts popup.
 */
export async function showKnowledgePopup() {
    if (session) return;
    const ledger = getKnowledgeLedger();
    migrateKnowledgeLedger(ledger);

    session = {
        tab: 'cast',
        search: '',
        selectedCharId: ledger.characters.find(c => String(c.name || '').trim())?.id || null,
        editingFactId: null,
        addingFact: false,
        batchRunning: false,
    };

    const popup = new Popup(
        `<div class="am cf" id="story-arc-knowledge-popup">${renderSession()}</div>`,
        POPUP_TYPE.TEXT,
        '',
        { okButton: false, cancelButton: false, wide: true, large: true, allowVerticalScrolling: false },
    );

    const popupPromise = popup.show();
    await delay(50);
    wireEvents(popup);

    await popupPromise;
    $(document).off('.storyArcCastFacts');
    session = null;
}

function renderSession() {
    return buildCastFactsContent(getKnowledgeLedger(), session, {
        withDetails: isCharacterDetailsEnabled(),
        withAppearance: isAppearanceEnabled(),
    });
}

function rerender() {
    const root = document.getElementById('story-arc-knowledge-popup');
    if (root && session) root.innerHTML = renderSession();
}

/**
 * Refresh the Cast & Facts popup in place after an external ledger change
 * (for example from an ST-Copilot tool). Clears stale selection or editing
 * IDs when those records no longer exist. Safe no-op when closed or without a DOM.
 */
export function refreshKnowledgePopupIfOpen() {
    if (!session || typeof document === 'undefined') return;
    const ledger = getKnowledgeLedger();
    if (session.selectedCharId && !(ledger.characters || []).some(character => character.id === session.selectedCharId)) {
        session.selectedCharId = null;
    }
    if (session.editingFactId && !(ledger.facts || []).some(fact => fact.id === session.editingFactId)) {
        session.editingFactId = null;
    }
    rerender();
}

function wireEvents(popup) {
    const $doc = $(document);
    $doc.off('.storyArcCastFacts');
    const root = '#story-arc-knowledge-popup';

    $doc.on('change.storyArcCastFacts', `${root} input[name="cf-tab"]`, function () {
        session.tab = this.value;
        session.editingFactId = null;
        session.addingFact = false;
        rerender();
    });

    $doc.on('input.storyArcCastFacts', `${root} #cf-search`, function () {
        session.search = $(this).val();
        rerender();
        const input = document.getElementById('cf-search');
        if (input) {
            input.focus();
            input.setSelectionRange(input.value.length, input.value.length);
        }
    });

    $doc.on('click.storyArcCastFacts', `${root} [data-cf-char]`, function () {
        session.selectedCharId = this.dataset.cfChar;
        rerender();
    });

    $doc.on('click.storyArcCastFacts', `${root} #cf-add-char`, async function () {
        const name = await Popup.show.input(uiLabel('Add character'), uiLabel('Character name:'));
        if (!name) return;
        const ledger = getKnowledgeLedger();
        const result = addManualCharacter(ledger, name);
        if (result.error) { toastr.warning(result.error, 'Story Arc'); return; }
        session.selectedCharId = result.character.id;
        await saveMetadata();
        updateKnowledgeStatus();
        rerender();
    });

    $doc.on('submit.storyArcCastFacts', `${root} #cf-char-form`, async function (event) {
        event.preventDefault();
        const charId = this.dataset.charId;
        const name = $(`${root} #cf-char-name`).val();
        const aliases = String($(`${root} #cf-char-aliases`).val() || '').split(',').map(s => s.trim()).filter(Boolean);
        const voiceAnchor = $(`${root} #cf-char-anchor`).val();
        const details = {};
        $(`${root} [data-cf-detail]`).each(function () {
            details[this.dataset.cfDetail] = $(this).val();
        });
        const result = saveCharacterEdits(getKnowledgeLedger(), charId, { name, aliases, voiceAnchor, details });
        if (result.error) { toastr.warning(result.error, 'Story Arc'); return; }
        await saveMetadata();
        toastr.success(uiLabel("Character saved."), 'Story Arc');
        rerender();
    });

    $doc.on('click.storyArcCastFacts', `${root} #cf-merge-char`, async function () {
        const mergeId = $(`${root} #cf-char-form`).data('char-id');
        const keepId = $(`${root} #cf-merge-target`).val();
        if (!mergeId || !keepId) return;
        const ledger = getKnowledgeLedger();
        const merged = mergeCharacters(ledger, keepId, mergeId);
        if (merged.error) { toastr.warning(translateLedgerError(merged.error), 'Story Arc'); return; }
        Object.assign(ledger, merged.ledger);
        session.selectedCharId = keepId;
        await saveMetadata();
        updateKnowledgeStatus();
        toastr.success(uiLabel("Characters merged."), 'Story Arc');
        rerender();
    });

    $doc.on('click.storyArcCastFacts', `${root} #cf-delete-char`, async function () {
        const charId = $(`${root} #cf-char-form`).data('char-id');
        if (!charId) return;
        const ledger = getKnowledgeLedger();
        const deleted = deleteCharacter(ledger, charId);
        if (deleted.error) { toastr.warning(translateLedgerError(deleted.error), 'Story Arc'); return; }
        Object.assign(ledger, deleted.ledger);
        session.selectedCharId = ledger.characters[0]?.id || null;
        await saveMetadata();
        updateKnowledgeStatus();
        rerender();
    });

    $doc.on('click.storyArcCastFacts', `${root} #cf-add-fact`, function () {
        session.addingFact = true;
        session.editingFactId = null;
        rerender();
    });

    $doc.on('click.storyArcCastFacts', `${root} [data-cf-edit-fact]`, function () {
        session.editingFactId = this.dataset.cfEditFact;
        session.addingFact = false;
        rerender();
    });

    $doc.on('click.storyArcCastFacts', `${root} #cf-cancel-fact`, function () {
        session.addingFact = false;
        session.editingFactId = null;
        rerender();
    });

    $doc.on('submit.storyArcCastFacts', `${root} #cf-fact-form`, async function (event) {
        event.preventDefault();
        const factId = this.dataset.factId;
        const text = $(`${root} #cf-fact-text`).val();
        const holderIds = [];
        $(`${root} input[name="cf-fact-holder"]:checked`).each(function () {
            holderIds.push($(this).val());
        });
        const ledger = getKnowledgeLedger();
        const result = factId ? editManualFact(ledger, factId, text, holderIds) : addManualFact(ledger, text, holderIds);
        if (result.error) { toastr.warning(result.error, 'Story Arc'); return; }
        session.addingFact = false;
        session.editingFactId = null;
        await saveMetadata();
        rerender();
    });

    $doc.on('click.storyArcCastFacts', `${root} [data-cf-del-fact]`, async function () {
        const factId = this.dataset.cfDelFact;
        if (deleteFact(getKnowledgeLedger(), factId)) {
            await saveMetadata();
            rerender();
        }
    });

    $doc.on('click.storyArcCastFacts', `${root} #cf-run-batch`, async function () {
        if (session.batchRunning) return;
        session.batchRunning = true;
        rerender();
        try {
            const result = await runMemoryBatch();
            updateKnowledgeStatus();
            if (result.status === 'updated') {
                toastr.success(uiLabel("Memory batch updated."), 'Story Arc');
            } else if (result.status === 'no-messages') {
                toastr.info(uiLabel("No new story messages to process."), 'Story Arc');
            } else if (result.status === 'busy') {
                toastr.info(uiLabel("Memory batch is already running."), 'Story Arc');
            } else if (result.status === 'error') {
                toastr.warning(result.error || uiLabel('Memory batch failed. See console for details.'), 'Story Arc');
            }
        } finally {
            if (session) {
                session.batchRunning = false;
                rerender();
            }
        }
    });

    $doc.on('click.storyArcCastFacts', `${root} #cf-close`, () => popup.complete(0));
}
