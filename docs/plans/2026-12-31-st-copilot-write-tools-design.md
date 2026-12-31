# ST-Copilot Write Tools & Integration Settings

## Problem Statement

StoryArc currently exposes two read-only external tools to ST-Copilot (`storyarc_arcs` and `storyarc_knowledge` in `lib/core/st-copilot.js`). When a user collaborates with ST-Copilot to brainstorm a new arc, re-plan a stalled arc, adjust beats, secrets, clues, triggers, or focus, or correct the cast and facts in the knowledge ledger, ST-Copilot can read the current state but cannot apply any changes. Users must manually copy ideas into the wizard, Arc Manager, or Cast & Facts popup. In addition, StoryArc has no settings switch to disable ST-Copilot integration or inspect whether ST-Copilot external tools are detected.

## Solution

Extend `lib/core/st-copilot.js` with a cohesive 5-tool write surface (bringing the total to 7 tools), small read enhancements to `storyarc_knowledge`, a Whilom-consistent `integrateStCopilot` settings toggle with live detection readout, and a two-step `__ask_user` confirmation gate for destructive or high-impact mutations.

1. **Settings & Gating:** Add `integrateStCopilot` (boolean, default `true`) to `defaultSettings`, expose an **ST-Copilot integration** group in the settings drawer (`lib/ui/settings-panel.js`) with live detection status (`globalThis.__stCopilotExternalToolsSupported`), and gate every StoryArc descriptor with `isEnabled: () => isStCopilotIntegrationEnabled()` plus `syncStCopilotTools(enabled)`.
2. **Read Enhancements:** Expose character `id` in `storyarc_knowledge`'s `summary` view, `lockedDetails` (`by: 'user'`) on characters, and `secret: { arcId, secretId }` on facts.
3. **Full Write Surface (5 new tools):**
   - `storyarc_generate_arc` — runs StoryArc's LLM pipeline (`harvestContext` + `generateArc`) for a new arc or re-plan of an existing active arc (`reviseArc` + `applyReplan`).
   - `storyarc_create_arc` — creates a structured arc directly via `validateArcPlan` + metadata stamping + optional Phase 3 `runPlanCheck` + `saveArc`.
   - `storyarc_update_arc` — compact action-based mutator covering lifecycle/focus, metadata, beats, secrets, clues (`foreshadowing`), triggers, and rulings.
   - `storyarc_manage_fact` — add, update, or delete facts in the knowledge ledger (`public` or restricted, holders by ID/name/alias, `how`, `toldBy`, `secret` link).
   - `storyarc_manage_character` — add, update, merge, or delete cast members (`name`, `aliases`, `voiceAnchor`, `details`, `appearance` with `by: 'user'` locks and explicit clear/unlock).
4. **Safety & Synchronization:**
   - Gate the 5 destructive/high-impact actions (delete arc, re-plan existing arc, delete character, merge characters, delete fact) behind a server-side pending-confirmation map with `{ __ask_user: true, context, question }`.
   - Reject knowledge ledger mutations with a retryable error while `isWatcherRunning() || isBatchRunning()`.
   - Synchronize `saveMetadata()`, all 3 ST extension prompts (`listStoryArcPrompts()` + `setExtensionPrompt`), drawer widgets (`updateProgress`, `updateKnowledgeStatus`), and open popups (`refreshArcManagerIfOpen`, `refreshKnowledgePopupIfOpen`) after every mutation while keeping `lib/core/` completely free of `lib/ui/` and DOM imports.

---

## Architecture & Module Boundaries

StoryArc enforces a strict one-way dependency boundary: no module under `lib/core/`, `lib/planning/`, `lib/knowledge/`, or `lib/injection/` imports from `lib/ui/` or `index.js`. This design preserves that boundary and the "One Process, One File" rule:

- **Pure ledger CRUD** moves out of `lib/ui/knowledge-popup.js` into `lib/knowledge/ledger-ops.js` (plain English error strings, DOM-free). `lib/ui/knowledge-popup.js` keeps its existing exported wrappers (`saveCharacterEdits`, `addManualCharacter`, `addManualFact`, `editManualFact`, `deleteFact`) delegating to `ledger-ops.js` and translating errors via `i18n.js` so existing callers and tests remain intact.
- **Prompt injection sync** runs directly inside `lib/core/st-copilot.js` via `listStoryArcPrompts()` (`lib/injection/narrator-prompts.js`) and `setExtensionPrompt` (`/script.js`), avoiding any circular import of `index.js`.
- **UI refresh sync** is injected at boot by `index.js` via `setStCopilotUiSync({ onArcsChanged, onKnowledgeChanged })` exported from `lib/core/st-copilot.js`. In browser runtime, `index.js` wires `updateProgress()` + `refreshArcManagerIfOpen()` and `updateKnowledgeStatus()` + `refreshKnowledgePopupIfOpen()`. In Node unit tests, `lib/core/st-copilot.js` stays 100% DOM-free and tests can pass spy callbacks directly.
- **`runPlanCheck`** is exported from `lib/planning/generator.js` (updating its stale JSDoc at lines 1170–1172 that still mentions the removed `names` parameter).

---

## Settings Flag, Drawer UI & i18n

### Settings (`lib/core/constants.js`, `lib/core/settings.js`)

- Add `integrateStCopilot: true` to `defaultSettings` in `lib/core/constants.js`.
- In `loadSettings()` (`lib/core/settings.js`), normalize non-boolean `settings.integrateStCopilot` back to `defaultSettings.integrateStCopilot` (`true`).
- Export `isStCopilotIntegrationEnabled()` from `lib/core/settings.js`:
  ```js
  export function isStCopilotIntegrationEnabled() {
      return getSettings().integrateStCopilot !== false;
  }
  ```
  Using `!== false` ensures `true` is the effective default even when a caller or unit test sets `extension_settings.story_arc = { enabled: true }` without calling `loadSettings()`.

### Detection & Registration (`lib/core/st-copilot.js`, `index.js`)

- Export `isStCopilotDetected()` returning `Boolean(globalThis.__stCopilotExternalToolsSupported)`.
- Every descriptor built by `buildStCopilotToolDescriptors()` sets `isEnabled: () => isStCopilotIntegrationEnabled()`.
- `syncStCopilotTools(register = isStCopilotIntegrationEnabled())`:
  - Defaults `register` to `isStCopilotIntegrationEnabled()`.
  - When `false`, removes all StoryArc entries (`__storyArcProvider === true`) in place without initializing `globalThis.stCopilotExternalTools` if absent.
  - When `true`, initializes the array if missing and idempotently replaces StoryArc's 7 descriptors in place, preserving foreign tools and held array references.
- `index.js` boot wiring:
  - Calls `setStCopilotUiSync({ onArcsChanged: ..., onKnowledgeChanged: ... })` and `syncStCopilotTools(isStCopilotIntegrationEnabled())`.
  - Refreshes status via `updateStCopilotStatus()` on `event_types.APP_READY` (if defined on `event_types`) and inside `onChatChanged()`.

### Settings Drawer (`lib/ui/settings-panel.js`, `i18n/ru-ru.json`)

Add a fourth `<section class="story-arc-drawer-group">` after the Knowledge tracker group:

```html
<section class="story-arc-drawer-group" aria-labelledby="story-arc-drawer-st-copilot-heading">
    <h4 id="story-arc-drawer-st-copilot-heading">${htmlLabel("ST-Copilot integration")}</h4>
    <label class="checkbox_label" title="${htmlLabel("Expose StoryArc read and write tools to ST-Copilot")}">
        <input type="checkbox" id="story-arc-integrate-st-copilot"${stCopilotCheckedAttr} />
        <span>${htmlLabel("Integrate into ST-Copilot")}</span>
    </label>
    <small id="story-arc-st-copilot-status" class="story-arc-drawer-status"></small>
    <small class="story-arc-drawer-help">${htmlLabel("Lets ST-Copilot read and manage arcs, beats, cast, and facts in the current chat. Destructive actions ask for confirmation first.")}</small>
</section>
```

- Export `updateStCopilotStatus()`:
  - Safe no-op if `typeof $ !== 'function'` or `!$('#story-arc-st-copilot-status').length`.
  - Sets `#story-arc-integrate-st-copilot` checked state from `isStCopilotIntegrationEnabled()`.
  - Sets `#story-arc-st-copilot-status` text using 4 complete static `uiLabel(...)` sentences (preserving natural grammar and static i18n parity):
    - `Active — ST-Copilot external tools detected.`
    - `Active — ST-Copilot external tools not detected.`
    - `Off — ST-Copilot external tools detected.`
    - `Off — ST-Copilot external tools not detected.`
- In `setupSettingsPanelEvents()`:
  - Bind `change.storyArcSettings` on `#story-arc-integrate-st-copilot`: persists `settings.integrateStCopilot`, calls `saveSettingsDebounced()`, `syncStCopilotTools(settings.integrateStCopilot)`, and `updateStCopilotStatus()`.
  - Bind `click.storyArcSettings` on `#story-arc-settings .inline-drawer-toggle`: calls `updateStCopilotStatus()` so opening the drawer always reflects live detection state.
  - Call `updateStCopilotStatus()` during setup.
- Add matching `storyArc.*` entries in `i18n/ru-ru.json` for all 8 new static strings:
  - `"storyArc.ST-Copilot integration"`: `"Интеграция с ST-Copilot"`
  - `"storyArc.Expose StoryArc read and write tools to ST-Copilot"`: `"Предоставить ST-Copilot инструменты чтения и изменения StoryArc"`
  - `"storyArc.Integrate into ST-Copilot"`: `"Интеграция в ST-Copilot"`
  - `"storyArc.Lets ST-Copilot read and manage arcs, beats, cast, and facts in the current chat. Destructive actions ask for confirmation first."`: `"Позволяет ST-Copilot читать и изменять арки, биты, персонажей и факты в текущем чате. Разрушительные действия сначала запрашивают подтверждение."`
  - `"storyArc.Active — ST-Copilot external tools detected."`: `"Активно — поддержка внешних инструментов ST-Copilot обнаружена."`
  - `"storyArc.Active — ST-Copilot external tools not detected."`: `"Активно — поддержка внешних инструментов ST-Copilot не обнаружена."`
  - `"storyArc.Off — ST-Copilot external tools detected."`: `"Выключено — поддержка внешних инструментов ST-Copilot обнаружена."`
  - `"storyArc.Off — ST-Copilot external tools not detected."`: `"Выключено — поддержка внешних инструментов ST-Copilot не обнаружена."`

---

## Two-Step `__ask_user` Confirmation Gate

ST-Copilot executes external tools immediately with no native confirmation dialog, but recognizes `{ __ask_user: true, context, question }` on any tool return (`src/api.js:1821-1830`), skips adding `__ask_user` results to `executedToolFingerprints` (`src/api.js:1817`), prompts the user inline when streaming is enabled, and returns a warning JSON when streaming is disabled (allowing the model to ask the user in normal chat prose and retry on the next turn).

### Gated Operations (5)

| Tool | Action | Confirmation Key |
|---|---|---|
| `storyarc_update_arc` | `delete` | `storyarc_update_arc:delete:<arc.id>` |
| `storyarc_generate_arc` | re-plan (`arc_id` provided) | `storyarc_generate_arc:replan:<arc.id>` |
| `storyarc_manage_character` | `delete` | `storyarc_manage_character:delete:<char.id>` |
| `storyarc_manage_character` | `merge` | `storyarc_manage_character:merge:<keep.id>:<merge.id>` |
| `storyarc_manage_fact` | `delete` | `storyarc_manage_fact:delete:<fact.id>` |

### State Machine

- Module-private `pendingConfirmations = new Map()` storing `key -> expiresAt` (ms epoch) with `CONFIRMATION_TTL_MS = 5 * 60 * 1000` (5 minutes).
- Export `clearPendingConfirmations()` for tests.
- Always validate inputs and resolve canonical target IDs **before** calling `requireConfirmation(key, { context, question, confirmed })` so invalid targets fail immediately with `{ error }` instead of prompting.
- `requireConfirmation(key, { context, question, confirmed })`:
  1. Prune all entries with `expiresAt <= Date.now()`.
  2. Look up `expiresAt = pendingConfirmations.get(key)`.
  3. If `confirmed === true && expiresAt !== undefined && expiresAt > Date.now()`:
     - Delete `key` from `pendingConfirmations` (one-shot consume).
     - Return `null` (caller proceeds).
  4. Otherwise — **even if the model optimistically passed `confirmed: true` on the first call**:
     - Store `pendingConfirmations.set(key, Date.now() + CONFIRMATION_TTL_MS)`.
     - Return `{ __ask_user: true, context, question }`.
- **Spoiler safety in `context`:** Arc delete and re-plan confirmation contexts show title, tier, status, and item counts (open beats, undisclosed secrets, etc.) — never undisclosed secret text, unplayed beat pressures/fulfillments, or hidden clues/triggers. Character delete confirmation names sole-holder restricted facts that will be deleted with the character (matching `GLOSSARY.md`). Fact delete confirmation shows the fact text, status, and holders.

---

## Tool Specifications

Because ST-Copilot serializes each external tool into a single prompt line (`- **name**: description | Params: {...} | Required: ...`), schemas stay compact and avoid duplicating flat parameter lists across actions.

### Read Enhancements (`storyarc_knowledge`)

1. **`summary` section:** Each item in `result.characters` includes `id: character.id ?? null` alongside `name`, `aliases`, `scenesSeen`, `lastSeenAt`.
2. **`characters` / `all` sections (`formatCharacter`):** Preserve existing plain-string `details` and `appearance` maps, and include `lockedDetails: string[]` (only when non-empty) listing every kind in `[...DETAIL_KINDS, ...APPEARANCE_KINDS]` where `isDetailLockedByUser(character, kind)` is `true`.
3. **`facts` / `all` sections (`formatFact`):** Keep `fromSecret: true` for backwards compatibility and include `secret: { arcId: fact.secret.arcId, secretId: fact.secret.secretId }` whenever `fact.secret` is a valid object.

### Tool 1: `storyarc_generate_arc`

- **Label / Icon:** `StoryArc Generate Arc` / `fa-wand-magic-sparkles`
- **Purpose:** Run StoryArc's full LLM planning pipeline (`harvestContext` + `generateArc`) from a user/Copilot discussion summary — either creating a new arc or re-planning an existing active arc.
- **Parameters:**
  - `arc_id` (`string`, optional): Existing active arc ID (exact, prefix, or unique title substring) to re-plan. Omit to create a new arc.
  - `tier` (`string`, optional): `"episode" | "act" | "saga"`. Defaults to `"episode"` on new arcs, or the existing arc's tier on re-plan. Re-plans validate against `replanTiers(arcTier(existing))` (may keep or grow, never shrink).
  - `direction` (`string`, optional on re-plan; required on new): Creative guidance distilled from discussion. Inherits `existing.direction` on re-plan if omitted.
  - `genre` (`string`, optional): Register binding for planning. Inherits `existing.genre` on re-plan if omitted.
  - `themeSeeds` (`string`, optional): Player themes (e.g. `"corruption, political intrigue"`). Inherits `existing.themeSeeds` on re-plan if omitted.
  - `authorAnswers` (`array` of `{ question, answer }`, optional): Binding author answers from discussion. Inherits `existing.authorAnswers` on re-plan if omitted.
  - `useInspiration` (`boolean`, optional, default `false`): Draw creative seeds from an active registered inspiration provider if one exists.
  - `title` (`string`, optional, re-plan only): Optional updated title carried into `mergeReplan`.
  - `premise` (`string`, optional, re-plan only): Explicit premise to store in `applyReplan`; if omitted, uses `merged.proposedPremise || existing.premise`.
  - `chatDepth` (`number`, optional, default `50`, clamped `10..200`): Recent chat depth passed to `harvestContext`.
  - `confirmed` (`boolean`, optional): Required on step 2 after `__ask_user` when re-planning (`arc_id` set).
- **Concurrency:** Module-level `generationInFlight` boolean (`try`/`finally`) rejects overlapping `storyarc_generate_arc` calls with `{ error: 'An arc generation is already in progress.', retryable: true }`.
- **Execution:**
  - **New arc:** Validate non-blank `direction` and valid `tier` → `harvestContext(chatDepth)` → `generateArc(context, direction, {}, { tier, genre, themeSeeds, authorAnswers, useInspiration })` → on error return `{ error, code }` → `await saveArc(result.arc)` → `syncAfterMutation({ arcs: true })` → return `{ ok: true, action: 'created', arc: formatArc(result.arc), spoiler_guardrail: SPOILER_GUARDRAIL }`.
  - **Re-plan:** Resolve active arc → validate `tier` in `replanTiers(arcTier(existing))` → run `requireConfirmation(...)` **before** calling `harvestContext`/`generateArc` → build `reviseCopy = { ...existing, direction, ...(cleanTitle ? { title: cleanTitle } : {}) }` → `harvestContext(chatDepth)` → `generateArc(context, direction, {}, { tier: targetTier, reviseArc: reviseCopy, genre, themeSeeds, authorAnswers, useInspiration })` → `applyReplan(result.arc, chat.length, { premise: chosenPremise, storedRulings: existing.rulings })` → `await replaceArc(existing, applied.arc)` → `syncAfterMutation({ arcs: true })` → return `{ ok: true, action: 'replanned', previousPremise, arc: formatArc(existing), spoiler_guardrail: SPOILER_GUARDRAIL }`.

### Tool 2: `storyarc_create_arc`

- **Label / Icon:** `StoryArc Create Arc` / `fa-plus-circle`
- **Purpose:** Directly create and save a structured arc without running Phase 1/2 LLM generation, with optional Phase 3 `runPlanCheck`.
- **Parameters (`required: ['title', 'premise', 'beats']`):**
  - `title` (`string`, required)
  - `premise` (`string`, required)
  - `beats` (`array`, required, non-empty): `{ id?, pressure?, intention, flexibility?, urgency?, phase?, optional?, unlockAfter? }` (`pressure` required for `act`/`saga`)
  - `tier` (`string`, optional, default `"episode"`): `"episode" | "act" | "saga"`
  - `focus` (`string`, optional, default `"normal"`): `"normal" | "paused" | "background" | "spotlight"` (`"background"` rejected for `"episode"`)
  - `estimatedLength` (`number`, optional; clamped to tier `lengthBand` by `validateArcPlan`)
  - `direction`, `genre`, `themeSeeds`, `escalation` (`string`, optional)
  - `themes`, `worldFacts`, `characters` (`string[]`, optional)
  - `secrets` (`array` of `{ id?, content, revealPhase?, holders? }`, optional)
  - `foreshadowing` (`array` of `{ id?, clue, target? }`, optional)
  - `triggers` (`array` of `{ id?, condition, action, secret? }`, optional)
  - `authorAnswers` (`array` of `{ question, answer }`, optional)
  - `run_plan_check` (`boolean`, optional, default `false`): When `true`, runs exported `runPlanCheck(arc, '', null, '', {}, [], persona)` before saving.
- **Execution:**
  1. Validate `tier` (in `TIER_TABLE`) and `focus` (in `ARC_FOCUS`, rejecting `'background'` for `'episode'`).
  2. Call `validateArcPlan(input, { tier })`; on `!valid`, return `{ error: 'Validation failed', errors: result.errors }`.
  3. Stamp fields `validateArcPlan` omits:
     - `arc.messageStart = chat?.length || 0`
     - `arc.lastFulfilledAt = arc.messageStart`
     - `arc.direction = String(input.direction || '').trim()`
     - `if (cleanGenre) arc.genre = cleanGenre`
     - `if (cleanThemeSeeds) arc.themeSeeds = cleanThemeSeeds`
     - `if (cleanedAnswers.length) arc.authorAnswers = cleanedAnswers`
     - Strip `idInvented` from every entry in `arc.secrets`.
  4. If `input.run_plan_check === true`: build `persona` from `getCharacterCardFieldsLazy().persona` + `getContext().name1` (null when blank), and replace `arc = await runPlanCheck(arc, '', null, '', {}, [], persona)`.
  5. `await saveArc(arc)`.
  6. Apply non-normal initial focus through `clock.js` (`pauseArc`, `spotlightArc`, or `resumeArc(arc.id, 'background')`) so `pausedAt`, `spotlitAt`, and single-spotlight invariants hold.
  7. `syncAfterMutation({ arcs: true })` and return `{ ok: true, action: 'created', planChecked: Boolean(input.run_plan_check), arc: formatArc(getArcById(arc.id) || arc), ...(formatted.hasSpoilers ? { spoiler_guardrail: SPOILER_GUARDRAIL } : {}) }`.

### Tool 3: `storyarc_update_arc`

- **Label / Icon:** `StoryArc Update Arc` / `fa-pen-to-square`
- **Purpose:** Cohesive action-based mutator for an existing arc's lifecycle, focus, metadata, beats, secrets, clues, triggers, and rulings.
- **Compact Schema (`required: ['arc_id', 'action']`):**
  - `arc_id` (`string`, required): Exact ID, unique ID prefix, or unique case-insensitive title substring (rejects ambiguous matches with candidate list).
  - `action` (`string`, required): One of the 28 actions below.
  - `item_id` (`string`, optional): Target beat, secret, clue, trigger, or ruling ID for item-level actions.
  - `data` (`object`, optional): Action-specific payload using StoryArc's exact stored field names (avoids top-level collisions such as trigger `action` vs tool `action`, and keeps `<tool_calls_system>` compact).
  - `confirmed` (`boolean`, optional): Required on step 2 after `__ask_user` for `action: "delete"`.
- **Actions (28):**
  - **Lifecycle & focus (9):**
    - `pause` — active arc only; calls `pauseArc(arc.id)`.
    - `resume` — active arc only; `data.focus` defaults to `'normal'` (`'normal' | 'background'`; rejects `'background'` for `'episode'`); calls `resumeArc(arc.id, focus)`.
    - `spotlight` — active arc only; calls `spotlightArc(arc.id)`.
    - `complete` — `updateArc(arc.id, { status: 'completed', readyToClose: undefined })`.
    - `abandon` — `updateArc(arc.id, { status: 'abandoned', readyToClose: undefined })`.
    - `reactivate` — past arc only (rejects already active); calls `reactivateArc(arc.id)`.
    - `ignore_stall` — calls `ignoreStall(arc.id)`.
    - `show_stall` — calls `showIgnoredStall(arc.id)`.
    - `delete` — **gated via `__ask_user`**; drops any `pendingMarks` for `arc.id`, calls `deleteArc(arc.id)`.
  - **Metadata (1):**
    - `update_meta` — partial update from `data` of `title`, `premise` (checked via `checkTitleAndPremise`), `direction`, `genre`, `themeSeeds`, `tone`, `escalation`, `themes`, `characters`, `worldFacts` (array of non-empty trimmed strings), `estimatedLength` (`> 0`), `authorAnswers`. Rejects empty update or bookkeeping fields (`id`, `status`, `tier`, `focus`, clocks, `beats`, etc.).
  - **Beats (4):**
    - `add_beat` — validates `{ pressure, intention }` with `checkBeatEdit(arcTier(arc), ...)`; unique `id` (defaults to next `beat_N` avoiding `beats` and `episodeBeats`); milestones default `status: 'active'`, `unlockAfter: []`; episodes default `'pending'` (or `'active'` if no active beat exists and `unlockAfter` is empty, `'locked'` if `unlockAfter` has unmet prerequisites); optional `data.index` insertion position; clears `readyToClose: undefined` if an open non-optional beat is added.
    - `update_beat` — by `item_id`; updates `pressure`, `intention`, `flexibility`, `urgency`, `phase`, `optional`, `unlockAfter`; validates via `checkBeatEdit`; milestones keep `unlockAfter: []`; episodes verify `unlockAfter` IDs exist and do not self-reference.
    - `remove_beat` — by `item_id`; refuses when `arc.beats.length <= 1`; runs `removeBeat(arc.beats, item_id)`; applies `arc-manager.js` parity (0 remaining open non-optional beats → episodes set `status: 'completed'`, acts/sagas set `readyToClose: true`; otherwise episodes run `activateFirstPendingBeat` if no beat remains active).
    - `set_beat_status` — by `item_id` and `data.status` (`'pending' | 'active' | 'completed' | 'skipped'`); calls `setBeatStatusByHand(arc.id, item_id, status)`.
  - **Secrets (4):**
    - `add_secret` — non-blank `data.content`, unique `id` (default `secret_N`), `revealPhase` (default `'any'`), `holders` (trimmed strings), `disclosed` (default `false`; sets `disclosedBy: 'user'` when `true`).
    - `update_secret` — by `item_id`; updates `content` (non-blank), `revealPhase`, `holders`.
    - `remove_secret` — by `item_id`; removes secret and clears dangling `trigger.secret = ''` on any trigger pointing at `item_id`.
    - `set_secret_disclosed` — by `item_id`, boolean `data.disclosed`; updates via `togglePlanItem(arc.secrets, item_id, 'disclosed')` when value changes so `disclosedBy: 'user'` is maintained.
  - **Clues / Foreshadowing (4):**
    - `add_clue` — non-blank `data.clue`, `target` (default `''`), unique `id` (default `foreshadow_N`), `planted` (default `false`).
    - `update_clue` — by `item_id`; updates `clue` (non-blank), `target`.
    - `remove_clue` — by `item_id`; calls `dropPendingMark(arc.id, 'foreshadowing', item_id)` then removes from `arc.foreshadowing`.
    - `set_clue_planted` — by `item_id`, boolean `data.planted`; calls `dropPendingMark(arc.id, 'foreshadowing', item_id)` first, then updates via `togglePlanItem` when value changes.
  - **Triggers (4):**
    - `add_trigger` — non-blank `data.condition` and `data.action`, optional `data.secret` (must exist in `arc.secrets` if non-empty), unique `id` (default `trigger_N`), `fired` (default `false`).
    - `update_trigger` — by `item_id`; updates `condition`, `action`, `secret` (validated if non-empty).
    - `remove_trigger` — by `item_id`; calls `dropPendingMark(arc.id, 'triggers', item_id)` then removes from `arc.triggers`.
    - `set_trigger_fired` — by `item_id`, boolean `data.fired`; calls `dropPendingMark(arc.id, 'triggers', item_id)` first, then updates via `togglePlanItem` when value changes.
  - **Rulings (2):**
    - `add_ruling` — non-blank `data.text`, optional trimmed `data.chose`; appends `{ id: 'r_' + uuidv4().slice(0, 8), text, ...(chose ? { chose } : {}), at: -1 }` to `arc.rulings`. Using `at: -1` keeps `ruling.at` a finite number for `formatRulings`/`findNewestOpenRuling` while ensuring `removeRulingsFrom`/`removeRulingsAt` never roll back manual Copilot rulings on chat swipes or deletions.
    - `remove_ruling` — by `item_id`; removes matching ruling from `arc.rulings`.
- Every successful action runs `syncAfterMutation({ arcs: true })` and returns `{ ok: true, action, arc: formatArc(updatedArc) }` (or `{ ok: true, action: 'delete', deletedArcId, deletedTitle }` on `delete`), attaching `spoiler_guardrail: SPOILER_GUARDRAIL` whenever the returned arc has spoilers.

### Tool 4: `storyarc_manage_fact`

- **Label / Icon:** `StoryArc Manage Fact` / `fa-file-pen`
- **Concurrency Guard:** Rejects immediately with `{ error: 'Knowledge tracker is currently running a background update. Please retry in a moment.', retryable: true }` if `isWatcherRunning() || isBatchRunning()`.
- **Parameters (`required: ['action']`):**
  - `action` (`string`, required): `"add" | "update" | "delete"`
  - `fact_id` (`string`, optional; required for `update` and `delete`)
  - `text` (`string`, optional; required for `add`)
  - `public` (`boolean`, optional; default `false` on `add`)
  - `holders` (`array` of `string | { character, how?, toldBy? }`, optional; required and non-empty when `public` is `false` on `add`):
    - Each element resolves `character` (and optional `toldBy`) via `findCharacterByRef(ledger, ref)` (exact ID, case-insensitive name, or alias). Unresolved references return an error naming the unknown reference(s) rather than silently dropping them.
    - `how` defaults to `'user'` (`HOLDER_HOW.user`); validated against `Object.values(HOLDER_HOW)`.
    - Manual/added holder entries carry `at: null` so watcher rollbacks and rejected-span take-outs preserve them.
  - `secret` (`{ arcId, secretId } | null`, optional): Links fact to a plan secret (`null` on `update` unlinks). If `arcId` matches a stored arc (exact/prefix), stores the canonical `arc.id`.
  - `confirmed` (`boolean`, optional): Required on step 2 after `__ask_user` for `action: "delete"`.
- **Execution:** Calls `ensureChatState()`, `migrateKnowledgeLedger(ledger)`, runs `addFact` / `updateFact` / `deleteFact` from `lib/knowledge/ledger-ops.js`, `await saveMetadata()`, `syncAfterMutation({ knowledge: true })`, returns `{ ok: true, action, fact: formatFact(...) }` (or `{ ok: true, action: 'delete', deletedFactId }` on `delete`).

### Tool 5: `storyarc_manage_character`

- **Label / Icon:** `StoryArc Manage Character` / `fa-user-pen`
- **Concurrency Guard:** Same `isWatcherRunning() || isBatchRunning()` retryable error guard as `storyarc_manage_fact`.
- **Parameters (`required: ['action']`):**
  - `action` (`string`, required): `"add" | "update" | "merge" | "delete"`
  - `character` (`string`, optional; required for `update`, `delete`, and `merge` as the duplicate record being absorbed): ID, name, or alias resolved via `findCharacterByRef`.
  - `keep_character` (`string`, optional; required for `merge` as the record that stays): ID, name, or alias resolved via `findCharacterByRef`.
  - `name` (`string`, optional; required for `add`, optional rename on `update`)
  - `aliases` (`string[]`, optional)
  - `voiceAnchor` (`string | null`, optional; `""` or `null` clears)
  - `details` (`object`, optional): keys from `DETAIL_KINDS` (`gender`, `age`, `role`, `relation`, `status`). Non-empty values set and lock with `{ value, at: null, by: 'user' }`; `""` or `null` clears the kind. `status` validated against `DETAIL_STATUS_VALUES` (`'alive' | 'dead'`). `relation` accepts a string or `{ kind, of }` (resolving `of` via `findCharacterByRef`, rejecting unknown or self-reference). Unknown keys return a validation error.
  - `appearance` (`object`, optional): keys from `APPEARANCE_KINDS` (`ethnicity`, `skin`, `hair`, `eyes`, `build`, `features`). Non-empty values set and lock with `by: 'user'`; `""` or `null` clears. Unknown keys return a validation error.
  - `unlock` (`string[]`, optional): kind names in `[...DETAIL_KINDS, ...APPEARANCE_KINDS]` to unlock — strips `by: 'user'` from the latest history entry so automatic memory batch updates can refine/change it again while keeping the current value across rollbacks.
  - `confirmed` (`boolean`, optional): Required on step 2 after `__ask_user` for `action: "merge"` and `action: "delete"`.
- **Execution:** Calls `ensureChatState()`, `migrateKnowledgeLedger(ledger)`, runs `addCharacter` / `updateCharacter` / `mergeCharacters` / `deleteCharacter` from `lib/knowledge/ledger-ops.js` (applying `Object.assign(ledger, result.ledger)` for copy-returning `mergeCharacters`/`deleteCharacter`), `await saveMetadata()`, `syncAfterMutation({ knowledge: true })`, and returns `{ ok: true, action, character: formatCharacter(ledger, char) }` (or `{ ok: true, action: 'delete', deletedCharacterId, deletedName, droppedFactCount }` on `delete`).

---

## Pure Ledger Helpers & Popup Refresh Hooks

### `lib/knowledge/ledger-ops.js`

Add the following exported pure helpers (plain English error strings, mutating `ledger` in place to match `ensureCharacterRecord`/`migrateKnowledgeLedger`, except `soleHolderFacts` which is read-only):

1. `addCharacter(ledger, { name, aliases?, voiceAnchor?, details? })` → `{ character } | { error }`
   - Rejects blank `name` (`'Name cannot be empty.'`) or duplicate folded `name` (`'"<name>" is already in the cast.'`).
   - Creates `{ id: uuidv4(), name, aliases: [], scenesSeen: 0 }`, pushes to `ledger.characters`, and applies optional `aliases`, `voiceAnchor`, and `details` via `updateCharacter`.
2. `updateCharacter(ledger, characterId, { name?, aliases?, voiceAnchor?, details?, unlockDetails? })` → `{ character } | { error }`
   - Finds character by `characterId` (`'Character not found.'`).
   - Validates non-blank `name` when provided.
   - Deduplicates `aliases` case-insensitively against `character.name` and each other.
   - Sets or deletes `voiceAnchor` when `'voiceAnchor' in edits`.
   - For each kind in `[...DETAIL_KINDS, ...APPEARANCE_KINDS]` present in `edits.details`:
     - `""` or `null` deletes `character.details[kind]`.
     - Otherwise, preserves existing structured `{ kind, of }` relations when unchanged (matching existing `saveCharacterEdits` behavior) and appends `{ value, at: null, by: 'user' }` when changed or when explicitly locking an unlocked entry.
   - For each kind in `edits.unlockDetails || []`: if `character.details?.[kind]?.at(-1)?.by === 'user'`, deletes the `by` property on that top entry (leaving `{ value, at: null }`).
3. `addFact(ledger, { text, public: isPublic = false, holders = [], secret = null })` → `{ fact } | { error }`
   - Validates non-blank `text` (`'Fact text cannot be empty.'`).
   - Normalizes and deduplicates `holders` against `ledger.characters` and `HOLDER_HOW`; requires ≥1 valid holder when `!isPublic` (`'Pick at least one character who knows this fact.'`).
   - Generates unique 8-char ID via `uuidv4().slice(0, 8)`.
   - Attaches `secret: { arcId, secretId }` when provided.
4. `updateFact(ledger, factId, { text?, public?, holders?, secret? })` → `{ fact } | { error }`
   - Finds fact (`'Fact not found.'`).
   - Updates provided fields; preserves existing holder entries (`at`, `messageId`, `how`, `toldBy`) when caller retains a `characterId` without overriding `how`/`toldBy`.
   - Rejects saving a non-public fact with 0 holders.
   - Updates or deletes `fact.secret` when `'secret' in edits`.
5. `deleteFact(ledger, factId)` → `boolean`
6. `soleHolderFacts(ledger, characterId)` → `object[]`
   - Returns all non-public facts whose sole holder is `characterId` (used to build the delete-character confirmation context).

### `lib/ui/knowledge-popup.js`

- Keep exported `saveCharacterEdits`, `addManualCharacter`, `addManualFact`, `editManualFact`, `deleteFact` delegating to `ledger-ops.js` and translating errors via `translateLedgerError` so all existing error keys in `i18n/ru-ru.json` stay used (zero orphaned keys in `tests/test-ui-i18n.js`).
- Export `refreshKnowledgePopupIfOpen()`:
  - Guard with `if (!session || typeof document === 'undefined') return;`.
  - Clear stale `session.selectedCharId` / `session.editingFactId` if the referenced record no longer exists in `getKnowledgeLedger()`.
  - Call `rerender()`.

### `lib/ui/arc-manager.js`

- Export `refreshArcManagerIfOpen()`:
  - Guard with `if (!session || typeof document === 'undefined') return;`.
  - Get `root = managerRoot()`; if `!root`, return.
  - Call `hideTip()`.
  - Prune deleted arc IDs from `session.expanded`, `session.revealed`, `session.seedsShown`.
  - Reconcile `session.activeOrder`: drop IDs no longer active, and insert newly active arc IDs using `sortActiveArcs`.
  - Rebuild `#am-active` (`buildActiveTable(...)`), `#am-past-wrap` (`buildPastTable(...)`), and call `refreshFrame()`.
  - Existing `createUndoStack` snapshot checks automatically detect external mutations and refuse stale undo safely.

### Post-Mutation Synchronization (`lib/core/st-copilot.js`)

```js
let uiSyncHooks = { onArcsChanged: null, onKnowledgeChanged: null };

export function setStCopilotUiSync(hooks = {}) {
    uiSyncHooks = {
        onArcsChanged: typeof hooks.onArcsChanged === 'function' ? hooks.onArcsChanged : null,
        onKnowledgeChanged: typeof hooks.onKnowledgeChanged === 'function' ? hooks.onKnowledgeChanged : null,
    };
}

function refreshExtensionPrompts() {
    for (const prompt of listStoryArcPrompts()) {
        setExtensionPrompt(prompt.key, prompt.text, prompt.position, prompt.depth, false, prompt.role);
    }
}

function syncAfterMutation({ arcs = false, knowledge = false } = {}) {
    refreshExtensionPrompts();
    if (arcs) uiSyncHooks.onArcsChanged?.();
    if (knowledge) uiSyncHooks.onKnowledgeChanged?.();
}
```

---

## Parallel Implementation Plan (3 Non-Overlapping Worker Slices)

Every file belongs to **exactly one** worker. Exact exported names and signatures above are the shared contract across slices.

| Worker | Owned Files | Scope |
|---|---|---|
| **Worker 1 (`foundations`)** | `lib/core/constants.js`<br>`lib/core/settings.js`<br>`lib/planning/generator.js`<br>`lib/knowledge/ledger-ops.js`<br>`tests/test-core.js`<br>`tests/test-ledger-ops.js` (new) | Add `defaultSettings.integrateStCopilot = true`; normalize in `loadSettings()` & export `isStCopilotIntegrationEnabled()`; export `runPlanCheck` & fix its JSDoc; implement `addCharacter`, `updateCharacter`, `addFact`, `updateFact`, `deleteFact`, `soleHolderFacts` in `ledger-ops.js`; add unit tests. |
| **Worker 2 (`copilot-tools`)** | `lib/core/st-copilot.js`<br>`tests/test-st-copilot.js` | Read enhancements to `storyarc_knowledge`; `isStCopilotDetected`, `setStCopilotUiSync`, `clearPendingConfirmations`, `syncStCopilotTools` default gating; `__ask_user` confirmation gate; concurrency guard; prompt + UI sync; implement `storyarc_generate_arc`, `storyarc_create_arc`, `storyarc_update_arc`, `storyarc_manage_fact`, `storyarc_manage_character`; full unit test suite. |
| **Worker 3 (`ui-wiring`)** | `lib/ui/settings-panel.js`<br>`lib/ui/arc-manager.js`<br>`lib/ui/knowledge-popup.js`<br>`index.js`<br>`i18n/ru-ru.json`<br>`tests/test-ui-settings-panel.js`<br>`tests/test-cast-facts-popup.js`<br>`tests/test-arc-manager.js` | Add ST-Copilot Integration settings drawer section + `updateStCopilotStatus()` + event bindings; export `refreshArcManagerIfOpen()` and `refreshKnowledgePopupIfOpen()`; delegate `knowledge-popup.js` pure helpers to `ledger-ops.js`; wire `index.js` (`setStCopilotUiSync`, `syncStCopilotTools`, `APP_READY`, `CHAT_CHANGED`); add `ru-ru.json` translations; update settings-panel & popup tests. |

**Recommended execution order:** Land Worker 1 first (small, zero upstream dependencies), then run Workers 2 and 3 in parallel so both can execute `bash tests/run.sh` locally against Worker 1's exports before handoff (or run all 3 in parallel in isolated workspaces and run a combined `bash tests/run.sh` integration gate after merge).

---

## Testing & Verification Plan

### Unit Tests (`bash tests/run.sh`)

1. **`tests/test-core.js`**:
   - `defaultSettings.integrateStCopilot === true`.
   - `loadSettings()` fills missing or non-boolean `integrateStCopilot` with `true`, preserves explicit `false`.
   - `isStCopilotIntegrationEnabled()` returns `true` by default / when unset, `false` when explicitly `false`.
2. **`tests/test-ledger-ops.js`**:
   - `addCharacter` (validation, duplicate folded-name rejection, optional aliases/voiceAnchor/details).
   - `updateCharacter` (rename, alias dedupe, voiceAnchor set/clear, detail & appearance `by: 'user'` lock, explicit `""`/`null` clear, structured `{ kind, of }` relation preservation, `unlockDetails` stripping `by: 'user'` while preserving value and `at: null`).
   - `addFact` / `updateFact` / `deleteFact` (restricted vs `public: true`, `how`/`toldBy`, `secret: { arcId, secretId }` set/unlink, preserving existing holder `at`/`messageId` on update, rejecting restricted fact with 0 holders).
   - `soleHolderFacts` (returns only restricted facts held exclusively by the character; ignores public facts and shared facts).
3. **`tests/test-st-copilot.js`**:
   - **Registration & gating:** All 7 tool names registered idempotently; `isEnabled()` tracks `integrateStCopilot`; `syncStCopilotTools(false)` removes only StoryArc tools; `isStCopilotDetected()` reflects `globalThis.__stCopilotExternalToolsSupported`.
   - **Read enhancements:** `storyarc_knowledge` `summary` includes `id`, `characters` includes `lockedDetails`, `facts` includes `secret: { arcId, secretId }` alongside `fromSecret: true`.
   - **`__ask_user` confirmation gate:** All 5 gated actions return `{ __ask_user: true, context, question }` on first call even when `confirmed: true` is optimistically passed; second call with `confirmed: true` consumes the entry and executes; third call with `confirmed: true` re-prompts; expired TTL (>5 min) re-prompts; invalid target IDs fail immediately with `{ error }` without prompting; confirmation contexts contain no undisclosed secret text.
   - **`storyarc_generate_arc`:** New arc via mocked `ConnectionManagerRequestService` (verifies `harvestContext`, `generateArc`, `saveArc`, prompt refresh, UI hook); re-plan flow (confirmation gate before LLM call, `replanTiers` no-shrink enforcement, `applyReplan` + `replaceArc`, `replannedAt` & ruling `answeredAt` stamped); concurrent generation rejected as retryable.
   - **`storyarc_create_arc`:** Direct structured creation with `validateArcPlan`, `idInvented` stripped, `messageStart`/`lastFulfilledAt`/`direction`/`genre`/`themeSeeds`/`authorAnswers` stamped, initial `focus` applied via `clock.js` (`background` rejected for `episode`), `run_plan_check: true` invokes Phase 3 plan check.
   - **`storyarc_update_arc`:** Ambiguous `arc_id` rejected; all 28 actions verified (focus/clock shifts, episode `background` rejected, `complete`/`abandon`/`reactivate`, `ignore_stall`/`show_stall`, `delete` + `pendingMarks` cleanup, `update_meta` validation, beat add/update/remove/status + single-beat guard + last-beat completion/readyToClose parity, secret add/update/remove/disclosed + `disclosedBy: 'user'` + dangling trigger gate cleanup, clue & trigger add/update/remove/toggle + `dropPendingMark`, ruling add with `at: -1` & remove).
   - **`storyarc_manage_fact` & `storyarc_manage_character`:** Full CRUD, holder resolution by ID/name/alias, unresolved holder error, `details`/`appearance`/`unlock`/`relation` validation, merge/delete confirmation & `Object.assign` ledger update, concurrency guard (`isWatcherRunning()` / `isBatchRunning()` returns `{ error, retryable: true }`).
   - **Post-mutation sync:** Every write tool refreshes all 3 ST prompts (`extensionPromptCalls` covers `story_arc_plan`, `story_arc_knowledge`, `story_arc_signals`) and invokes the matching `setStCopilotUiSync` callback.
4. **`tests/test-ui-settings-panel.js`**:
   - Update exact sorted bindings list with `change #story-arc-integrate-st-copilot` and `click #story-arc-settings .inline-drawer-toggle`.
   - Test `renderSettingsPanel()` includes `#story-arc-integrate-st-copilot` checked by default and unchecked when `integrateStCopilot: false`.
   - Test `updateStCopilotStatus()` across all 4 `(enabled, detected)` states.
5. **`tests/test-ui-i18n.js` & `tests/test-cast-facts-popup.js` & `tests/test-arc-manager.js`**:
   - Full `tests/test-ui-i18n.js` 1:1 key parity and placeholder parity pass.
   - `tests/test-cast-facts-popup.js` verifies delegated wrappers stay green and `refreshKnowledgePopupIfOpen()` is a safe no-op without DOM/open session.
   - `tests/test-arc-manager.js` verifies `refreshArcManagerIfOpen()` is a safe no-op without DOM/open session.

### Live SillyTavern Verification

1. Reload SillyTavern (StoryArc is symlinked directly into ST's third-party extensions directory).
2. Open the Story Arc settings drawer → confirm the **ST-Copilot integration** group renders with the checkbox checked and status `"Active — ST-Copilot external tools detected."` (when ST-Copilot is loaded); toggle off and back on and verify `globalThis.stCopilotExternalTools` updates in DevTools console.
3. In ST-Copilot chat, verify all 7 `storyarc_*` tools appear in active external tools and execute end-to-end:
   - Read arcs & knowledge (`storyarc_arcs`, `storyarc_knowledge`) and verify `id`, `lockedDetails`, and `secret` fields.
   - Create a structured arc (`storyarc_create_arc`), update a beat and focus (`storyarc_update_arc`), and confirm the drawer progress row, open Arc Manager, and "What the narrator gets" update immediately.
   - Add/update a character and restricted fact (`storyarc_manage_character`, `storyarc_manage_fact`) and confirm an open Cast & Facts popup updates live.
   - Trigger a gated destructive action (e.g. `storyarc_update_arc` `delete` or `storyarc_manage_fact` `delete`) → confirm ST-Copilot renders the inline `__ask_user` prompt first, and completes only after user confirmation.
4. Run `bash tests/smoke.sh` against the live ST instance.

---

## Out of Scope

- Changes to ST-Copilot's core source code or Rollup bundle (`ST-Copilot` already supports `globalThis.stCopilotExternalTools` and `{ __ask_user: true }`).
- Exposing per-tool enable/disable switches in StoryArc settings (one `integrateStCopilot` toggle matches Whilom).
- Adding external edits to the Arc Manager's in-memory undo stack (existing snapshot comparison refuses stale undo cleanly).
- Mutating chat messages, rejected spans, or triggering Process A/B background extraction from ST-Copilot tools.
