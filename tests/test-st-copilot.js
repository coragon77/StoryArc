import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
    chat,
    chat_metadata,
    characters,
    extension_settings,
    extensionPromptCalls,
    mockContextFields,
    setMockThisChid,
    ConnectionManagerRequestService,
} from './mocks/st-mocks.js';
import { MODULE_NAME } from '../lib/core/constants.js';
import {
    SPOILER_GUARDRAIL,
    clearPendingConfirmations,
    executeStoryArcArcs,
    executeStoryArcCreateArc,
    executeStoryArcGenerateArc,
    executeStoryArcKnowledge,
    executeStoryArcManageCharacter,
    executeStoryArcManageFact,
    executeStoryArcUpdateArc,
    isStCopilotDetected,
    setStCopilotUiSync,
    syncStCopilotTools,
} from '../lib/core/st-copilot.js';
import { watchAfterReply } from '../lib/knowledge/reply-watcher.js';
import { runMemoryBatch } from '../lib/knowledge/memory-batch.js';

const originalSendRequest = ConnectionManagerRequestService.sendRequest;
const originalFetch = globalThis.fetch;

function stubTemplateFetch() {
    globalThis.fetch = async (url) => {
        const href = String(url);
        if (href.endsWith('analyze-context.txt')) return new Response('ANALYZE');
        if (href.endsWith('generate-arc.txt')) return new Response('OUTLINE: {{PHASE1_ANALYSIS}} {{USER_DIRECTION}} {{ARC_SO_FAR}}');
        if (href.endsWith('check-plan.txt')) return new Response('CHECK: {{PLAYER_CHARACTER}} {{TRIGGERS}}');
        if (href.endsWith('watch-reply.txt')) return new Response('WATCH');
        if (href.endsWith('update-memory.txt')) return new Response('MEMORY');
        throw new Error(`Unexpected fetch in test: ${href}`);
    };
}

function resetState() {
    chat.length = 0;
    characters.length = 0;
    setMockThisChid(null);
    delete chat_metadata.story_arc;
    delete extension_settings[MODULE_NAME];
    for (const key of Object.keys(mockContextFields)) delete mockContextFields[key];
    extensionPromptCalls.length = 0;
    delete globalThis.stCopilotExternalTools;
    delete globalThis.__stCopilotExternalToolsSupported;
    clearPendingConfirmations();
    setStCopilotUiSync();
    ConnectionManagerRequestService.sendRequest = originalSendRequest;
    globalThis.fetch = originalFetch;
}

function streamText(text) {
    return () => (async function* () { yield { text }; })();
}

function createDeferred() {
    let resolve;
    const promise = new Promise(res => { resolve = res; });
    return { promise, resolve };
}

function assertPromptsRefreshed() {
    const keys = extensionPromptCalls.map(call => call[0]);
    assert.ok(keys.includes('story_arc_plan'), 'expected story_arc_plan prompt refresh');
    assert.ok(keys.includes('story_arc_knowledge'), 'expected story_arc_knowledge prompt refresh');
    assert.ok(keys.includes('story_arc_signals'), 'expected story_arc_signals prompt refresh');
}

function sampleEpisodeArc(overrides = {}) {
    return {
        id: 'arc-ep-1234',
        title: 'Lantern Watch',
        status: 'active',
        tier: 'episode',
        focus: 'normal',
        messageStart: 0,
        lastFulfilledAt: 0,
        pausedAt: null,
        estimatedLength: 14,
        direction: 'Keep tension tight.',
        premise: 'Someone swapped the harbor beacon.',
        worldFacts: ['The watch rotates at dusk.'],
        themes: ['duty'],
        characters: ['Mira Vance'],
        beats: [
            {
                id: 'b1',
                status: 'active',
                phase: 'setup',
                pressure: 'Flickering beacon confuses approaching ships',
                intention: 'Mira inspects the lamp room and finds tampered oil.',
                flexibility: '',
                urgency: 'when-ready',
                unlockAfter: [],
                optional: false,
            },
            {
                id: 'b2',
                status: 'pending',
                phase: 'climax',
                pressure: 'A cutter runs straight for the reef',
                intention: 'The crew relights the real beacon before impact.',
                flexibility: '',
                urgency: 'soon',
                unlockAfter: ['b1'],
                optional: false,
            },
        ],
        secrets: [
            { id: 'sec_1', content: 'TOP_SECRET_SABOTEUR_IDENTITY', revealPhase: 'climax', holders: ['Harbor Master'], disclosed: false },
            { id: 'sec_2', content: 'Oil barrels are stored beneath Pier Two.', revealPhase: 'setup', holders: ['Mira'], disclosed: true },
        ],
        foreshadowing: [
            { id: 'cl_1', clue: 'HIDDEN_CLUE_SOOT_ON_SLEEVE', target: 'sec_1', planted: false },
            { id: 'cl_2', clue: 'A cracked glass lens.', target: 'b1', planted: true },
        ],
        triggers: [
            { id: 'tr_1', condition: 'HIDDEN_TRIGGER_WHEN_NAMES_CLERK', action: 'Clerk flees.', secret: 'sec_1', fired: false },
            { id: 'tr_2', condition: 'Watch bell rings.', action: 'Guards muster.', secret: '', fired: true },
        ],
        rulings: [],
        ...overrides,
    };
}

function sampleLedger() {
    return {
        lastUpdatedAt: 24,
        updateLog: [{ kind: 'update', from: 20, to: 24 }],
        reviewedMarks: ['u1:holder:f1:c1'],
        retractedFacts: [{ at: 18, fact: 'The bridge was closed.' }],
        characters: [
            {
                id: 'c1',
                name: 'Mira Vance',
                aliases: ['Quartermaster'],
                scenesSeen: 5,
                lastSeenAt: 24,
                voiceAnchor: 'Clips her sentences and checks her ledger twice.',
                details: {
                    role: [{ value: 'Ship quartermaster', at: 4, messageId: 'm4' }],
                    age: [{ value: 'mid-30s', at: null, by: 'user' }],
                    hair: [{ value: 'short auburn', at: null, by: 'user' }],
                    eyes: [{ value: 'grey', at: 6, messageId: 'm6' }],
                },
            },
            {
                id: 'c2',
                name: 'Tomas Reed',
                aliases: ['Tom'],
                scenesSeen: 3,
                lastSeenAt: 24,
                details: {
                    role: [{ value: 'Apprentice navigator', at: 5, messageId: 'm5' }],
                },
            },
            {
                id: 'c3',
                name: '',
                aliases: [],
                scenesSeen: 1,
                lastSeenAt: 10,
                details: {
                    relation: [{ value: { kind: 'brother', of: 'c2' }, at: null, by: 'record' }],
                },
            },
        ],
        facts: [
            {
                id: 'f1',
                text: 'The compass needle points toward the sunken bell.',
                public: false,
                secret: { arcId: 'arc-1', secretId: 'sec-1' },
                holders: [
                    { characterId: 'c1', how: 'witnessed', at: 14, messageId: 'm14' },
                    { characterId: 'c2', how: 'told', toldBy: 'c1', at: 16, messageId: 'm16' },
                ],
            },
            {
                id: 'f2',
                text: 'Storm season begins next week.',
                public: true,
                holders: [],
            },
            {
                id: 'f3',
                text: 'Mira hid the brass sextant behind the chart chest.',
                public: false,
                holders: [
                    { characterId: 'c1', how: 'witnessed', at: 19, messageId: 'm19' },
                ],
            },
        ],
        scene: {
            at: 24,
            messageId: 'm24',
            present: ['c1', 'c2'],
            location: 'North Pier',
            time: 'Dusk',
            summary: 'Checking the rigging before departure.',
        },
        sceneHistory: [
            { at: 10, messageId: 'm10', present: ['c2', 'c3'], location: 'Market Square' },
            { at: 18, messageId: 'm18', present: ['c1'], summary: 'Counting lanterns alone.' },
        ],
        meetings: [
            { at: 10, messageId: 'm10', present: ['c2', 'c3'] },
            { at: 24, messageId: 'm24', present: ['c1', 'c2'], location: 'North Pier' },
        ],
    };
}

describe('core/st-copilot — registration, detection & gating', () => {
    beforeEach(resetState);
    afterEach(resetState);

    it('registers all 7 tools idempotently, preserves foreign tools, and unregisters cleanly', () => {
        const foreignTool = {
            name: 'foreign_tool',
            description: 'Provided by another extension',
            execute: () => ({ ok: true }),
        };
        const existingArray = [foreignTool];
        globalThis.stCopilotExternalTools = existingArray;

        syncStCopilotTools();
        assert.equal(globalThis.stCopilotExternalTools, existingArray);
        assert.deepEqual(
            existingArray.map(tool => tool.name),
            [
                'foreign_tool',
                'storyarc_arcs',
                'storyarc_knowledge',
                'storyarc_generate_arc',
                'storyarc_create_arc',
                'storyarc_update_arc',
                'storyarc_manage_fact',
                'storyarc_manage_character',
            ],
        );

        // Re-syncing replaces in place without duplicating.
        syncStCopilotTools();
        assert.equal(existingArray.length, 8);

        syncStCopilotTools(false);
        assert.deepEqual(existingArray, [foreignTool]);
    });

    it('does not initialize registry when unregistering or when integrateStCopilot is false', () => {
        syncStCopilotTools(false);
        assert.equal(globalThis.stCopilotExternalTools, undefined);

        extension_settings[MODULE_NAME] = { enabled: true, integrateStCopilot: false };
        syncStCopilotTools();
        assert.equal(globalThis.stCopilotExternalTools, undefined);
    });

    it('tracks integrateStCopilot via isEnabled() and reflects ST-Copilot detection flag', () => {
        assert.equal(isStCopilotDetected(), false);
        globalThis.__stCopilotExternalToolsSupported = true;
        assert.equal(isStCopilotDetected(), true);

        syncStCopilotTools();
        const tools = globalThis.stCopilotExternalTools;
        assert.equal(tools.length, 7);
        assert.ok(tools.every(tool => tool.isEnabled() === true));
        assert.ok(tools.every(tool => tool.__storyArcProvider === true));

        extension_settings[MODULE_NAME] = { enabled: true, integrateStCopilot: false };
        assert.ok(tools.every(tool => tool.isEnabled() === false));
    });

    it('includes the spoiler guardrail in storyarc_arcs and metadata on tool descriptors', () => {
        syncStCopilotTools();
        const byName = new Map(globalThis.stCopilotExternalTools.map(tool => [tool.name, tool]));
        assert.equal(byName.get('storyarc_arcs').label, 'StoryArc Arcs');
        assert.equal(byName.get('storyarc_arcs').icon, 'fa-route');
        assert.ok(byName.get('storyarc_arcs').description.includes('NEVER reveal or hint at spoilers'));
        assert.equal(byName.get('storyarc_knowledge').label, 'StoryArc Knowledge');
        assert.equal(byName.get('storyarc_generate_arc').label, 'StoryArc Generate Arc');
        assert.equal(byName.get('storyarc_create_arc').label, 'StoryArc Create Arc');
        assert.deepEqual(byName.get('storyarc_create_arc').parameters.required, ['title', 'premise', 'beats']);
        assert.equal(byName.get('storyarc_update_arc').label, 'StoryArc Update Arc');
        assert.deepEqual(byName.get('storyarc_update_arc').parameters.required, ['arc_id', 'action']);
        assert.equal(byName.get('storyarc_manage_fact').label, 'StoryArc Manage Fact');
        assert.equal(byName.get('storyarc_manage_character').label, 'StoryArc Manage Character');
    });
});

describe('core/st-copilot — storyarc_arcs & storyarc_knowledge read enhancements', () => {
    beforeEach(resetState);
    afterEach(resetState);

    it('returns empty arc state without mutating chat_metadata', () => {
        const result = executeStoryArcArcs();
        assert.equal('story_arc' in chat_metadata, false);
        assert.equal(result.enabled, false);
        assert.equal(result.totalArcs, 0);
        assert.deepEqual(result.arcs, []);
        assert.equal('spoiler_guardrail' in result, false);
    });

    it('separates played vs upcoming spoilers and filters by status and arc_id', () => {
        extension_settings[MODULE_NAME] = { enabled: true };
        chat_metadata.story_arc = {
            version: 1,
            arcs: [
                sampleEpisodeArc(),
                sampleEpisodeArc({ id: 'arc-done-2', title: 'Old Pier', status: 'completed', beats: [{ id: 'd1', status: 'completed', pressure: 'p', intention: 'i' }], secrets: [], foreshadowing: [], triggers: [] }),
            ],
        };

        const all = executeStoryArcArcs();
        assert.equal(all.matchedArcs, 2);
        assert.equal(all.spoiler_guardrail, SPOILER_GUARDRAIL);
        assert.equal(all.arcs[0].upcomingBeats.length, 2);
        assert.equal(all.arcs[0].hiddenSecrets[0].spoiler, true);

        const done = executeStoryArcArcs({ status: 'completed' });
        assert.equal(done.matchedArcs, 1);
        assert.equal('spoiler_guardrail' in done, false);
        assert.equal(executeStoryArcArcs({ arc_id: 'lantern' }).arcs[0].id, 'arc-ep-1234');
        assert.ok(executeStoryArcArcs({ status: 'bogus' }).error);
    });

    it('exposes id in summary, lockedDetails on characters, and secret link on facts', () => {
        extension_settings[MODULE_NAME] = { enabled: true, knowledgeTracker: { enabled: true } };
        chat_metadata.story_arc = { version: 1, arcs: [], knowledge: sampleLedger() };

        const summary = executeStoryArcKnowledge();
        assert.deepEqual(
            summary.characters.map(character => ({ id: character.id, name: character.name })),
            [
                { id: 'c1', name: 'Mira Vance' },
                { id: 'c2', name: 'Tomas Reed' },
                { id: 'c3', name: "Tomas Reed's brother" },
            ],
        );

        const chars = executeStoryArcKnowledge({ section: 'characters' });
        assert.deepEqual(chars.characters.items[0].lockedDetails, ['age', 'hair']);
        assert.equal('lockedDetails' in chars.characters.items[1], false);
        assert.equal('lockedDetails' in chars.characters.items[2], false);

        const facts = executeStoryArcKnowledge({ section: 'facts' });
        assert.equal(facts.facts.items[0].fromSecret, true);
        assert.deepEqual(facts.facts.items[0].secret, { arcId: 'arc-1', secretId: 'sec-1' });
        assert.equal('fromSecret' in facts.facts.items[1], false);
        assert.equal('secret' in facts.facts.items[1], false);
    });

    it('searches across sections and clamps limit', () => {
        chat_metadata.story_arc = { version: 1, arcs: [], knowledge: sampleLedger() };
        const result = executeStoryArcKnowledge({ query: 'quartermaster' });
        assert.equal(result.section, 'all');
        assert.equal(result.characters.total, 1);
        assert.equal(result.facts.total, 0);
        assert.equal(executeStoryArcKnowledge({ section: 'characters', limit: 0 }).limit, 1);
        assert.equal(executeStoryArcKnowledge({ section: 'characters', limit: 999 }).limit, 100);
        assert.ok(executeStoryArcKnowledge({ section: 'invalid' }).error);
    });
});

describe('core/st-copilot — __ask_user confirmation gate', () => {
    beforeEach(resetState);
    afterEach(resetState);

    it('rejects optimistic confirmed:true on first call, consumes once, and re-prompts on third call', async () => {
        chat_metadata.story_arc = { version: 1, arcs: [sampleEpisodeArc()], knowledge: sampleLedger() };

        const first = await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'delete',
            confirmed: true,
        });
        assert.equal(first.__ask_user, true);
        assert.ok(first.context.includes('Lantern Watch'));
        // Spoiler safety: no hidden beat, secret, clue, or trigger text in context.
        assert.equal(first.context.includes('TOP_SECRET_SABOTEUR_IDENTITY'), false);
        assert.equal(first.context.includes('HIDDEN_CLUE_SOOT_ON_SLEEVE'), false);
        assert.equal(first.context.includes('HIDDEN_TRIGGER_WHEN_NAMES_CLERK'), false);
        assert.equal(first.context.includes('tampered oil'), false);
        assert.equal(chat_metadata.story_arc.arcs.length, 1);

        const second = await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'delete',
            confirmed: true,
        });
        assert.equal(second.ok, true);
        assert.equal(second.action, 'delete');
        assert.equal(second.deletedArcId, 'arc-ep-1234');
        assert.equal(chat_metadata.story_arc.arcs.length, 0);

        // Re-adding an arc with the same ID must prompt again because the prior confirmation was consumed.
        chat_metadata.story_arc.arcs.push(sampleEpisodeArc());
        const third = await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'delete',
            confirmed: true,
        });
        assert.equal(third.__ask_user, true);
    });

    it('expires pending confirmations after 5 minutes and respects clearPendingConfirmations()', async () => {
        chat_metadata.story_arc = { version: 1, arcs: [], knowledge: sampleLedger() };
        const realNow = Date.now;
        let fakeNow = 1_000_000;
        Date.now = () => fakeNow;
        try {
            const prompt = await executeStoryArcManageFact({ action: 'delete', fact_id: 'f2' });
            assert.equal(prompt.__ask_user, true);
            assert.ok(prompt.context.includes('Storm season begins next week.'));

            fakeNow += (5 * 60 * 1000) + 1;
            const expiredRetry = await executeStoryArcManageFact({ action: 'delete', fact_id: 'f2', confirmed: true });
            assert.equal(expiredRetry.__ask_user, true);

            clearPendingConfirmations();
            const clearedRetry = await executeStoryArcManageFact({ action: 'delete', fact_id: 'f2', confirmed: true });
            assert.equal(clearedRetry.__ask_user, true);

            const ok = await executeStoryArcManageFact({ action: 'delete', fact_id: 'f2', confirmed: true });
            assert.equal(ok.ok, true);
            assert.equal(ok.deletedFactId, 'f2');
        } finally {
            Date.now = realNow;
        }
    });

    it('fails immediately on invalid targets without prompting', async () => {
        chat_metadata.story_arc = { version: 1, arcs: [], knowledge: sampleLedger() };
        assert.ok((await executeStoryArcUpdateArc({ arc_id: 'missing', action: 'delete' })).error);
        assert.ok((await executeStoryArcManageFact({ action: 'delete', fact_id: 'missing' })).error);
        assert.ok((await executeStoryArcManageCharacter({ action: 'delete', character: 'Nobody' })).error);
        assert.ok((await executeStoryArcManageCharacter({ action: 'merge', character: 'Mira Vance', keep_character: 'Nobody' })).error);
        assert.ok((await executeStoryArcGenerateArc({ arc_id: 'missing' })).error);
    });

    it('lists sole-holder restricted facts in character delete confirmation context', async () => {
        chat_metadata.story_arc = { version: 1, arcs: [], knowledge: sampleLedger() };
        const prompt = await executeStoryArcManageCharacter({ action: 'delete', character: 'Mira Vance' });
        assert.equal(prompt.__ask_user, true);
        assert.ok(prompt.context.includes('Mira hid the brass sextant behind the chart chest.'));
        // Shared fact f1 and public fact f2 are NOT listed as doomed.
        assert.equal(prompt.context.includes('sunken bell'), false);
        assert.equal(prompt.context.includes('Storm season'), false);
    });
});

describe('core/st-copilot — storyarc_generate_arc', () => {
    beforeEach(() => {
        resetState();
        stubTemplateFetch();
        extension_settings[MODULE_NAME] = { enabled: true, defaultConnectionProfile: 'mock-profile' };
        chat_metadata.story_arc = { version: 1, arcs: [], knowledge: sampleLedger() };
        chat.push({ is_user: true, mes: 'We walk to the harbor.' }, { is_user: false, mes: 'Mist curls over the pier.' });
    });
    afterEach(resetState);

    function mockThreePhasePlan(planObject, planCheckObject = { leaked: [], revealed: [], triggerSecrets: [], reworded: [] }) {
        let callCount = 0;
        ConnectionManagerRequestService.sendRequest = async () => {
            callCount += 1;
            if (callCount === 1) return streamText('Analysis of harbor scene.');
            if (callCount === 2) return streamText(JSON.stringify(planObject));
            return streamText(JSON.stringify(planCheckObject));
        };
        return () => callCount;
    }

    it('validates direction and tier for new arcs', async () => {
        assert.ok((await executeStoryArcGenerateArc({})).error);
        assert.ok((await executeStoryArcGenerateArc({ direction: 'Mystery', tier: 'mythic' })).error);
    });

    it('generates and saves a new arc, refreshes prompts, and calls onArcsChanged', async () => {
        let arcsChanged = 0;
        let knowledgeChanged = 0;
        setStCopilotUiSync({
            onArcsChanged: () => { arcsChanged += 1; },
            onKnowledgeChanged: () => { knowledgeChanged += 1; },
        });
        const getCalls = mockThreePhasePlan({
            title: 'Dockside Forgery',
            premise: 'Counterfeit harbor passes flood Pier Four.',
            beats: [
                { id: 'b1', pressure: 'Fake passes circulate', intention: 'Find the first forged pass.' },
                { id: 'b2', pressure: 'Watch cracks down', intention: 'Expose the printing press.' },
            ],
            secrets: [{ content: 'The clerk runs the press.', holders: ['Clerk'] }],
            foreshadowing: [],
            triggers: [],
        });

        const result = await executeStoryArcGenerateArc({
            direction: 'Follow the forged harbor passes.',
            tier: 'episode',
            genre: 'noir mystery',
            themeSeeds: 'corruption, loyalty',
            authorAnswers: [{ question: 'Keep the clerk alive?', answer: 'Yes' }],
            chatDepth: 5, // clamped to 10 internally
        });

        assert.equal(getCalls(), 3);
        assert.equal(result.ok, true);
        assert.equal(result.action, 'created');
        assert.equal(result.spoiler_guardrail, SPOILER_GUARDRAIL);
        assert.equal(result.arc.title, 'Dockside Forgery');
        assert.equal(result.arc.genre, 'noir mystery');
        assert.equal(result.arc.themeSeeds, 'corruption, loyalty');
        assert.equal(chat_metadata.story_arc.arcs.length, 1);
        assert.equal(arcsChanged, 1);
        assert.equal(knowledgeChanged, 0);
        assertPromptsRefreshed();
    });

    it('gates re-plan before calling LLM, blocks shrinking tiers, and keeps closed items + answers rulings', async () => {
        const existingAct = sampleEpisodeArc({
            id: 'arc-act-1',
            title: 'Harbor Conspiracy',
            tier: 'act',
            beats: [
                { id: 'm1', status: 'completed', pressure: 'Dock fires', intention: 'Fires traced to oil warehouse.' },
                { id: 'm2', status: 'active', pressure: 'Guild pressure rises', intention: 'Guild revokes harbor pass.' },
            ],
            rulings: [{ id: 'r1', text: 'No lethal ambush yet.', at: 0 }],
        });
        chat_metadata.story_arc.arcs.push(existingAct);

        // Cannot shrink act -> episode.
        const shrinkError = await executeStoryArcGenerateArc({ arc_id: 'arc-act-1', tier: 'episode' });
        assert.ok(shrinkError.error.includes('Cannot shrink'));

        // Cannot re-plan non-active arc.
        chat_metadata.story_arc.arcs.push(sampleEpisodeArc({ id: 'arc-old', status: 'abandoned', title: 'Old Arc' }));
        assert.ok((await executeStoryArcGenerateArc({ arc_id: 'arc-old' })).error);

        const getCalls = mockThreePhasePlan(
            {
                title: 'Ignored Model Title',
                premise: 'Updated guild conspiracy premise.',
                beats: [
                    { id: 'm_new', pressure: 'Council subpoenas the crew', intention: 'Crew exposes the forged seal in court.' },
                ],
                secrets: [],
                foreshadowing: [],
                triggers: [],
            },
            { revealed: ['sec_2'], rewrites: [], gates: [] },
        );

        const prompt = await executeStoryArcGenerateArc({
            arc_id: 'arc-act-1',
            tier: 'saga',
            confirmed: true,
        });
        assert.equal(prompt.__ask_user, true);
        assert.equal(getCalls(), 0);
        assert.equal(prompt.context.includes('TOP_SECRET_SABOTEUR_IDENTITY'), false);
        assert.equal(prompt.context.includes('Guild revokes harbor pass'), false);

        const replanned = await executeStoryArcGenerateArc({
            arc_id: 'arc-act-1',
            tier: 'saga',
            title: 'Harbor Conspiracy Reborn',
            genre: 'political thriller',
            themeSeeds: 'betrayal, duty',
            confirmed: true,
        });
        assert.equal(getCalls(), 3);
        assert.equal(replanned.ok, true);
        assert.equal(replanned.action, 'replanned');
        assert.equal(replanned.previousPremise, 'Someone swapped the harbor beacon.');
        assert.equal(replanned.arc.tier, 'saga');
        assert.equal(replanned.arc.title, 'Harbor Conspiracy Reborn');
        assert.equal(replanned.arc.genre, 'political thriller');
        assert.equal(replanned.arc.themeSeeds, 'betrayal, duty');
        assert.equal(replanned.arc.premise, 'Updated guild conspiracy premise.');
        assert.equal(chat_metadata.story_arc.arcs[0].replannedAt, chat.length);
        assert.equal(chat_metadata.story_arc.arcs[0].rulings[0].answeredAt, chat.length);
        // Kept closed milestone, disclosed secret, planted clue, fired trigger.
        assert.equal(replanned.arc.playedBeats.length, 1);
        assert.equal(replanned.arc.disclosedSecrets.length, 1);
        assert.equal(replanned.arc.plantedClues.length, 1);
        assert.equal(replanned.arc.firedTriggers.length, 1);
        assertPromptsRefreshed();
    });

    it('rejects concurrent generation calls with retryable: true', async () => {
        const started = createDeferred();
        const gate = createDeferred();
        ConnectionManagerRequestService.sendRequest = async () => {
            started.resolve();
            await gate.promise;
            return streamText('Analysis done.');
        };

        const firstRun = executeStoryArcGenerateArc({ direction: 'First arc.' });
        await started.promise;
        const secondRun = await executeStoryArcGenerateArc({ direction: 'Second arc.' });
        assert.equal(secondRun.retryable, true);
        assert.ok(secondRun.error.includes('already in progress'));

        gate.resolve();
        await firstRun;
    });
});

describe('core/st-copilot — storyarc_create_arc', () => {
    beforeEach(() => {
        resetState();
        extension_settings[MODULE_NAME] = { enabled: true, defaultConnectionProfile: 'mock-profile' };
        chat.push({ is_user: true, mes: 'Msg 0' }, { is_user: false, mes: 'Msg 1' });
        chat_metadata.story_arc = { version: 1, arcs: [] };
    });
    afterEach(resetState);

    it('validates, stamps metadata, strips idInvented, and applies non-normal focus via clock.js', async () => {
        let arcsChanged = 0;
        setStCopilotUiSync({ onArcsChanged: () => { arcsChanged += 1; } });

        // Episode rejects background focus.
        const badFocus = await executeStoryArcCreateArc({
            title: 'Bad Focus',
            premise: 'Premise',
            tier: 'episode',
            focus: 'background',
            beats: [{ intention: 'Beat 1' }],
        });
        assert.ok(badFocus.error);

        // Validation failure returns errors array.
        const invalid = await executeStoryArcCreateArc({ title: '', premise: '', beats: [] });
        assert.equal(invalid.error, 'Validation failed');
        assert.ok(invalid.errors.length >= 3);

        // Existing spotlit arc should lose spotlight when a new one is created with focus: 'spotlight'.
        chat_metadata.story_arc.arcs.push(sampleEpisodeArc({ id: 'prev-spot', focus: 'spotlight' }));

        const created = await executeStoryArcCreateArc({
            title: 'Winter Siege',
            premise: 'The pass closes before supply wagons arrive.',
            tier: 'act',
            focus: 'spotlight',
            direction: 'Lean into scarcity.',
            genre: 'grim fantasy',
            themeSeeds: 'endurance',
            authorAnswers: [{ question: 'Can the wagons survive?', answer: 'Half of them.' }],
            beats: [{ pressure: 'Snow deepens', intention: 'Council rations firewood.' }],
            secrets: [{ content: 'Rations were sold off.', revealPhase: 'climax' }],
        });

        assert.equal(created.ok, true);
        assert.equal(created.planChecked, false);
        assert.equal(created.arc.messageStart, 2);
        assert.equal(created.arc.lastFulfilledAt, 2);
        assert.equal(created.arc.direction, 'Lean into scarcity.');
        assert.equal(created.arc.genre, 'grim fantasy');
        assert.equal(created.arc.themeSeeds, 'endurance');
        assert.deepEqual(created.arc.authorAnswers, [{ question: 'Can the wagons survive?', answer: 'Half of them.' }]);
        assert.equal(created.arc.focus, 'spotlight');
        assert.equal(created.spoiler_guardrail, SPOILER_GUARDRAIL);

        const stored = chat_metadata.story_arc.arcs.find(arc => arc.id === created.arc.id);
        assert.equal('idInvented' in stored.secrets[0], false);
        assert.equal(typeof stored.spotlitAt, 'number');
        assert.equal(chat_metadata.story_arc.arcs.find(arc => arc.id === 'prev-spot').focus, 'normal');
        assert.equal(arcsChanged, 1);
        assertPromptsRefreshed();
    });

    it('runs Phase 3 runPlanCheck when run_plan_check is true', async () => {
        stubTemplateFetch();
        let planCheckCalled = false;
        mockContextFields.powerUserSettings = { persona_description: 'A careful cartographer.' };
        characters.push({ name: 'Guide', description: '', personality: '', scenario: '' });
        setMockThisChid(0);
        ConnectionManagerRequestService.sendRequest = async (_profileId, messages) => {
            planCheckCalled = true;
            assert.ok(messages[0].content.includes('TestUser'));
            return streamText(JSON.stringify({ revealed: [], rewrites: [], gates: [] }));
        };

        const result = await executeStoryArcCreateArc({
            title: 'Paused Act',
            premise: 'Trade dispute brews.',
            tier: 'act',
            focus: 'paused',
            beats: [{ pressure: 'Tariffs rise', intention: 'Merchants boycott the wharf.' }],
            run_plan_check: true,
        });

        assert.equal(planCheckCalled, true);
        assert.equal(result.ok, true);
        assert.equal(result.planChecked, true);
        assert.equal(result.arc.focus, 'paused');
        assert.equal(result.arc.pausedAt, 2);
    });
});

describe('core/st-copilot — storyarc_update_arc (all 28 actions)', () => {
    beforeEach(() => {
        resetState();
        extension_settings[MODULE_NAME] = { enabled: true };
        chat.push({ is_user: true, mes: '0' }, { is_user: false, mes: '1' }, { is_user: true, mes: '2' });
        chat_metadata.story_arc = { version: 1, arcs: [sampleEpisodeArc()] };
    });
    afterEach(resetState);

    it('rejects ambiguous arc_id with candidate list and rejects unknown action', async () => {
        chat_metadata.story_arc.arcs.push(sampleEpisodeArc({ id: 'arc-ep-5678', title: 'Lantern Trial' }));
        const ambiguous = await executeStoryArcUpdateArc({ arc_id: 'lantern', action: 'pause' });
        assert.ok(ambiguous.error.includes('Ambiguous'));
        assert.equal(ambiguous.candidates.length, 2);

        const badAction = await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'warp' });
        assert.ok(badAction.error.includes('Invalid action'));
    });

    it('handles lifecycle and focus actions including pendingMarks cleanup on delete', async () => {
        let arcsChanged = 0;
        setStCopilotUiSync({ onArcsChanged: () => { arcsChanged += 1; } });
        chat_metadata.story_arc.arcs.push(sampleEpisodeArc({ id: 'arc-act-2', title: 'Trade War', tier: 'act', focus: 'spotlight' }));
        chat_metadata.story_arc.pendingMarks = [
            { arcId: 'arc-ep-1234', list: 'foreshadowing', id: 'cl_1', at: 1 },
            { arcId: 'arc-act-2', list: 'triggers', id: 'tr_1', at: 1 },
        ];

        assert.equal((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'pause' })).arc.focus, 'paused');
        assert.ok((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'resume', data: { focus: 'background' } })).error);
        assert.equal((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'resume' })).arc.focus, 'normal');
        assert.equal((await executeStoryArcUpdateArc({ arc_id: 'arc-act-2', action: 'resume', data: { focus: 'background' } })).arc.focus, 'background');
        assert.equal((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'spotlight' })).arc.focus, 'spotlight');

        await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'ignore_stall' });
        assert.ok(typeof chat_metadata.story_arc.arcs[0].stallIgnoredFrom === 'number');
        await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'show_stall' });
        assert.equal('stallIgnoredFrom' in chat_metadata.story_arc.arcs[0], false);

        assert.ok((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'reactivate' })).error);
        assert.equal((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'complete' })).arc.status, 'completed');
        assert.equal((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'reactivate' })).arc.status, 'active');
        assert.equal((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'abandon' })).arc.status, 'abandoned');

        await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'delete' });
        const deleted = await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'delete', confirmed: true });
        assert.equal(deleted.ok, true);
        assert.deepEqual(chat_metadata.story_arc.pendingMarks, [
            { arcId: 'arc-act-2', list: 'triggers', id: 'tr_1', at: 1 },
        ]);
        assert.ok(arcsChanged >= 8);
        assertPromptsRefreshed();
    });

    it('validates and applies update_meta', async () => {
        assert.ok((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'update_meta', data: {} })).error);
        assert.ok((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'update_meta', data: { tier: 'saga' } })).error);
        assert.ok((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'update_meta', data: { worldFacts: [''] } })).error);
        assert.ok((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'update_meta', data: { estimatedLength: 0 } })).error);

        const updated = await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'update_meta',
            data: {
                title: 'New Lantern Watch',
                premise: 'Updated premise.',
                worldFacts: ['Watch bells ring twice for fog.'],
                estimatedLength: 18,
                authorAnswers: [{ question: 'Q', answer: 'A' }],
            },
        });
        assert.equal(updated.arc.title, 'New Lantern Watch');
        assert.equal(updated.arc.premise, 'Updated premise.');
        assert.deepEqual(updated.arc.worldFacts, ['Watch bells ring twice for fog.']);
        assert.equal(updated.arc.estimatedLength, 18);
    });

    it('handles beat add, update, remove (last-beat parity + single-beat guard), and set_beat_status', async () => {
        const added = await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'add_beat',
            data: { id: 'b3', pressure: 'Storm hits', intention: 'Crew anchors the barge.', unlockAfter: ['b1'], index: 1 },
        });
        assert.equal(added.ok, true);
        const storedAfterAdd = chat_metadata.story_arc.arcs[0];
        assert.equal(storedAfterAdd.beats[1].id, 'b3');
        assert.equal(storedAfterAdd.beats[1].status, 'locked');

        // Self-referencing unlockAfter rejected.
        assert.ok((await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'update_beat',
            item_id: 'b3',
            data: { unlockAfter: ['b3'] },
        })).error);

        const updated = await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'update_beat',
            item_id: 'b3',
            data: { intention: 'Crew secures the barge before midnight.', optional: true },
        });
        assert.equal(updated.ok, true);

        // Complete b1 via set_beat_status (unlocks b2, marks b1 completed).
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'set_beat_status',
            item_id: 'b1',
            data: { status: 'completed' },
        });
        assert.equal(chat_metadata.story_arc.arcs[0].beats.find(beat => beat.id === 'b1').status, 'completed');
        assert.equal(chat_metadata.story_arc.arcs[0].beats.find(beat => beat.id === 'b2').status, 'pending');

        // Remove b3 (optional) -> remaining b1 (completed), b2 (pending) gets promoted to active.
        await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'remove_beat', item_id: 'b3' });
        assert.equal(chat_metadata.story_arc.arcs[0].beats.find(beat => beat.id === 'b2').status, 'active');

        // Remove b2 -> only completed b1 left, so episode completes.
        const completed = await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'remove_beat', item_id: 'b2' });
        assert.equal(completed.arc.status, 'completed');

        // Single-beat guard refuses removing the final beat.
        assert.ok((await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'remove_beat', item_id: 'b1' })).error);

        // Act last-beat removal sets readyToClose instead of completing.
        chat_metadata.story_arc.arcs.push(sampleEpisodeArc({
            id: 'arc-act-close',
            tier: 'act',
            beats: [
                { id: 'm1', status: 'completed', pressure: 'P1', intention: 'I1' },
                { id: 'm2', status: 'active', pressure: 'P2', intention: 'I2' },
            ],
        }));
        assert.ok((await executeStoryArcUpdateArc({
            arc_id: 'arc-act-close',
            action: 'add_beat',
            data: { pressure: 'P3', intention: 'I3', unlockAfter: ['m1'] },
        })).error);
        const ready = await executeStoryArcUpdateArc({ arc_id: 'arc-act-close', action: 'remove_beat', item_id: 'm2' });
        assert.equal(ready.arc.status, 'active');
        assert.equal(ready.arc.readyToClose, true);

        // Removing the last open beat on an abandoned arc must keep it abandoned and not set readyToClose.
        chat_metadata.story_arc.arcs.push(sampleEpisodeArc({
            id: 'arc-abandoned-rm',
            status: 'abandoned',
            tier: 'episode',
            beats: [
                { id: 'a1', status: 'completed', pressure: 'P1', intention: 'I1' },
                { id: 'a2', status: 'active', pressure: 'P2', intention: 'I2' },
            ],
        }));
        const abandonedRm = await executeStoryArcUpdateArc({ arc_id: 'arc-abandoned-rm', action: 'remove_beat', item_id: 'a2' });
        assert.equal(abandonedRm.arc.status, 'abandoned');
        assert.equal(abandonedRm.arc.readyToClose, false);
    });

    it('handles secret, clue, trigger, and ruling actions with dropPendingMark and disclosedBy', async () => {
        chat_metadata.story_arc.pendingMarks = [
            { arcId: 'arc-ep-1234', list: 'foreshadowing', id: 'cl_1', at: 1 },
            { arcId: 'arc-ep-1234', list: 'triggers', id: 'tr_1', at: 1 },
        ];

        // Secrets
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'add_secret',
            data: { id: 'sec_3', content: 'Spare key sits inside the bell.', holders: ['Keeper'] },
        });
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'update_secret',
            item_id: 'sec_3',
            data: { content: 'Spare key hangs under the bell.', revealPhase: 'escalation' },
        });
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'set_secret_disclosed',
            item_id: 'sec_3',
            data: { disclosed: true },
        });
        assert.equal(chat_metadata.story_arc.arcs[0].secrets.find(secret => secret.id === 'sec_3').disclosedBy, 'user');
        // Removing sec_1 clears tr_1.secret.
        await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'remove_secret', item_id: 'sec_1' });
        assert.equal(chat_metadata.story_arc.arcs[0].triggers.find(trigger => trigger.id === 'tr_1').secret, '');

        // Clues
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'add_clue',
            data: { id: 'cl_3', clue: 'Wet bootprints on the ladder.', target: 'sec_3' },
        });
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'update_clue',
            item_id: 'cl_3',
            data: { clue: 'Muddy bootprints on the iron ladder.' },
        });
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'set_clue_planted',
            item_id: 'cl_1',
            data: { planted: true },
        });
        assert.equal(chat_metadata.story_arc.pendingMarks.some(mark => mark.id === 'cl_1'), false);
        await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'remove_clue', item_id: 'cl_3' });

        // Triggers
        assert.ok((await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'add_trigger',
            data: { condition: 'C', action: 'A', secret: 'nonexistent' },
        })).error);
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'add_trigger',
            data: { id: 'tr_3', condition: 'Bell tolls thrice', action: 'Harbor closes.', secret: 'sec_3' },
        });
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'update_trigger',
            item_id: 'tr_3',
            data: { action: 'Gates lock immediately.' },
        });
        await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'set_trigger_fired',
            item_id: 'tr_1',
            data: { fired: true },
        });
        assert.equal(chat_metadata.story_arc.pendingMarks.some(mark => mark.id === 'tr_1'), false);
        await executeStoryArcUpdateArc({ arc_id: 'arc-ep-1234', action: 'remove_trigger', item_id: 'tr_3' });

        // Rulings
        const withRuling = await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'add_ruling',
            data: { text: 'No early storm.', chose: 'Keep clear sky' },
        });
        const ruling = withRuling.arc.rulings[0];
        assert.equal(ruling.at, -1);
        assert.equal(ruling.chose, 'Keep clear sky');
        const withoutRuling = await executeStoryArcUpdateArc({
            arc_id: 'arc-ep-1234',
            action: 'remove_ruling',
            item_id: ruling.id,
        });
        assert.equal(withoutRuling.arc.rulings, undefined);
    });
});

describe('core/st-copilot — storyarc_manage_fact & storyarc_manage_character', () => {
    beforeEach(resetState);
    afterEach(resetState);

    it('adds, updates, and deletes facts with holder resolution, canonical secret arcId, and UI sync', async () => {
        let knowledgeChanged = 0;
        let arcsChanged = 0;
        setStCopilotUiSync({
            onArcsChanged: () => { arcsChanged += 1; },
            onKnowledgeChanged: () => { knowledgeChanged += 1; },
        });
        chat_metadata.story_arc = {
            version: 1,
            arcs: [sampleEpisodeArc({ id: 'arc-full-uuid-9876' })],
            knowledge: sampleLedger(),
        };

        // Unresolved holder returns explicit error.
        const badHolder = await executeStoryArcManageFact({
            action: 'add',
            text: 'Secret dock door exists.',
            holders: ['Mira Vance', 'Ghost Nobody'],
        });
        assert.ok(badHolder.error.includes('Ghost Nobody'));

        // Add restricted fact resolving alias + toldBy + arcId prefix.
        const added = await executeStoryArcManageFact({
            action: 'add',
            text: 'The lantern oil smells of turpentine.',
            holders: ['Quartermaster', { character: 'Tom', how: 'told', toldBy: 'c1' }],
            secret: { arcId: 'arc-full', secretId: 'sec_1' },
        });
        assert.equal(added.ok, true);
        assert.equal(added.fact.status, 'restricted');
        assert.deepEqual(added.fact.secret, { arcId: 'arc-full-uuid-9876', secretId: 'sec_1' });
        assert.equal(added.fact.holders[0].how, 'user');
        assert.equal(added.fact.holders[1].toldBy, 'Mira Vance');

        const storedAdded = chat_metadata.story_arc.knowledge.facts.find(fact => fact.id === added.fact.id);
        assert.equal(storedAdded.holders[0].at, null);

        // Update retains existing holder metadata on f1 and unlinks secret when null.
        const updated = await executeStoryArcManageFact({
            action: 'update',
            fact_id: 'f1',
            text: 'The brass compass points toward the sunken bell.',
            holders: ['c1'],
            secret: null,
        });
        assert.equal(updated.ok, true);
        assert.equal('secret' in updated.fact, false);
        assert.equal(updated.fact.holders[0].how, 'witnessed');
        assert.equal(updated.fact.holders[0].at, 14);

        // Delete requires confirmation.
        const confirmPrompt = await executeStoryArcManageFact({ action: 'delete', fact_id: added.fact.id });
        assert.equal(confirmPrompt.__ask_user, true);
        const deleted = await executeStoryArcManageFact({ action: 'delete', fact_id: added.fact.id, confirmed: true });
        assert.equal(deleted.ok, true);
        assert.equal(deleted.deletedFactId, added.fact.id);

        assert.equal(knowledgeChanged, 3);
        assert.equal(arcsChanged, 0);
        assertPromptsRefreshed();
    });

    it('adds, updates, unlocks, merges, and deletes characters with strict validation', async () => {
        let knowledgeChanged = 0;
        setStCopilotUiSync({ onKnowledgeChanged: () => { knowledgeChanged += 1; } });
        chat_metadata.story_arc = { version: 1, arcs: [], knowledge: sampleLedger() };

        // Validation errors.
        assert.ok((await executeStoryArcManageCharacter({ action: 'add', name: 'New', details: { height: 'tall' } })).error);
        assert.ok((await executeStoryArcManageCharacter({ action: 'add', name: 'New', details: { status: 'missing' } })).error);
        assert.ok((await executeStoryArcManageCharacter({ action: 'add', name: 'New', appearance: { cloak: 'red' } })).error);
        assert.ok((await executeStoryArcManageCharacter({ action: 'update', character: 'Mira Vance', details: { relation: { kind: 'rival', of: 'Mira Vance' } } })).error);
        assert.ok((await executeStoryArcManageCharacter({ action: 'update', character: 'Mira Vance', unlock: ['invalid'] })).error);

        const added = await executeStoryArcManageCharacter({
            action: 'add',
            name: 'Captain Orin',
            aliases: ['The Skipper'],
            voiceAnchor: 'Barks orders through clenched teeth.',
            details: { role: 'Harbor captain', status: 'alive', relation: { kind: 'mentor', of: 'Mira Vance' } },
            appearance: { build: 'broad-shouldered', hair: 'iron grey' },
        });
        assert.equal(added.ok, true);
        assert.deepEqual(added.character.lockedDetails, ['role', 'relation', 'status', 'hair', 'build']);
        assert.equal(added.character.details.relation, "Mira Vance's mentor");

        // Update: clear appearance, unlock age, change voiceAnchor.
        const updated = await executeStoryArcManageCharacter({
            action: 'update',
            character: 'Mira Vance',
            voiceAnchor: '',
            appearance: { hair: null },
            unlock: ['age'],
        });
        assert.equal(updated.ok, true);
        assert.equal('voiceAnchor' in updated.character, false);
        assert.equal('hair' in (updated.character.appearance || {}), false);
        assert.equal('lockedDetails' in updated.character, false);
        assert.equal(updated.character.details.age, 'mid-30s');

        // Re-lock unlocked age and lock existing unlocked eyes with unchanged values.
        const relocked = await executeStoryArcManageCharacter({
            action: 'update',
            character: 'Mira Vance',
            details: { age: 'mid-30s' },
            appearance: { eyes: 'grey' },
        });
        assert.equal(relocked.ok, true);
        assert.deepEqual(relocked.character.lockedDetails, ['age', 'eyes']);

        // Merge Tomas into Mira (confirmed two-step) updates ledger in place.
        const mergePrompt = await executeStoryArcManageCharacter({
            action: 'merge',
            keep_character: 'Mira Vance',
            character: 'Tom',
        });
        assert.equal(mergePrompt.__ask_user, true);
        const merged = await executeStoryArcManageCharacter({
            action: 'merge',
            keep_character: 'Mira Vance',
            character: 'Tom',
            confirmed: true,
        });
        assert.equal(merged.ok, true);
        assert.ok(merged.character.aliases.includes('Tomas Reed'));
        assert.equal(chat_metadata.story_arc.knowledge.characters.some(character => character.id === 'c2'), false);

        // Delete Mira (confirmed two-step) reports dropped sole-holder facts.
        // After merging Tomas into Mira, both f1 and f3 are held solely by Mira (f2 is public).
        const delPrompt = await executeStoryArcManageCharacter({ action: 'delete', character: 'Mira Vance' });
        assert.equal(delPrompt.__ask_user, true);
        const deleted = await executeStoryArcManageCharacter({ action: 'delete', character: 'Mira Vance', confirmed: true });
        assert.equal(deleted.ok, true);
        assert.equal(deleted.droppedFactCount, 2);
        assert.equal(chat_metadata.story_arc.knowledge.characters.some(character => character.id === 'c1'), false);
        assert.equal(knowledgeChanged, 5);
        assertPromptsRefreshed();
    });

    it('rejects ledger mutations as retryable while watcher is running', async () => {
        stubTemplateFetch();
        extension_settings[MODULE_NAME] = {
            enabled: true,
            defaultConnectionProfile: 'mock-profile',
            knowledgeTracker: { enabled: true },
        };
        chat.push({ is_user: true, mes: 'Hello' }, { is_user: false, mes: 'Mira steps onto the pier.' });
        chat_metadata.story_arc = { version: 1, arcs: [], knowledge: sampleLedger() };

        const started = createDeferred();
        const gate = createDeferred();
        ConnectionManagerRequestService.sendRequest = async () => {
            started.resolve();
            await gate.promise;
            return streamText('{"present":["Mira Vance"],"fulfilled":[],"revealedSecrets":[],"plantedClues":[]}');
        };

        const watcherPromise = watchAfterReply(1);
        await started.promise;
        const factBusy = await executeStoryArcManageFact({ action: 'add', text: 'Busy test', public: true });
        const charBusy = await executeStoryArcManageCharacter({ action: 'add', name: 'Busy Char' });
        assert.equal(factBusy.retryable, true);
        assert.equal(charBusy.retryable, true);

        gate.resolve();
        await watcherPromise;
    });

    it('rejects ledger mutations as retryable while memory batch is running', async () => {
        stubTemplateFetch();
        extension_settings[MODULE_NAME] = {
            enabled: true,
            defaultConnectionProfile: 'mock-profile',
            knowledgeTracker: { enabled: true },
        };
        chat.push({ is_user: true, mes: 'Hello' }, { is_user: false, mes: 'Mira steps onto the pier.' });
        chat_metadata.story_arc = { version: 1, arcs: [], knowledge: sampleLedger() };

        const started = createDeferred();
        const gate = createDeferred();
        ConnectionManagerRequestService.sendRequest = async () => {
            started.resolve();
            await gate.promise;
            return streamText('{"anchors":[],"details":[],"facts":[],"merges":[]}');
        };

        const batchPromise = runMemoryBatch([0, 1]);
        await started.promise;
        const factBusy = await executeStoryArcManageFact({ action: 'add', text: 'Busy batch test', public: true });
        const charBusy = await executeStoryArcManageCharacter({ action: 'add', name: 'Busy Batch Char' });
        assert.equal(factBusy.retryable, true);
        assert.equal(charBusy.retryable, true);

        gate.resolve();
        await batchPromise;
    });
});
