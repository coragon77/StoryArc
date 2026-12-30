import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chat_metadata, extension_settings } from './mocks/st-mocks.js';
import { MODULE_NAME } from '../lib/core/constants.js';
import {
    SPOILER_GUARDRAIL,
    executeStoryArcArcs,
    executeStoryArcKnowledge,
    syncStCopilotTools,
} from '../lib/core/st-copilot.js';

function resetState() {
    delete chat_metadata.story_arc;
    delete extension_settings[MODULE_NAME];
    delete globalThis.stCopilotExternalTools;
}

describe('core/st-copilot — registration', () => {
    beforeEach(resetState);
    afterEach(resetState);

    it('creates the registry when missing, registers both tools idempotently, and unregisters cleanly', () => {
        syncStCopilotTools();
        const registryRef = globalThis.stCopilotExternalTools;
        assert.equal(Array.isArray(registryRef), true);
        assert.deepEqual(
            registryRef.map(tool => tool.name),
            ['storyarc_arcs', 'storyarc_knowledge'],
        );

        // Calling sync again replaces StoryArc tools in place without duplicating.
        syncStCopilotTools();
        assert.equal(globalThis.stCopilotExternalTools, registryRef);
        assert.equal(registryRef.length, 2);

        // Unregister removes only StoryArc's descriptors.
        syncStCopilotTools(false);
        assert.equal(globalThis.stCopilotExternalTools, registryRef);
        assert.equal(registryRef.length, 0);
    });

    it('preserves foreign tools and mutates the existing array in place', () => {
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
            ['foreign_tool', 'storyarc_arcs', 'storyarc_knowledge'],
        );

        syncStCopilotTools(false);
        assert.equal(globalThis.stCopilotExternalTools, existingArray);
        assert.deepEqual(existingArray, [foreignTool]);
    });

    it('does not crash when unregistering with no registry initialized', () => {
        syncStCopilotTools(false);
        assert.equal(globalThis.stCopilotExternalTools, undefined);
    });

    it('includes the spoiler guardrail in the storyarc_arcs description', () => {
        syncStCopilotTools();
        const arcsTool = globalThis.stCopilotExternalTools.find(tool => tool.name === 'storyarc_arcs');
        assert.equal(arcsTool.label, 'StoryArc Arcs');
        assert.equal(arcsTool.icon, 'fa-route');
        assert.ok(arcsTool.description.includes('NEVER reveal or hint at spoilers'));
        assert.ok(arcsTool.description.includes('warn the user first'));

        const knowledgeTool = globalThis.stCopilotExternalTools.find(tool => tool.name === 'storyarc_knowledge');
        assert.equal(knowledgeTool.label, 'StoryArc Knowledge');
        assert.equal(knowledgeTool.icon, 'fa-book-atlas');
    });
});

describe('core/st-copilot — storyarc_arcs', () => {
    beforeEach(resetState);
    afterEach(resetState);

    it('returns an empty result without mutating chat_metadata when no StoryArc state exists', () => {
        const result = executeStoryArcArcs();
        assert.equal('story_arc' in chat_metadata, false);
        assert.equal(result.enabled, false);
        assert.equal(result.totalArcs, 0);
        assert.equal(result.matchedArcs, 0);
        assert.deepEqual(result.arcs, []);
        assert.equal('spoiler_guardrail' in result, false);
    });

    it('returns full arc data, separates played vs upcoming spoilers, and attaches spoiler_guardrail', () => {
        extension_settings[MODULE_NAME] = { enabled: true };
        chat_metadata.story_arc = {
            version: 1,
            arcs: [
                {
                    id: 'arc-active-1234',
                    title: 'Harbor Investigation',
                    status: 'active',
                    tier: 'act',
                    focus: 'spotlight',
                    premise: 'Dockside smuggling hides a guild conspiracy.',
                    themes: ['trust', 'power'],
                    worldFacts: ['The night watch patrols Pier Four at midnight.'],
                    escalation: 'The harbor master plans to burn the ledgers.',
                    creativeSeeds: { provider: 'Oracle', text: 'A forged manifesto changes hands.' },
                    episodeBeats: [
                        {
                            id: 'ep_1',
                            status: 'completed',
                            pressure: 'Missing cargo reported',
                            intention: 'The crew agrees to inspect Pier Four.',
                        },
                    ],
                    beats: [
                        {
                            id: 'ms_1',
                            status: 'completed',
                            phase: 'setup',
                            pressure: 'Strange crates arrive',
                            intention: 'The crew finds wax-sealed crates.',
                            completion: {
                                at: 12,
                                messageId: 'internal-msg-id-should-drop',
                                eventQuote: 'The wax seal bore a broken anchor.',
                                uptakeQuote: 'Tomas pocketed the broken wax.',
                            },
                        },
                        {
                            id: 'ms_2',
                            status: 'skipped',
                            phase: 'development',
                            pressure: 'Guard questions the crew',
                            intention: 'The crew talks past the patrol.',
                        },
                        {
                            id: 'ms_3',
                            status: 'active',
                            phase: 'escalation',
                            pressure: 'Ledgers go missing',
                            intention: 'The crew discovers the forged manifesto.',
                            flexibility: 'Any witness can reveal the forgery.',
                        },
                        {
                            id: 'ms_4',
                            status: 'pending',
                            phase: 'climax',
                            pressure: 'Confrontation at the warehouse',
                            intention: 'The harbor master admits to the scheme.',
                            unlockAfter: ['ms_3'],
                        },
                    ],
                    secrets: [
                        {
                            id: 'sec_1',
                            content: 'The crates carry clockwork lenses.',
                            revealPhase: 'setup',
                            disclosed: true,
                            holders: ['Tomas'],
                        },
                        {
                            id: 'sec_2',
                            content: 'The harbor master forged the guild seal.',
                            revealPhase: 'climax',
                            disclosed: false,
                            holders: ['Harbor Master'],
                        },
                    ],
                    foreshadowing: [
                        { id: 'cl_1', clue: 'Ink stains on the ledger cuff.', target: 'sec_2', planted: true },
                        { id: 'cl_2', clue: 'A spare brass key under the floorboards.', target: 'ms_4', planted: false },
                    ],
                    triggers: [
                        { id: 'tr_1', condition: 'Someone inspects the wax.', action: 'The guard looks nervous.', secret: '', fired: true },
                        { id: 'tr_2', condition: 'Someone names the guild.', action: 'The clerk slams the window.', secret: 'sec_2', fired: false },
                    ],
                },
                {
                    id: 'arc-done-5678',
                    title: 'Old Lantern Affair',
                    status: 'completed',
                    tier: 'episode',
                    focus: 'normal',
                    premise: 'A stolen signal lantern.',
                    beats: [
                        {
                            id: 'b_1',
                            status: 'completed',
                            pressure: 'Lantern vanishes',
                            intention: 'Lantern is recovered.',
                        },
                    ],
                    secrets: [],
                    foreshadowing: [],
                    triggers: [],
                },
                {
                    id: 'arc-abandoned-9999',
                    title: 'Winter Caravan',
                    status: 'abandoned',
                    tier: 'episode',
                    focus: 'paused',
                    premise: 'Escort salt wagons through the pass.',
                    beats: [
                        { id: 'w_1', status: 'pending', pressure: 'Blizzard approaches', intention: 'Reach the pass.' },
                    ],
                    secrets: [],
                    foreshadowing: [],
                    triggers: [],
                },
            ],
        };

        const allResult = executeStoryArcArcs();
        assert.equal(allResult.enabled, true);
        assert.equal(allResult.totalArcs, 3);
        assert.equal(allResult.matchedArcs, 3);
        assert.equal(allResult.spoiler_guardrail, SPOILER_GUARDRAIL);

        const activeArc = allResult.arcs[0];
        assert.equal(activeArc.id, 'arc-active-1234');
        assert.equal(activeArc.hasSpoilers, true);
        assert.equal(activeArc.playedBeats.length, 3);
        assert.equal(activeArc.playedBeats[0].priorEpisode, true);
        assert.equal(activeArc.playedBeats[0].spoiler, false);
        assert.equal(activeArc.playedBeats[1].id, 'ms_1');
        assert.deepEqual(activeArc.playedBeats[1].completion, {
            at: 12,
            eventQuote: 'The wax seal bore a broken anchor.',
            uptakeQuote: 'Tomas pocketed the broken wax.',
        });
        assert.equal(activeArc.playedBeats[2].status, 'skipped');

        // Upcoming beats MUST remain visible (not hidden) and marked as spoilers.
        assert.equal(activeArc.upcomingBeats.length, 2);
        assert.equal(activeArc.upcomingBeats[0].id, 'ms_3');
        assert.equal(activeArc.upcomingBeats[0].spoiler, true);
        assert.equal(activeArc.upcomingBeats[0].isCurrentMilestone, true);
        assert.equal(activeArc.upcomingBeats[0].fulfillment, 'The crew discovers the forged manifesto.');
        assert.equal(activeArc.upcomingBeats[1].id, 'ms_4');
        assert.equal(activeArc.upcomingBeats[1].spoiler, true);
        assert.deepEqual(activeArc.upcomingBeats[1].unlockAfter, ['ms_3']);

        assert.equal(activeArc.disclosedSecrets.length, 1);
        assert.equal(activeArc.disclosedSecrets[0].spoiler, false);
        assert.equal(activeArc.hiddenSecrets.length, 1);
        assert.equal(activeArc.hiddenSecrets[0].content, 'The harbor master forged the guild seal.');
        assert.equal(activeArc.hiddenSecrets[0].spoiler, true);

        assert.equal(activeArc.plantedClues.length, 1);
        assert.equal(activeArc.unplantedClues.length, 1);
        assert.equal(activeArc.unplantedClues[0].spoiler, true);
        assert.equal(activeArc.firedTriggers.length, 1);
        assert.equal(activeArc.unfiredTriggers.length, 1);
        assert.equal(activeArc.unfiredTriggers[0].spoiler, true);
        assert.equal(activeArc.creativeSeeds.spoiler, true);
        assert.equal(activeArc.creativeSeeds.provider, 'Oracle');

        // Status filter to completed arc has no spoilers, so spoiler_guardrail is omitted.
        const completedOnly = executeStoryArcArcs({ status: 'completed' });
        assert.equal(completedOnly.matchedArcs, 1);
        assert.equal(completedOnly.arcs[0].id, 'arc-done-5678');
        assert.equal(completedOnly.arcs[0].hasSpoilers, false);
        assert.equal('spoiler_guardrail' in completedOnly, false);

        // Status filter to abandoned.
        const abandonedOnly = executeStoryArcArcs({ status: 'abandoned' });
        assert.equal(abandonedOnly.matchedArcs, 1);
        assert.equal(abandonedOnly.arcs[0].id, 'arc-abandoned-9999');
        assert.equal(abandonedOnly.spoiler_guardrail, SPOILER_GUARDRAIL);

        // arc_id filter by exact ID, prefix, and title substring.
        assert.equal(executeStoryArcArcs({ arc_id: 'arc-active-1234' }).matchedArcs, 1);
        assert.equal(executeStoryArcArcs({ arc_id: 'arc-done' }).arcs[0].id, 'arc-done-5678');
        assert.equal(executeStoryArcArcs({ arc_id: 'harbor' }).arcs[0].id, 'arc-active-1234');

        // Invalid status returns explicit error.
        assert.ok(executeStoryArcArcs({ status: 'invalid' }).error);
    });

    it('defaults omitted arc status to active when determining hasSpoilers and spoiler_guardrail', () => {
        chat_metadata.story_arc = {
            version: 1,
            arcs: [
                {
                    id: 'arc-no-status',
                    title: 'Unstamped Arc',
                    beats: [
                        { id: 'b1', status: 'completed', pressure: 'Start', intention: 'Done.' },
                    ],
                    escalation: 'The rival faction prepares an ambush.',
                },
            ],
        };

        const result = executeStoryArcArcs({ status: 'active' });
        assert.equal(result.matchedArcs, 1);
        assert.equal(result.arcs[0].status, 'active');
        assert.equal(result.arcs[0].hasSpoilers, true);
        assert.equal(result.spoiler_guardrail, SPOILER_GUARDRAIL);
    });
});

describe('core/st-copilot — storyarc_knowledge', () => {
    beforeEach(resetState);
    afterEach(resetState);

    function seedKnowledgeLedger() {
        extension_settings[MODULE_NAME] = {
            enabled: true,
            knowledgeTracker: { enabled: true },
        };
        chat_metadata.story_arc = {
            version: 1,
            arcs: [],
            knowledge: {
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
                            hair: [{ value: 'short auburn', at: 6, messageId: 'm6' }],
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
            },
        };
    }

    it('handles empty state safely without mutating chat_metadata', () => {
        const result = executeStoryArcKnowledge();
        assert.equal('story_arc' in chat_metadata, false);
        assert.equal(result.hasData, false);
        assert.equal(result.section, 'summary');
        assert.equal(result.limit, 25);
        assert.deepEqual(result.counts, {
            characters: 0,
            facts: 0,
            publicFacts: 0,
            restrictedFacts: 0,
            retractedFacts: 0,
            sceneHistory: 0,
            meetings: 0,
        });
        assert.deepEqual(result.currentScene, { at: null, present: [] });
        assert.deepEqual(result.characters, []);
    });

    it('returns a compact summary by default with resolved names and counts', () => {
        seedKnowledgeLedger();
        const result = executeStoryArcKnowledge();
        assert.equal(result.section, 'summary');
        assert.equal(result.hasData, true);
        assert.equal(result.trackerEnabled, true);
        assert.equal(result.lastUpdatedAt, 24);
        assert.deepEqual(result.counts, {
            characters: 3,
            facts: 2,
            publicFacts: 1,
            restrictedFacts: 1,
            retractedFacts: 1,
            sceneHistory: 2,
            meetings: 2,
        });
        assert.deepEqual(result.currentScene, {
            at: 24,
            present: ['Mira Vance', 'Tomas Reed'],
            location: 'North Pier',
            time: 'Dusk',
            summary: 'Checking the rigging before departure.',
        });
        assert.deepEqual(result.characters.map(character => character.name), [
            'Mira Vance',
            'Tomas Reed',
            "Tomas Reed's brother",
        ]);
        // Internal noisy fields stay out of the output.
        assert.equal('updateLog' in result, false);
        assert.equal('reviewedMarks' in result, false);
        assert.equal('messageId' in result.currentScene, false);
    });

    it('returns detailed characters, facts, scenes, and meetings by section', () => {
        seedKnowledgeLedger();

        const chars = executeStoryArcKnowledge({ section: 'characters' });
        assert.equal(chars.characters.total, 3);
        const mira = chars.characters.items[0];
        assert.equal(mira.name, 'Mira Vance');
        assert.deepEqual(mira.aliases, ['Quartermaster']);
        assert.equal(mira.role, 'Ship quartermaster');
        assert.equal(mira.voiceAnchor, 'Clips her sentences and checks her ledger twice.');
        assert.deepEqual(mira.details, { role: 'Ship quartermaster', age: 'mid-30s' });
        assert.deepEqual(mira.appearance, { hair: 'short auburn' });
        assert.equal(mira.scenesSeen, 5);
        assert.equal(mira.lastSeenAt, 24);

        const facts = executeStoryArcKnowledge({ section: 'facts' });
        assert.equal(facts.facts.total, 2);
        assert.equal(facts.facts.items[0].status, 'restricted');
        assert.equal(facts.facts.items[0].fromSecret, true);
        assert.deepEqual(facts.facts.items[0].holders, [
            { name: 'Mira Vance', how: 'witnessed', at: 14 },
            { name: 'Tomas Reed', how: 'told', toldBy: 'Mira Vance', at: 16 },
        ]);
        assert.equal(facts.facts.items[1].status, 'public');

        const scenes = executeStoryArcKnowledge({ section: 'scenes' });
        assert.equal(scenes.scenes.current.location, 'North Pier');
        // History is returned newest first.
        assert.deepEqual(scenes.scenes.history.items.map(scene => scene.at), [18, 10]);
        assert.equal('messageId' in scenes.scenes.history.items[0], false);

        const meetings = executeStoryArcKnowledge({ section: 'meetings' });
        assert.deepEqual(meetings.meetings.items.map(meeting => meeting.at), [24, 10]);
        assert.deepEqual(meetings.meetings.items[0].participants, ['Mira Vance', 'Tomas Reed']);
        assert.equal(meetings.meetings.items[0].location, 'North Pier');
    });

    it('searches across all sections automatically when query is given without section', () => {
        seedKnowledgeLedger();
        const result = executeStoryArcKnowledge({ query: 'quartermaster' });
        assert.equal(result.section, 'all');
        assert.equal(result.characters.total, 1);
        assert.equal(result.characters.items[0].name, 'Mira Vance');
        assert.equal(result.facts.total, 0);
        assert.equal(result.scenes.current, null);
        assert.equal(result.scenes.history.total, 0);
        assert.equal(result.meetings.total, 0);

        const byHolder = executeStoryArcKnowledge({ query: 'compass' });
        assert.equal(byHolder.facts.total, 1);
        assert.equal(byHolder.facts.items[0].id, 'f1');

        const byLocation = executeStoryArcKnowledge({ query: 'market square' });
        assert.equal(byLocation.scenes.history.total, 1);
        assert.equal(byLocation.scenes.history.items[0].at, 10);

        const byParticipant = executeStoryArcKnowledge({ query: "tomas reed's brother" });
        assert.equal(byParticipant.meetings.total, 1);
        assert.equal(byParticipant.meetings.items[0].at, 10);
    });

    it('clamps limit to 1..100 and validates section names', () => {
        seedKnowledgeLedger();
        assert.equal(executeStoryArcKnowledge({ section: 'characters', limit: 0 }).limit, 1);
        assert.equal(executeStoryArcKnowledge({ section: 'characters', limit: 0 }).characters.items.length, 1);
        assert.equal(executeStoryArcKnowledge({ section: 'characters', limit: 0 }).characters.truncated, true);
        assert.equal(executeStoryArcKnowledge({ section: 'characters', limit: -10 }).limit, 1);
        assert.equal(executeStoryArcKnowledge({ section: 'characters', limit: 999 }).limit, 100);
        assert.equal(executeStoryArcKnowledge({ section: 'characters', limit: null }).limit, 25);
        assert.equal(executeStoryArcKnowledge({ section: 'characters', limit: 'abc' }).limit, 25);
        assert.ok(executeStoryArcKnowledge({ section: 'unknown' }).error);
    });
});
