import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
    isRetryableError,
    generateArc,
    prepareArc,
    callLlm,
    clearTemplateCache,
    registerInspirationProvider,
    unregisterInspirationProvider,
    listInspirationProviders,
    getActiveInspirationProvider,
    formatCreativeSeedsBlock,
    formatPlayerCharacterBlock,
} from '../lib/planning/generator.js';
import { extension_settings, ConnectionManagerRequestService } from '../tests/mocks/st-mocks.js';

describe('isRetryableError', () => {
    it('retries bad gateway responses', () => {
        assert.equal(isRetryableError('Got response status 502: Bad Gateway'), true);
    });

    it('retries timeouts', () => {
        assert.equal(isRetryableError('request failed ETIMEDOUT'), true);
    });

    it('retries empty responses (reasoning-only output)', () => {
        assert.equal(isRetryableError('Empty response from API '), true);
    });

    it('does not retry auth failures', () => {
        assert.equal(isRetryableError('Got response status 401: Unauthorized'), false);
    });

    it('does not retry unknown model errors', () => {
        assert.equal(isRetryableError('Got response status 400: model not found'), false);
    });

    it('does not retry an empty detail string', () => {
        assert.equal(isRetryableError(''), false);
    });
});

describe('callLlm profile choice', () => {
    it('without a profileId goes through the generation profile, whatever the tracker profile is', async () => {
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'profile-1', knowledgeTracker: { connectionProfile: 'tracker-profile' } };
        const originalSendRequest = ConnectionManagerRequestService.sendRequest;
        const sentProfileIds = [];
        ConnectionManagerRequestService.sendRequest = async (profileId) => {
            sentProfileIds.push(profileId);
            return () => (async function* () { yield { text: 'an answer' }; })();
        };
        try {
            await callLlm('PROMPT');
        } finally {
            ConnectionManagerRequestService.sendRequest = originalSendRequest;
            delete extension_settings.story_arc;
        }

        assert.deepEqual(sentProfileIds, ['profile-1']);
    });
});

// ─── Direct backend stream (no Connection Manager profile) ──────────────────
//
// The fallback path pipes the response body through SillyTavern's own
// EventSourceStream. That class cannot come from the shared mock, so this file
// registers one more loader hook: '/scripts/sse-stream.js' resolves to the real
// file of the local SillyTavern checkout (its two helper imports stubbed), and
// '/scripts/openai.js' to a stub carrying the chat API settings.

const SILLYTAVERN_SCRIPTS_DIR = process.env.SILLYTAVERN_SCRIPTS_DIR
    || '/opt/LLMS/silly_tavern/SillyTavern-Launcher/SillyTavern/public/scripts';
const sseStreamPath = `${SILLYTAVERN_SCRIPTS_DIR}/sse-stream.js`;
const sillyTavernAvailable = existsSync(sseStreamPath);

function moduleFromSource(source) {
    return `data:text/javascript,${encodeURIComponent(source)}`;
}

if (sillyTavernAvailable) {
    const openaiStub = moduleFromSource(`
        export const oai_settings = { temp_openai: 0.7, openai_max_tokens: 4096, chat_completion_source: 'openai' };
        export function getChatCompletionModel() { return 'test-model'; }
        // ST's per-source parser, reduced to the two shapes the tests send:
        // Google's candidates/parts and OpenAI's choices/delta.
        export function getStreamingReply(data, state, { chatCompletionSource = null } = {}) {
            if (chatCompletionSource === 'makersuite') {
                return data?.candidates?.[0]?.content?.parts?.filter(part => !part.thought)?.map(part => part.text)?.[0] || '';
            }
            return data?.choices?.[0]?.delta?.content || '';
        }
    `);
    const powerUserStub = moduleFromSource('export const power_user = {};');
    const utilsStub = moduleFromSource('export async function delay() {}');
    const sseStreamUrl = pathToFileURL(sseStreamPath).href;
    register(moduleFromSource(`
        export function resolve(specifier, context, nextResolve) {
            if (specifier === '/scripts/sse-stream.js') return { url: ${JSON.stringify(sseStreamUrl)}, shortCircuit: true };
            if (specifier === '/scripts/openai.js') return { url: ${JSON.stringify(openaiStub)}, shortCircuit: true };
            if (context.parentURL === ${JSON.stringify(sseStreamUrl)}) {
                if (specifier === './power-user.js') return { url: ${JSON.stringify(powerUserStub)}, shortCircuit: true };
                if (specifier === './utils.js') return { url: ${JSON.stringify(utilsStub)}, shortCircuit: true };
            }
            return nextResolve(specifier, context);
        }
    `));
}

const harvestedContext = {
    character: null,
    persona: { name: '', description: '' },
    lorebook: { constants: [], arcSummaries: [], recent: [] },
    chatHistory: [],
    existingArcs: [],
};

/** A fetch body that delivers the given strings as separate network chunks. */
function streamOfChunks(chunks) {
    const encoder = new TextEncoder();
    return new ReadableStream({
        start(controller) {
            for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
            controller.close();
        },
    });
}

/**
 * Replace fetch: the outline template only echoes the analysis, and each
 * backend call answers with the next queued list of chunks. Returns the
 * request bodies the backend received.
 */
function installFetch(backendReplies) {
    const backendRequests = [];
    globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('analyze-context.txt')) return new Response('ANALYZE');
        if (String(url).endsWith('generate-arc.txt')) return new Response('OUTLINE FROM: {{PHASE1_ANALYSIS}}');
        if (String(url).endsWith('check-plan.txt')) return new Response('CHECK: {{TRIGGERS}}');
        backendRequests.push(JSON.parse(init.body));
        return new Response(streamOfChunks(backendReplies.shift()));
    };
    return backendRequests;
}

describe('generateArc over the direct backend stream', { skip: !sillyTavernAvailable && `no SillyTavern checkout at ${SILLYTAVERN_SCRIPTS_DIR}` }, () => {
    it('sends the backend request with the caller\'s abort signal', async () => {
        const signalsSent = [];
        globalThis.fetch = async (url, init) => {
            if (String(url).endsWith('analyze-context.txt')) return new Response('ANALYZE');
            signalsSent.push(init.signal);
            return new Response(streamOfChunks(['data: {"choices":[{"delta":{"content":"The story stands at a crossroads."}}]}\n\n']));
        };
        const controller = new AbortController();
        const callbacks = { signal: controller.signal, isCancelled: () => controller.signal.aborted };

        await generateArc(harvestedContext, '', callbacks);

        assert.equal(signalsSent[0], controller.signal);
    });

    it('an abort while a failed call waits for its retry ends the call at once, the retry never sent', async () => {
        let backendCalls = 0;
        const controller = new AbortController();
        globalThis.fetch = async () => {
            backendCalls += 1;
            setTimeout(() => controller.abort(), 50);
            return new Response('Bad Gateway', { status: 504 });
        };

        // The first retry waits 2 s; an abort-aware wait settles long before that.
        const outcome = await Promise.race([
            callLlm('PROMPT', { signal: controller.signal }).then(() => 'resolved', err => err.name),
            new Promise(resolve => setTimeout(() => resolve('still waiting'), 500)),
        ]);

        assert.equal(outcome, 'AbortError');
        assert.equal(backendCalls, 1);
    });

    it('keeps a data line that arrives split across two network chunks', async () => {
        const backendRequests = installFetch([
            [
                'data: {"choices":[{"delta":{"content":"The story stands"}}]}\n\ndata: {"choices":[{"delta":{"con',
                'tent":" at a crossroads."}}]}\n\ndata: [DONE]\n\n',
            ],
            ['data: {"choices":[{"delta":{"content":"not json"}}]}\n\n'],
            ['data: {"choices":[{"delta":{"content":"still not json"}}]}\n\n'],
        ]);

        const result = await generateArc(harvestedContext, '');

        assert.equal(backendRequests[1].messages[0].content, 'OUTLINE FROM: The story stands at a crossroads.');
        // Two answers that are no JSON: the code the wizard words its failure by
        assert.equal(result.code, 'unparseable');
    });

    it('reads a Google (makersuite) stream through ST\'s per-source parser, skipping thoughts', async () => {
        const { oai_settings } = await import('/scripts/openai.js');
        oai_settings.chat_completion_source = 'makersuite';
        try {
            const backendRequests = installFetch([
                [
                    'data: {"candidates":[{"content":{"parts":[{"text":"weighing it","thought":true}]}}]}\n\n',
                    'data: {"candidates":[{"content":{"parts":[{"text":"The story stands"}]}}]}\n\n',
                    'data: {"candidates":[{"content":{"parts":[{"text":" at a crossroads."}]}}]}\n\n',
                ],
                ['data: {"candidates":[{"content":{"parts":[{"text":"not json"}]}}]}\n\n'],
                ['data: {"candidates":[{"content":{"parts":[{"text":"still not json"}]}}]}\n\n'],
            ]);

            await generateArc(harvestedContext, '');

            assert.equal(backendRequests[0].chat_completion_source, 'makersuite');
            assert.equal(backendRequests[1].messages[0].content, 'OUTLINE FROM: The story stands at a crossroads.');
        } finally {
            oai_settings.chat_completion_source = 'openai';
        }
    });

    it('fails with the API error an event carries', async () => {
        installFetch([
            ['data: {"error":{"message":"quota exceeded"}}\n\n'],
        ]);

        const result = await generateArc(harvestedContext, '');

        assert.deepEqual(result, { arc: null, error: 'API error: quota exceeded', code: 'failed' });
    });

    it('fails on a complete event that is not JSON instead of skipping it', async () => {
        installFetch([
            ['data: {"choices":[{"delta":{"content":"The story"}}]}\n\ndata: {"choices":[{"delta\n\n'],
        ]);

        const result = await generateArc(harvestedContext, '');

        assert.equal(result.arc, null);
        assert.match(result.error, /JSON/);
        assert.equal(result.code, 'failed');
    });

    /** One backend reply that streams the given text and ends. */
    const replyWith = text => [`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`];
    const plan = JSON.stringify({
        title: 'The Granary',
        premise: 'The valley is starving.',
        beats: [{ id: 'empty_carts', pressure: 'Carts leave at night.', intention: 'The tally was found short.' }],
        secrets: [{ id: 'guild_theft', content: 'The guild emptied the granary.', revealPhase: 'climax' }],
        triggers: [{ id: 'sacks_counted', condition: 'anyone counts the sacks', action: 'the clerk admits the guild emptied the granary' }],
    });

    it('sends the plan to the plan check and applies its rewrites and link', async () => {
        const backendRequests = installFetch([
            replyWith('The story stands at a crossroads.'),
            replyWith(plan),
            replyWith(JSON.stringify({
                revealed: [],
                rewrites: [
                    { kind: 'trigger', id: 'sacks_counted', text: 'the clerk goes pale and changes the subject' },
                    { kind: 'fulfillment', id: 'empty_carts', text: 'Someone has caught a cart leaving the granary at night.' },
                ],
                gates: [{ trigger: 'sacks_counted', secret: 'guild_theft' }],
            })),
        ]);

        const result = await generateArc(harvestedContext, '');

        assert.equal(backendRequests[2].messages[0].content, 'CHECK: - [sacks_counted] IF anyone counts the sacks → the clerk admits the guild emptied the granary');
        assert.deepEqual(result.arc.triggers.map(trigger => [trigger.action, trigger.secret]), [
            ['the clerk goes pale and changes the subject', 'guild_theft'],
        ]);
        assert.equal(result.arc.beats[0].intention, 'Someone has caught a cart leaving the granary at night.');
    });

    it('keeps the plan as generated when the plan check does not answer JSON', async () => {
        installFetch([
            replyWith('The story stands at a crossroads.'),
            replyWith(plan),
            replyWith('I could not decide.'),
        ]);

        const result = await generateArc(harvestedContext, '');

        assert.equal(result.error, null);
        assert.equal(result.arc.triggers[0].action, 'the clerk admits the guild emptied the granary');
        assert.equal(result.arc.beats[0].intention, 'The tally was found short.');
    });
});

// ─── Creative-seeds provider registry & Phase 2 hook ────────────────────────

describe('inspiration provider registry', () => {
    afterEach(() => {
        delete globalThis.storyArcInspirationProviders;
    });

    it('reads safely without creating globalThis.storyArcInspirationProviders when absent', () => {
        assert.equal(globalThis.storyArcInspirationProviders, undefined);
        assert.deepEqual(listInspirationProviders(), []);
        assert.equal(getActiveInspirationProvider(), null);
        assert.equal(getActiveInspirationProvider('any-id'), null);
        assert.equal(unregisterInspirationProvider('any-id'), false);
        assert.equal(globalThis.storyArcInspirationProviders, undefined);
    });

    it('registers, lists, resolves first valid provider, resolves by id, and unregisters', () => {
        const first = { id: 'seed-a', label: 'Oracle A', generateSeeds: async () => ({ text: 'a' }) };
        const second = { id: 'seed-b', label: 'Oracle B', generateSeeds: async () => ({ text: 'b' }) };

        assert.equal(registerInspirationProvider(first), first);
        assert.ok(globalThis.storyArcInspirationProviders instanceof Map);
        registerInspirationProvider(second);

        assert.deepEqual(listInspirationProviders(), [first, second]);
        assert.equal(getActiveInspirationProvider(), first);
        assert.equal(getActiveInspirationProvider('seed-b'), second);
        assert.equal(getActiveInspirationProvider('missing-id'), null);

        assert.equal(unregisterInspirationProvider('seed-a'), true);
        assert.equal(unregisterInspirationProvider('seed-a'), false);
        assert.equal(getActiveInspirationProvider(), second);
    });

    it('accepts providers pre-registered directly on globalThis before Story Arc runs', () => {
        const preRegistered = { id: 'early', label: 'Early Source', generateSeeds: async () => ({ text: 'seed' }) };
        const malformed = { id: 'broken', label: 'Broken', generateSeeds: 'not-a-function' };
        globalThis.storyArcInspirationProviders = new Map([
            ['broken', malformed],
            ['early', preRegistered],
        ]);

        assert.deepEqual(listInspirationProviders(), [preRegistered]);
        assert.equal(getActiveInspirationProvider(), preRegistered);
        assert.equal(getActiveInspirationProvider('broken'), null);
    });

    it('rejects invalid provider shapes on register', () => {
        for (const bad of [
            null,
            undefined,
            {},
            { id: '', label: 'X', generateSeeds: () => {} },
            { id: '   ', label: 'X', generateSeeds: () => {} },
            { id: 'ok', label: '', generateSeeds: () => {} },
            { id: 'ok', label: '   ', generateSeeds: () => {} },
            { id: 'ok', label: 'X', generateSeeds: 'nope' },
        ]) {
            assert.throws(() => registerInspirationProvider(bad), TypeError);
        }
        assert.equal(globalThis.storyArcInspirationProviders, undefined);
    });
});

describe('formatCreativeSeedsBlock', () => {
    it('returns an empty string when seedsText is empty, whitespace, or non-string', () => {
        assert.equal(formatCreativeSeedsBlock(''), '');
        assert.equal(formatCreativeSeedsBlock('   \n\t  '), '');
        assert.equal(formatCreativeSeedsBlock(null), '');
        assert.equal(formatCreativeSeedsBlock(undefined), '');
    });

    it('formats seeds with binding hierarchy, selective fit, transposition, naming, and rule constraints', () => {
        const block = formatCreativeSeedsBlock('  Tension: A debtor holds leverage over the auditor.  ');

        assert.ok(block.startsWith('== CREATIVE SEEDS (optional inspiration — transpose to this setting) ==\n'));
        assert.ok(block.endsWith('\n\n'));
        assert.ok(block.includes('Tension: A debtor holds leverage over the auditor.'));
        assert.ok(block.includes('GENRE'));
        assert.ok(block.includes("AUTHOR'S CREATIVE DIRECTION"));
        assert.ok(block.includes("AUTHOR'S ANSWERS"));
        assert.ok(block.includes('CAST'));
        assert.ok(block.includes('ONE PLOT THREAD'));
        assert.ok(block.includes('PLAN THE WORLD, NOT THE PLAYER CHARACTER'));
        assert.ok(block.includes('freely drop any seed'));
        assert.ok(block.includes('era, technology, magic/mundane rules, institutions, titles, vocabulary, social register'));
        assert.ok(block.includes('name candidates'));
        assert.ok(block.includes('never collide with CAST'));
        assert.match(block, /never mention.*seeds.*tables.*prompts.*oracles/i);
        assert.ok(block.includes('<=25 words'));
    });
});

describe('generateArc creative-seeds hook', () => {
    const originalFetch = globalThis.fetch;
    const originalSendRequest = ConnectionManagerRequestService.sendRequest;
    const originalWarn = console.warn;

    const validPlanJson = JSON.stringify({
        title: 'The Audit',
        premise: 'An unexpected audit puts the harbor syndicate on edge.',
        worldFacts: ['Harbor inspectors answer to the port board, not the syndicate.'],
        beats: [{ id: 'ledger_hold', pressure: 'An inspector threatens to freeze the wharf accounts.', intention: 'The wharf accounts were frozen on record.' }],
        secrets: [{ id: 'silent_partner', content: 'The auditor is quietly paying off the syndicate clerk to bury one cargo.', revealPhase: 'climax', holders: ['Noor'] }],
        triggers: [{ id: 'cargo_named', condition: 'anyone asks about the missing manifest', action: 'the clerk abruptly closes the ledger and names the silent partner' }],
    });

    function setupProfileMock(replies) {
        const sentPrompts = [];
        const queue = [...replies];
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'gen-profile-42' };
        ConnectionManagerRequestService.sendRequest = async (_profileId, messages) => {
            sentPrompts.push(messages[0].content);
            const text = queue.shift();
            if (typeof text === 'undefined') throw new Error('Unexpected extra LLM call');
            return () => (async function* () { yield { text }; })();
        };
        globalThis.fetch = async (url) => {
            const urlText = String(url);
            if (urlText.endsWith('analyze-context.txt')) return new Response('ANALYZE');
            if (urlText.endsWith('ask-questions.txt')) return new Response('QUESTIONS: {{USER_DIRECTION}}');
            if (urlText.endsWith('generate-arc.txt')) return new Response('OUTLINE\n{{ARC_DIRECTIVES}}\n{{CREATIVE_SEEDS_BLOCK}}{{ARC_SO_FAR}}END');
            if (urlText.endsWith('check-plan.txt')) return new Response('CHECK: {{TRIGGERS}}');
            throw new Error(`Unexpected fetch ${urlText}`);
        };
        clearTemplateCache();
        return sentPrompts;
    }

    afterEach(() => {
        delete globalThis.storyArcInspirationProviders;
        delete extension_settings.story_arc;
        ConnectionManagerRequestService.sendRequest = originalSendRequest;
        globalThis.fetch = originalFetch;
        console.warn = originalWarn;
        clearTemplateCache();
    });

    it('skips the provider and keeps the outline prompt byte-identical when useInspiration is false or omitted', async () => {
        let called = false;
        registerInspirationProvider({
            id: 'test-seeds',
            label: 'Test Seeds',
            generateSeeds: async () => {
                called = true;
                return { text: 'Should never appear' };
            },
        });

        const progressEvents = [];
        const promptsWithProvider = setupProfileMock([
            'Analysis complete.',
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        await generateArc(harvestedContext, 'Audit the docks', { onProgress: (phase, msg) => progressEvents.push([phase, msg]) });

        assert.equal(called, false);
        assert.equal(progressEvents.some(([phase]) => phase === 'seeds'), false);

        delete globalThis.storyArcInspirationProviders;
        const promptsWithoutProvider = setupProfileMock([
            'Analysis complete.',
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        await generateArc(harvestedContext, 'Audit the docks');

        assert.equal(promptsWithProvider[1], promptsWithoutProvider[1]);
        assert.equal(promptsWithProvider[1], 'OUTLINE\n\nEND');
    });

    it('continues with a byte-identical prompt when useInspiration is true but no provider is registered', async () => {
        const sentPrompts = setupProfileMock([
            'Analysis complete.',
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);

        const result = await generateArc(harvestedContext, 'Audit the docks', {}, { useInspiration: true });

        assert.equal(result.error, null);
        assert.equal(sentPrompts[1], 'OUTLINE\n\nEND');
    });

    it('does not call the provider during prepareArc (Phase 1 or Questions)', async () => {
        let seedCalls = 0;
        registerInspirationProvider({
            id: 'test-seeds',
            label: 'Test Seeds',
            generateSeeds: async () => {
                seedCalls += 1;
                return { text: 'secret seed' };
            },
        });
        setupProfileMock([
            'Analysis complete.',
            JSON.stringify({ questions: [{ question: 'How tense?', suggestions: ['Quiet'] }] }),
        ]);

        const prepared = await prepareArc(harvestedContext, 'Audit the docks', {}, { useInspiration: true });

        assert.equal(seedCalls, 0);
        assert.equal(prepared.questions.length, 1);
    });

    it('calls the provider right before Phase 2 with full request payload, injects seeds, and still runs Phase 3', async () => {
        const events = [];
        const receivedRequests = [];
        registerInspirationProvider({
            id: 'test-seeds',
            label: 'Test Seeds',
            generateSeeds: async (request) => {
                events.push('seeds:start');
                receivedRequests.push(request);
                return { text: 'Complication: A loyal clerk keeps a second ledger.', count: 1 };
            },
        });

        const sentPrompts = setupProfileMock([
            'Harbor tensions are rising.',
            validPlanJson,
            JSON.stringify({
                revealed: [],
                rewrites: [{ kind: 'trigger', id: 'cargo_named', text: 'the clerk snaps the ledger shut and avoids eye contact' }],
                gates: [{ trigger: 'cargo_named', secret: 'silent_partner' }],
            }),
        ]);
        const controller = new AbortController();
        const contextWithCast = {
            ...harvestedContext,
            cast: [{ name: 'Noor', aliases: ['Harbor Clerk'], details: { role: 'clerk' } }],
        };
        const onProgress = (phase, message) => {
            events.push(`${phase}:${message}`);
        };

        const result = await generateArc(contextWithCast, '  Audit the docks  ', { onProgress, signal: controller.signal }, {
            useInspiration: true,
            genre: 'Noir thriller',
            themeSeeds: 'loyalty, complicity',
            tier: 'act',
            authorAnswers: [
                { question: 'How dark?', answer: 'Grim but grounded.' },
                { question: 'Ignored?', answer: '   ' },
            ],
        });

        assert.equal(result.error, null);
        assert.equal(receivedRequests.length, 1);
        assert.deepEqual(receivedRequests[0], {
            analysis: 'Harbor tensions are rising.',
            userDirection: 'Audit the docks',
            genre: 'Noir thriller',
            themeSeeds: 'loyalty, complicity',
            tier: 'act',
            authorAnswers: [{ question: 'How dark?', answer: 'Grim but grounded.' }],
            cast: contextWithCast.cast,
            isReplan: false,
            currentPremise: '',
            generationProfileId: 'gen-profile-42',
            signal: controller.signal,
            onProgress,
        });

        const phase1Idx = events.findIndex(e => e.startsWith('phase1:'));
        const seedsProgressIdx = events.indexOf('seeds:Drawing creative seeds...');
        const seedsStartIdx = events.indexOf('seeds:start');
        const phase2Idx = events.findIndex(e => e.startsWith('phase2:'));
        const phase3Idx = events.findIndex(e => e.startsWith('phase3:'));
        assert.ok(phase1Idx < seedsProgressIdx && seedsProgressIdx < seedsStartIdx && seedsStartIdx < phase2Idx && phase2Idx < phase3Idx, `unexpected order: ${events.join(' -> ')}`);

        assert.ok(sentPrompts[1].includes('== CREATIVE SEEDS (optional inspiration — transpose to this setting) =='));
        assert.ok(sentPrompts[1].includes('Complication: A loyal clerk keeps a second ledger.'));
        // Phase 3 plan check still runs over the seeded arc
        assert.equal(result.arc.triggers[0].action, 'the clerk snaps the ledger shut and avoids eye contact');
        assert.equal(result.arc.triggers[0].secret, 'silent_partner');
    });

    it('passes isReplan and currentPremise when re-planning an existing arc', async () => {
        let seenRequest = null;
        registerInspirationProvider({
            id: 'test-seeds',
            label: 'Test Seeds',
            generateSeeds: async (request) => {
                seenRequest = request;
                return { text: 'Twist: An old ally sold the seal.' };
            },
        });
        setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);

        const reviseArc = {
            id: 'arc_1',
            title: 'The Audit',
            premise: 'The harbor syndicate faces an audit.',
            tier: 'episode',
            focus: 'normal',
            beats: [{ id: 'b1', status: 'completed', pressure: 'p', intention: 'i' }],
            secrets: [],
            foreshadowing: [],
            triggers: [],
            messageStart: 0,
        };
        await generateArc(harvestedContext, 'Push deeper', {}, {
            analysis: 'Existing analysis.',
            reviseArc,
            useInspiration: true,
        });

        assert.equal(seenRequest.isReplan, true);
        assert.equal(seenRequest.currentPremise, 'The harbor syndicate faces an audit.');
        assert.equal(seenRequest.analysis, 'Existing analysis.');
    });

    it('selects an explicit inspirationProviderId and skips when that id is missing', async () => {
        const calls = [];
        registerInspirationProvider({ id: 'first', label: 'First', generateSeeds: async () => { calls.push('first'); return { text: 'first seed' }; } });
        registerInspirationProvider({ id: 'second', label: 'Second', generateSeeds: async () => { calls.push('second'); return { text: 'second seed' }; } });

        const sentPrompts = setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        await generateArc(harvestedContext, 'Dir', {}, { analysis: 'A', useInspiration: true, inspirationProviderId: 'second' });
        assert.deepEqual(calls, ['second']);
        assert.ok(sentPrompts[0].includes('second seed'));

        const sentPromptsMissing = setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        await generateArc(harvestedContext, 'Dir', {}, { analysis: 'A', useInspiration: true, inspirationProviderId: 'nonexistent' });
        assert.deepEqual(calls, ['second']);
        assert.equal(sentPromptsMissing[0], 'OUTLINE\n\nEND');
    });

    it('reuses the same drawn seeds on a JSON-parse retry without re-rolling', async () => {
        let seedCalls = 0;
        registerInspirationProvider({
            id: 'test-seeds',
            label: 'Test Seeds',
            generateSeeds: async () => {
                seedCalls += 1;
                return { text: `Roll #${seedCalls}: Hidden debt.` };
            },
        });
        const sentPrompts = setupProfileMock([
            'not json at all',
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);

        const result = await generateArc(harvestedContext, 'Dir', {}, { analysis: 'A', useInspiration: true });

        assert.equal(result.error, null);
        assert.equal(seedCalls, 1);
        assert.ok(sentPrompts[0].includes('Roll #1: Hidden debt.'));
        assert.ok(sentPrompts[1].includes('Roll #1: Hidden debt.'));
    });

    it('fails open when the provider throws (logs warning, emits seeds-skipped without raw error text, continues Phase 2 without seeds)', async () => {
        const warnings = [];
        console.warn = (...args) => warnings.push(args);
        registerInspirationProvider({
            id: 'flaky',
            label: 'Flaky',
            generateSeeds: async () => {
                throw new Error('provider boom');
            },
        });
        const sentPrompts = setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        const progressEvents = [];

        const result = await generateArc(harvestedContext, 'Dir', {
            onProgress: (phase, msg) => progressEvents.push([phase, msg]),
        }, { analysis: 'A', useInspiration: true });

        assert.equal(result.error, null);
        assert.equal(sentPrompts[0], 'OUTLINE\n\nEND');
        assert.ok(warnings.length >= 1);
        assert.ok(progressEvents.some(([phase, msg]) => phase === 'seeds-skipped' && msg === 'Creative seeds skipped — planning without them'));
        assert.equal(progressEvents.some(([phase]) => phase === 'retry'), false);
        assert.equal(progressEvents.some(([, msg]) => msg.includes('provider boom')), false);
    });

    it('fails open when the provider returns null, empty, whitespace, or non-string text (logs warning and emits seeds-skipped)', async () => {
        for (const reply of [null, undefined, {}, { text: '' }, { text: '   ' }, { text: 42 }]) {
            const warnings = [];
            console.warn = (...args) => warnings.push(args);
            const progressEvents = [];
            registerInspirationProvider({
                id: 'empty',
                label: 'Empty',
                generateSeeds: async () => reply,
            });
            const sentPrompts = setupProfileMock([
                validPlanJson,
                JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
            ]);

            const result = await generateArc(harvestedContext, 'Dir', {
                onProgress: (phase, msg) => progressEvents.push([phase, msg]),
            }, { analysis: 'A', useInspiration: true });

            assert.equal(result.error, null);
            assert.equal(sentPrompts[0], 'OUTLINE\n\nEND');
            assert.ok(warnings.length >= 1, `expected warning for reply ${JSON.stringify(reply)}`);
            assert.ok(
                progressEvents.some(([phase, msg]) => phase === 'seeds-skipped' && msg === 'Creative seeds skipped — planning without them'),
                `expected seeds-skipped progress for reply ${JSON.stringify(reply)}`,
            );
            assert.equal(progressEvents.some(([phase]) => phase === 'retry'), false);
        }
    });

    it('cancels cleanly without running Phase 2 when aborted while generateSeeds is running', async () => {
        const controller = new AbortController();
        registerInspirationProvider({
            id: 'slow',
            label: 'Slow',
            generateSeeds: async ({ signal }) => {
                controller.abort();
                assert.equal(signal.aborted, true);
                return { text: 'late seed' };
            },
        });
        const sentPrompts = setupProfileMock([]);

        const result = await generateArc(harvestedContext, 'Dir', {
            signal: controller.signal,
            isCancelled: () => controller.signal.aborted,
        }, { analysis: 'A', useInspiration: true });

        assert.deepEqual(result, { arc: null, error: 'Cancelled', code: 'cancelled' });
        assert.equal(sentPrompts.length, 0);
    });

    it('cancels cleanly when generateSeeds throws after abort', async () => {
        const controller = new AbortController();
        const warnings = [];
        console.warn = (...args) => warnings.push(args);
        registerInspirationProvider({
            id: 'abort-throw',
            label: 'Abort Throw',
            generateSeeds: async () => {
                controller.abort();
                throw new DOMException('Aborted', 'AbortError');
            },
        });
        const sentPrompts = setupProfileMock([]);

        const result = await generateArc(harvestedContext, 'Dir', {
            signal: controller.signal,
            isCancelled: () => controller.signal.aborted,
        }, { analysis: 'A', useInspiration: true });

        assert.deepEqual(result, { arc: null, error: 'Cancelled', code: 'cancelled' });
        assert.equal(sentPrompts.length, 0);
        assert.equal(warnings.length, 0);
    });

    it('stamps arc.creativeSeeds with provider label and text on a new seeded arc (surviving Phase 3)', async () => {
        const seedText = 'Complication: A loyal clerk keeps a second ledger.';
        registerInspirationProvider({
            id: 'test-seeds',
            label: 'Test Seeds',
            generateSeeds: async () => ({ text: seedText }),
        });
        setupProfileMock([
            validPlanJson,
            JSON.stringify({
                revealed: [],
                rewrites: [{ kind: 'trigger', id: 'cargo_named', text: 'the clerk closes the ledger quietly' }],
                gates: [{ trigger: 'cargo_named', secret: 'silent_partner' }],
            }),
        ]);

        const result = await generateArc(harvestedContext, 'Audit the docks', {}, {
            analysis: 'A',
            useInspiration: true,
        });

        assert.equal(result.error, null);
        assert.deepEqual(result.arc.creativeSeeds, {
            provider: 'Test Seeds',
            text: seedText,
        });
        assert.equal(result.arc.triggers[0].action, 'the clerk closes the ledger quietly');
    });

    it('omits arc.creativeSeeds on a new unseeded arc and when the provider returns blank or throws', async () => {
        setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        const unseeded = await generateArc(harvestedContext, 'Audit the docks', {}, { analysis: 'A' });
        assert.equal(unseeded.error, null);
        assert.equal(unseeded.arc.creativeSeeds, undefined);
        assert.equal('creativeSeeds' in unseeded.arc, false);

        console.warn = () => {};
        registerInspirationProvider({
            id: 'blank-seeds',
            label: 'Blank Seeds',
            generateSeeds: async () => ({ text: '   ' }),
        });
        setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        const blank = await generateArc(harvestedContext, 'Audit the docks', {}, { analysis: 'A', useInspiration: true });
        assert.equal(blank.error, null);
        assert.equal(blank.arc.creativeSeeds, undefined);
        assert.equal('creativeSeeds' in blank.arc, false);

        registerInspirationProvider({
            id: 'failing-seeds',
            label: 'Failing Seeds',
            generateSeeds: async () => {
                throw new Error('temporary failure');
            },
        });
        setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        const failed = await generateArc(harvestedContext, 'Audit the docks', {}, { analysis: 'A', useInspiration: true });
        assert.equal(failed.error, null);
        assert.equal(failed.arc.creativeSeeds, undefined);
        assert.equal('creativeSeeds' in failed.arc, false);
    });

    it('replaces arc.creativeSeeds when a re-plan draws new seeds', async () => {
        registerInspirationProvider({
            id: 'new-provider',
            label: 'Second Source',
            generateSeeds: async () => ({ text: 'Twist: The port board buried an earlier report.' }),
        });
        setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);

        const reviseArc = {
            id: 'arc_1',
            title: 'The Audit',
            premise: 'The harbor syndicate faces an audit.',
            tier: 'episode',
            focus: 'normal',
            beats: [{ id: 'b1', status: 'completed', pressure: 'p', intention: 'i' }],
            secrets: [],
            foreshadowing: [],
            triggers: [],
            messageStart: 0,
            creativeSeeds: { provider: 'First Source', text: 'Old seed text.' },
        };

        const result = await generateArc(harvestedContext, 'Push deeper', {}, {
            analysis: 'Existing analysis.',
            reviseArc,
            useInspiration: true,
        });

        assert.equal(result.error, null);
        assert.deepEqual(result.arc.creativeSeeds, {
            provider: 'Second Source',
            text: 'Twist: The port board buried an earlier report.',
        });
    });

    it('preserves reviseArc.creativeSeeds when a re-plan runs without drawing new seeds', async () => {
        const previousSeeds = { provider: 'First Source', text: 'Old seed text.' };
        const reviseArc = {
            id: 'arc_1',
            title: 'The Audit',
            premise: 'The harbor syndicate faces an audit.',
            tier: 'episode',
            focus: 'normal',
            beats: [{ id: 'b1', status: 'completed', pressure: 'p', intention: 'i' }],
            secrets: [],
            foreshadowing: [],
            triggers: [],
            messageStart: 0,
            creativeSeeds: previousSeeds,
        };

        setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        const unseededReplan = await generateArc(harvestedContext, 'Push deeper', {}, {
            analysis: 'Existing analysis.',
            reviseArc,
        });

        assert.equal(unseededReplan.error, null);
        assert.deepEqual(unseededReplan.arc.creativeSeeds, previousSeeds);

        console.warn = () => {};
        registerInspirationProvider({
            id: 'blank-replan',
            label: 'Second Source',
            generateSeeds: async () => ({ text: '' }),
        });
        setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);
        const blankReplan = await generateArc(harvestedContext, 'Push deeper', {}, {
            analysis: 'Existing analysis.',
            reviseArc,
            useInspiration: true,
        });

        assert.equal(blankReplan.error, null);
        assert.deepEqual(blankReplan.arc.creativeSeeds, previousSeeds);
    });
});

// ─── Player character identity threading (#114) ─────────────────────────────

describe('formatPlayerCharacterBlock', () => {
    it('returns empty string for null, undefined, blank persona, and default User without description', () => {
        assert.equal(formatPlayerCharacterBlock(null), '');
        assert.equal(formatPlayerCharacterBlock(undefined), '');
        assert.equal(formatPlayerCharacterBlock({}), '');
        assert.equal(formatPlayerCharacterBlock({ name: '', description: '' }), '');
        assert.equal(formatPlayerCharacterBlock({ name: 'User', description: '' }), '');
        assert.equal(formatPlayerCharacterBlock({ name: 'User', description: '   \n\t ' }), '');
    });

    it('renders == PLAYER CHARACTER == with Name and Description for a real persona', () => {
        const block = formatPlayerCharacterBlock({ name: 'Ellie', description: 'Ellie Masters, a rookie hero in Halcyon.' });
        assert.equal(block, `== PLAYER CHARACTER ==
This is the character played by the user. Plan the world and NPCs around them; never script their choices, feelings, or inner decisions.

Name: Ellie
Description: Ellie Masters, a rookie hero in Halcyon.

`);
    });

    it('renders for a real name even with an empty description', () => {
        const block = formatPlayerCharacterBlock({ name: 'Ellie', description: '' });
        assert.ok(block.startsWith('== PLAYER CHARACTER ==\n'));
        assert.ok(block.includes('Name: Ellie\nDescription: '));
    });

    it('renders when name is default User but description is non-empty', () => {
        const block = formatPlayerCharacterBlock({ name: 'User', description: 'Ellie Masters, codename Dice.' });
        assert.ok(block.startsWith('== PLAYER CHARACTER ==\n'));
        assert.ok(block.includes('Name: User\nDescription: Ellie Masters, codename Dice.'));
    });
});

describe('generateArc player character identity threading (#114)', () => {
    const originalFetch = globalThis.fetch;
    const originalSendRequest = ConnectionManagerRequestService.sendRequest;

    const validPlanJson = JSON.stringify({
        title: 'The Audit',
        premise: 'An unexpected audit puts the harbor syndicate on edge.',
        worldFacts: ['Harbor inspectors answer to the port board.'],
        beats: [{ id: 'ledger_hold', pressure: 'An inspector threatens to freeze the wharf accounts.', intention: 'The wharf accounts were frozen on record.' }],
        secrets: [],
        triggers: [],
    });

    function setupProfileMock(replies) {
        const sentPrompts = [];
        const queue = [...replies];
        extension_settings.story_arc = { enabled: true, defaultConnectionProfile: 'gen-profile-42' };
        ConnectionManagerRequestService.sendRequest = async (_profileId, messages) => {
            sentPrompts.push(messages[0].content);
            const text = queue.shift();
            return () => (async function* () { yield { text }; })();
        };
        globalThis.fetch = async (url) => {
            const urlText = String(url);
            if (urlText.endsWith('analyze-context.txt')) return new Response('ANALYZE');
            if (urlText.endsWith('generate-arc.txt')) return new Response('OUTLINE\n{{PLAYER_CHARACTER_BLOCK}}END');
            if (urlText.endsWith('check-plan.txt')) return new Response('CHECK PC: {{PLAYER_CHARACTER}}');
            throw new Error(`Unexpected fetch ${urlText}`);
        };
        clearTemplateCache();
        return sentPrompts;
    }

    afterEach(() => {
        delete extension_settings.story_arc;
        ConnectionManagerRequestService.sendRequest = originalSendRequest;
        globalThis.fetch = originalFetch;
        clearTemplateCache();
    });

    it('passes player character identity into Phase 2 and Plan Check', async () => {
        const sentPrompts = setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);

        const result = await generateArc(
            { ...harvestedContext, persona: { name: 'Ellie', description: 'Ellie Masters, rookie hero.' } },
            'Audit the docks',
            {},
            { analysis: 'Analysis.' },
        );

        assert.equal(result.error, null);
        assert.ok(sentPrompts[0].includes('== PLAYER CHARACTER ==\n'));
        assert.ok(sentPrompts[0].includes('Name: Ellie\nDescription: Ellie Masters, rookie hero.'));
        assert.equal(sentPrompts[1], 'CHECK PC: Ellie — Ellie Masters, rookie hero.');
    });

    it('omits PC block in Phase 2 and marks (not specified) in Plan Check for empty default User', async () => {
        const sentPrompts = setupProfileMock([
            validPlanJson,
            JSON.stringify({ revealed: [], rewrites: [], gates: [] }),
        ]);

        const result = await generateArc(
            { ...harvestedContext, persona: { name: 'User', description: '' } },
            'Audit the docks',
            {},
            { analysis: 'Analysis.' },
        );

        assert.equal(result.error, null);
        assert.equal(sentPrompts[0], 'OUTLINE\nEND');
        assert.equal(sentPrompts[1], 'CHECK PC: (not specified)');
    });
});
