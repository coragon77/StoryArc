# External Creative-Seeds Provider Hook & Secondary Wizard Generate Button

## Problem Statement

When planning a new arc or re-planning an active arc in Story Arc, the LLM relies solely on the harvested chat context, lorebook, and the player's direction. Over many arcs—or when the player wants an unexpected turn without scripting it themselves—the model tends to reach for predictable tropes, generic villain motives, and familiar plot structures. Players who use external creative oracles, random tables, or prompt-seed extensions have no built-in way to feed structured creative inspiration into Story Arc's planning step while keeping Story Arc's core extension lean and self-contained, and still want to generate plain arcs without external seeds whenever they choose.

## Solution

Expose a lightweight, generic, load-order-independent **creative-seeds provider hook** in Story Arc so any companion SillyTavern extension can register an inspiration source without Story Arc knowing anything about that extension.

When at least one provider is registered:
1. Story Arc's planning wizard adds a second action button alongside the standard **Generate** / **Plan the arc** button (labeled dynamically from the provider's display name, e.g., **Generate with \<Provider\>** / **Plan with \<Provider\>**), so the player chooses per run whether to plan with external creative seeds or run plain Story Arc.
2. When the player chooses the seeded path, Story Arc invokes the registered provider right before Phase 2 (outline generation)—never during Phase 1 (story analysis) and never during the Questions step—passing the story analysis, direction, genre, themes, tier, author's answers, cast, re-plan status, generation profile id, and abort signal.
3. Story Arc injects the returned seeds into the outline prompt under a dedicated `{{CREATIVE_SEEDS_BLOCK}}` section instructing the planner to keep Story Arc's binding rules supreme, use the seeds that sharpen the arc's plot thread and cast, drop any seed that conflicts with canon or forces a foreign plot thread, and **translate mismatched setting trappings** (era, technology, magic rules, institutions, titles, vocabulary) into the story's setting and genre while preserving each seed's underlying dramatic tension, irony, or motive.
4. When no provider is registered—or when the player clicks the standard **Generate** / **Plan the arc** button—Story Arc's UI and prompts remain byte-identical to today.

## User Stories

1. As a Story Arc user with no external inspiration extension installed, I want Story Arc's wizard UI and outline prompt to remain completely unchanged and byte-identical, so that the generic hook adds zero visual clutter or prompt churn.
2. As a companion extension author, I want to register and unregister a creative-seeds provider on a shared global registry without depending on SillyTavern extension load order, so that my extension works whether it loads before or after Story Arc.
3. As a companion extension author, I want registration to store only a lightweight descriptor and async callback, so that my extension keeps zero data loaded at browser boot until Story Arc actually plans an arc.
4. As a Story Arc player with an active creative-seeds provider, I want the wizard's Direction step to show both **Generate** and **Generate with \<Provider\>**, so that I can decide on every arc whether to draw external creative seeds or plan normally.
5. As a Story Arc player with an active creative-seeds provider, I want both generation buttons on the Direction step to stay disabled until story context harvesting completes, so that I cannot launch planning on missing context.
6. As a Story Arc player who clicked **Generate with \<Provider\>** and received clarifying questions, I want the Questions step to remember my choice (highlighting **Plan with \<Provider\>** as primary) while still offering **Plan the arc**, so that I can continue seamlessly or switch modes after seeing the questions.
7. As a Story Arc player who clicked plain **Generate** and received clarifying questions, I want **Plan the arc** highlighted as primary while **Plan with \<Provider\>** remains available, so that plain planning stays one click away and switching is still possible.
8. As a Story Arc player on the Review step, I want **Regenerate** to preserve whether I planned with or without the creative-seeds provider, and to draw fresh creative seeds on each seeded regeneration, so that regenerating explores genuinely new angles rather than repeating stale seeds.
9. As a Story Arc player, I want creative seeds never to be injected into Phase 1 (story analysis), so that the diagnosis of what already happened in the story remains purely factual.
10. As a Story Arc player, I want creative seeds never to be shown or injected during the Questions step, so that secret twists and complications remain hidden behind **Reveal plan**.
11. As a Story Arc player, I want the wizard's step log to show a concise non-spoiler status line while creative seeds are drawn (e.g., "Drawing creative seeds…" → "Creative seeds drawn"), so that I can see progress without spoiling the rolled material.
12. As a Story Arc player, I want creative seeds to be subordinate to my direction, genre, author's answers, cast names, single-plot-thread focus, and player-character agency rules, so that random inspiration never overrides my explicit intent or breaks Story Arc's invariants.
13. As a Story Arc player running a non-fantasy setting (such as urban fantasy, sci-fi, Victorian noir, or contemporary drama), I want the planner to translate any mismatched surface trappings from a seed into my story's setting and genre while keeping the seed's dramatic tension, flaw, or irony, so that seeds fit seamlessly without tonal jarring.
14. As a Story Arc player, I want the planner to freely drop any individual seed that conflicts with established canon or would drag in a foreign plot thread, while genuinely weaving in the seeds that fit, so that arcs feel richer without becoming contrived or crowded.
15. As a Story Arc player, I want rolled name candidates provided inside creative seeds to be used only for new characters and checked against the established cast, so that Story Arc never duplicates existing character names.
16. As a Story Arc player, I want the Phase 3 plan check to run over seeded arcs identically to plain arcs, so that give-aways, staged pressures, weak fulfillment bars, and ungated triggers are still caught before play.
17. As a Story Arc player, I want cancelling, pressing Back, or closing the wizard while creative seeds are being drawn to immediately abort the provider's in-flight request via `AbortSignal`, so that abandoned runs stop cleanly and never write stale output.
18. As a Story Arc player, I want Story Arc to fail open if the registered provider throws an error or returns empty seeds—logging a warning and continuing Phase 2 normally—so that a broken companion extension never blocks arc planning.
19. As a Story Arc player re-planning an active arc, I want the provider to receive whether this run is a re-plan along with the current premise, so that it can supply lighter complication/twist seeds suited to an already-running arc rather than starting from scratch.
20. As a Story Arc player who inspects or customizes built-in prompts in the Prompts popup, I want `{{CREATIVE_SEEDS_BLOCK}}` to be tracked by Story Arc's existing placeholder check and hash detection, so that customized outline prompts warn cleanly if the new placeholder is missing.

## Implementation Decisions

- **Load-order-independent global registry:** Use a single shared `Map` on `globalThis.storyArcInspirationProviders` (lazily initialized on access by either Story Arc or any companion extension), keyed by non-empty string `id`. Provide thin helper functions inside Story Arc's planning module to read active providers, resolve the active provider (deterministic: first registered valid provider, or a requested `providerId`), and register/unregister in tests.
- **Provider contract:** Each registered provider entry is a plain object:
  - `id` (non-empty string, unique registry key)
  - `label` (short display string shown on the secondary wizard button, escaped with `escapeHtml`)
  - `generateSeeds(request)` (async function returning `Promise<{ text: string, count?: number } | null>`)
  - `request` passed by Story Arc contains:
    - `analysis` (Phase 1 story-state string)
    - `userDirection` (trimmed player direction string)
    - `genre` (trimmed genre string)
    - `themeSeeds` (trimmed player themes string)
    - `tier` (`'episode' | 'act' | 'saga'`)
    - `authorAnswers` (answered `{ question, answer }[]` pairs)
    - `cast` (harvested cast array)
    - `isReplan` (boolean)
    - `currentPremise` (string, non-empty on re-plan)
    - `generationProfileId` (Story Arc's configured `defaultConnectionProfile` or `null`, so a provider without its own profile can reuse it)
    - `signal` (`AbortSignal` from the active wizard/generator run)
    - `onProgress` (`(phase, message) => void`)
- **Zero companion-specific coupling:** Story Arc contains zero references to any specific third-party extension name, book, or data format. All UI text uses `provider.label` dynamically and generic terminology ("creative seeds").
- **Phase 2 prompt integration:** Add `{{CREATIVE_SEEDS_BLOCK}}` to the outline template right after `{{ARC_DIRECTIVES}}` and before `{{ARC_SO_FAR}}`. Build it via an exported pure formatter `formatCreativeSeedsBlock(seedsText)` returning `''` when `seedsText` is blank so unseeded runs remain byte-identical. The block states:
  1. Binding hierarchy: `GENRE`, `USER_DIRECTION`, `AUTHOR'S ANSWERS`, `CAST`, `ONE PLOT THREAD`, and `PLAN THE WORLD, NOT THE PLAYER CHARACTER` always outrank these seeds.
  2. Selective fit: use seeds that sharpen beats, pressures, secrets, clues, triggers, NPC motives/flaws, or new characters; freely drop any seed that conflicts with canon or drags in another plot thread.
  3. Setting & genre transposition: adapt every used seed's surface details (era, technology, magic/mundane rules, institutions, titles, vocabulary, social register) into the story's setting and genre while preserving its underlying dramatic hook, irony, or tension.
  4. Never mention seeds, tables, prompts, or oracles in the generated arc, and obey all Story Arc formatting rules (unstaged pressures ≤25 words, active-agenda secrets, cast-safe naming).
- **Generator invocation & fail-open behavior:** `generateArc()` accepts `options.useInspiration` (boolean, default `false`) and optional `options.inspirationProviderId` (string). Only when `useInspiration` is true and a matching provider exists does `generateArc()` call `onProgress('seeds', 'Drawing creative seeds...')` and await `provider.generateSeeds(...)` right before Phase 2. If `signal?.aborted` or `isCancelled()`, return `{ arc: null, error: 'Cancelled', code: 'cancelled' }` immediately. If the provider throws (while not aborted) or returns blank text, log a warning via `console.warn`, report a non-fatal retry/notice progress message, and proceed to Phase 2 with `''` seeds. Because `runPhase2` re-uses the same resolved `creativeSeeds` on a JSON-parse retry within the same run, a parse retry doesn't re-roll mid-attempt, whereas a user **Regenerate** calls `generateArc()` fresh and draws new seeds.
- **Wizard controls & step log:**
  - `wizardState` tracks `useInspiration` (boolean, default `false`).
  - `buildDirectionControls(contextReady, provider)` renders the single `Generate` button when `provider` is null, and `[Generate]` + `[Generate with <label>]` (primary) when present.
  - `buildQuestionsControls(provider, useInspiration)` renders `[Back]` + `[Plan the arc]` when `provider` is null, and `[Back]` + `[Plan the arc]` + `[Plan with <label>]` when present, applying the primary class to whichever button matches `useInspiration`.
  - `buildReviewControls(reviseArc, provider, useInspiration)` keeps the single `Regenerate` button (preserving `useInspiration`; button tooltip/label clarifies when regenerating with the provider).
  - `STEP_LOG_TEXTS` adds a `seeds` entry (`Drawing creative seeds…` / `Creative seeds drawn` / `Creative seeds skipped`).
  - Prompt edits (`describePrompts` / `checkPromptPlaceholders`) automatically track `{{CREATIVE_SEEDS_BLOCK}}` via the built-in outline template.
- **Documentation accretion:** Update Story Arc's architecture doc to record the creative-seeds provider hook and wizard flow, and refresh the local knowledge graph after code changes.

## Testing Decisions

- **Good test principles:** Test observable external behavior (sent prompt text, provider request payload, fail-open behavior, rendered wizard controls, click routing, regeneration behavior, cancellation) rather than private helper internals. Assert concrete expected substrings and payloads directly.
- **Two highest existing seams (no new test seams required):**
  1. **`generateArc()` seam** (extending existing generator test suite using the existing `ConnectionManagerRequestService` mock and `globalThis.storyArcInspirationProviders`): verifies provider skipped when `useInspiration` is false or no provider is registered (byte-identical prompt), provider called only before Phase 2 with full request context (including `isReplan` & `currentPremise`), `{{CREATIVE_SEEDS_BLOCK}}` injected with rule-hierarchy & setting-translation text, `AbortSignal` cancellation, fail-open on provider error or empty return, and Phase 3 plan check running over the seeded arc. Existing prompt-edits tests verify `{{CREATIVE_SEEDS_BLOCK}}` placeholder detection.
  2. **`showWizard()` seam** (extending existing fake-jQuery wizard test suite): verifies unchanged controls without a registered provider; presence of both `Generate` and `Generate with <label>` when a provider is registered; plain `Generate` bypassing the provider; `Generate with <label>` propagating `useInspiration: true` through Questions and Review; switching mode at Questions; and `Regenerate` invoking the provider fresh when seeded (or skipping it when plain).

## Out of Scope

- Any companion-specific code, data, prompt templates, or branding inside Story Arc.
- Multi-provider selection UI (if multiple providers register in the future, a selector can be added later; v1 uses the first registered provider or an explicit `inspirationProviderId`).
- Exposing rolled seeds in the wizard UI before or after generation (plans remain secret behind **Reveal plan**; the filled Phase 2 prompt remains inspectable in the Prompts popup's Last Sent view).
- Persisting raw creative seeds on stored arc objects or injecting them into the narrator's prompt pipeline.

## Further Notes

- Respects ADR-0003 (re-plan keeps the situation, replaces the road), ADR-0004 (genre binds register; themes colour only; neither reaches the narrator), ADR-0006 (plan check guards against give-aways and weak fulfillments), ADR-0009 (plans state situation, never how to narrate), and ADR-0011 (one plot thread per arc).
