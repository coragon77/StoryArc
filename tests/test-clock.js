import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { pauseArc, resumeArc, spotlightArc, reactivateArc } from '../lib/injection/clock.js';
import { calculatePhase } from '../lib/injection/pacing.js';
import { chat, chat_metadata } from './mocks/st-mocks.js';

function arc(id, tier, focus) {
    return { id, title: id, status: 'active', tier, focus, messageStart: 0, estimatedLength: 40, beats: [] };
}

describe('pauseArc / resumeArc — clock freeze', () => {
    beforeEach(() => {
        chat.length = 0;
        chat_metadata.story_arc = {
            version: 1,
            arcs: [{ ...arc('a', 'episode', 'normal'), messageStart: 88, pausedAt: null, lastFulfilledAt: 92 }],
            settings: {},
        };
    });

    function stored() {
        return chat_metadata.story_arc.arcs[0];
    }

    it('pauseArc records the chat length and writes focus paused', async () => {
        chat.length = 100;
        await pauseArc('a');
        assert.equal(stored().focus, 'paused');
        assert.equal(stored().pausedAt, 100);
        assert.equal(stored().messageStart, 88);
        assert.equal(stored().lastFulfilledAt, 92);
    });

    it('pausing an already paused arc keeps the original freeze point', async () => {
        chat.length = 100;
        await pauseArc('a');
        chat.length = 130;
        await pauseArc('a');
        assert.equal(stored().pausedAt, 100);
    });

    it('resumeArc shifts messageStart and lastFulfilledAt by the paused span and clears pausedAt', async () => {
        chat.length = 100;
        await pauseArc('a');
        chat.length = 115;
        await resumeArc('a', 'spotlight');
        assert.equal(stored().focus, 'spotlight');
        assert.equal(stored().pausedAt, null);
        assert.equal(stored().messageStart, 103);
        assert.equal(stored().lastFulfilledAt, 107);
    });

    it('resumeArc defaults to normal', async () => {
        chat.length = 100;
        await pauseArc('a');
        await resumeArc('a');
        assert.equal(stored().focus, 'normal');
    });

    it('resuming a never-paused arc writes the focus but leaves the clock alone', async () => {
        chat.length = 150;
        await resumeArc('a', 'spotlight');
        assert.equal(stored().focus, 'spotlight');
        assert.equal(stored().pausedAt, null);
        assert.equal(stored().messageStart, 88);
        assert.equal(stored().lastFulfilledAt, 92);
    });

    it('resuming twice in a row shifts the clock once', async () => {
        chat.length = 100;
        await pauseArc('a');
        chat.length = 115;
        await resumeArc('a');
        chat.length = 140;
        await resumeArc('a', 'spotlight');
        assert.equal(stored().focus, 'spotlight');
        assert.equal(stored().messageStart, 103);
        assert.equal(stored().lastFulfilledAt, 107);
    });

    it('resumes a migrated background arc, which has pausedAt but no lastFulfilledAt', async () => {
        chat_metadata.story_arc.arcs = [{ ...arc('old', 'episode', 'paused'), messageStart: 10, pausedAt: 50 }];
        chat.length = 70;
        await resumeArc('old');
        assert.equal(stored().focus, 'normal');
        assert.equal(stored().pausedAt, null);
        assert.equal(stored().messageStart, 30);
        assert.equal(stored().lastFulfilledAt, undefined);
    });

    it('pauseArc on an unknown arc changes nothing and does not throw', async () => {
        chat.length = 100;
        await pauseArc('nope');
        assert.equal(stored().focus, 'normal');
        assert.equal(stored().pausedAt, null);
        assert.equal(chat_metadata.story_arc.arcs.length, 1);
    });

    it('resumeArc on an unknown arc changes nothing', async () => {
        chat.length = 100;
        await resumeArc('nope');
        assert.equal(stored().messageStart, 88);
        assert.equal(stored().focus, 'normal');
    });
});

describe('spotlightArc — one arc in the spotlight', () => {
    beforeEach(() => {
        chat.length = 0;
        chat_metadata.story_arc = {
            version: 1,
            arcs: [
                { ...arc('lit', 'saga', 'spotlight'), pausedAt: null },
                { ...arc('quiet', 'act', 'normal'), pausedAt: null },
                { ...arc('done', 'saga', 'spotlight'), status: 'completed', pausedAt: null },
                { ...arc('off', 'saga', 'background'), pausedAt: null },
            ],
            settings: {},
        };
    });

    function focusOf(id) {
        return chat_metadata.story_arc.arcs.find(a => a.id === id).focus;
    }

    it('spotlights the arc and sends the previous spotlit arc back to normal', async () => {
        await spotlightArc('quiet');
        assert.equal(focusOf('quiet'), 'spotlight');
        assert.equal(focusOf('lit'), 'normal');
    });

    it('leaves arcs that are not active, and other focus values, alone', async () => {
        await spotlightArc('quiet');
        assert.equal(focusOf('done'), 'spotlight');
        assert.equal(focusOf('off'), 'background');
    });

    it('moves only the previously spotlit arc: a paused arc keeps its focus and its freeze point', async () => {
        chat_metadata.story_arc.arcs.push({ ...arc('resting', 'episode', 'paused'), pausedAt: 60, messageStart: 20 });
        chat.length = 130;
        await spotlightArc('quiet');
        const resting = chat_metadata.story_arc.arcs.find(a => a.id === 'resting');
        assert.equal(resting.focus, 'paused');
        assert.equal(resting.pausedAt, 60);
        assert.equal(resting.messageStart, 20);
        assert.equal(focusOf('off'), 'background');
        assert.equal(focusOf('lit'), 'normal');
    });

    it('keeps the arc spotlit when it already was, and its spotlight stamp as it was', async () => {
        chat_metadata.story_arc.arcs[0].spotlitAt = 12;
        chat.length = 40;
        await spotlightArc('lit');
        assert.equal(focusOf('lit'), 'spotlight');
        assert.equal(chat_metadata.story_arc.arcs[0].spotlitAt, 12);
    });

    it('stamps the chat length as spotlitAt on the arc it spotlights', async () => {
        chat.length = 75;
        await spotlightArc('quiet');
        assert.equal(chat_metadata.story_arc.arcs.find(a => a.id === 'quiet').spotlitAt, 75);
    });

    it('shifts the clock of a paused arc it spotlights', async () => {
        const quiet = chat_metadata.story_arc.arcs.find(a => a.id === 'quiet');
        Object.assign(quiet, { focus: 'paused', pausedAt: 100, messageStart: 40 });
        chat.length = 130;
        await spotlightArc('quiet');
        assert.equal(focusOf('quiet'), 'spotlight');
        assert.equal(quiet.pausedAt, null);
        assert.equal(quiet.messageStart, 70);
        assert.equal(focusOf('lit'), 'normal');
    });
});

describe('reactivateArc — a past arc comes back', () => {
    beforeEach(() => {
        chat.length = 300;
        chat_metadata.story_arc = {
            version: 1,
            arcs: [
                { ...arc('lit', 'episode', 'spotlight'), pausedAt: null },
                { ...arc('won', 'episode', 'spotlight'), status: 'completed', pausedAt: null, lastFulfilledAt: 140 },
                { ...arc('dropped', 'act', 'background'), status: 'abandoned', pausedAt: null, lastFulfilledAt: 90 },
            ],
            settings: {},
        };
    });

    function storedArc(id) {
        return chat_metadata.story_arc.arcs.find(a => a.id === id);
    }

    it('a completed arc is active again in normal focus, stamped at the chat length', async () => {
        await reactivateArc('dropped');
        assert.deepEqual(storedArc('dropped'), {
            id: 'dropped', title: 'dropped', status: 'active', tier: 'act', focus: 'normal',
            messageStart: 300, estimatedLength: 40, beats: [], pausedAt: null, lastFulfilledAt: 90, reactivatedAt: 300,
        });
    });

    it('a completed arc that was spotlit comes back normal; the spotlit arc keeps the spotlight', async () => {
        await reactivateArc('won');
        assert.deepEqual(storedArc('won'), {
            id: 'won', title: 'won', status: 'active', tier: 'episode', focus: 'normal',
            messageStart: 300, estimatedLength: 40, beats: [], pausedAt: null, lastFulfilledAt: 140, reactivatedAt: 300,
        });
        assert.equal(storedArc('lit').focus, 'spotlight');
    });

    it('an arc ended while paused is no longer paused, and its clock starts at the reactivation', async () => {
        Object.assign(storedArc('dropped'), { focus: 'paused', pausedAt: 250, messageStart: 60 });
        await reactivateArc('dropped');
        assert.equal(storedArc('dropped').focus, 'normal');
        assert.equal(storedArc('dropped').pausedAt, null);
        assert.equal(storedArc('dropped').messageStart, 300);
        assert.equal(storedArc('dropped').lastFulfilledAt, 140);
        assert.equal(storedArc('dropped').reactivatedAt, 300);
    });

    it('restarts the message count from reactivation while keeping the beats\' planned phase', async () => {
        const won = storedArc('won');
        won.beats = [{ id: 'b1', status: 'completed' }, { id: 'b2', status: 'completed' }];
        chat.length = 300;
        assert.equal(calculatePhase(won).phase, 'resolution');
        await reactivateArc('won');
        assert.deepEqual(calculatePhase(storedArc('won')), { phase: 'resolution', label: 'Resolution', messageCount: 0, messageRatio: 0 });
        chat.length = 320;
        assert.equal(calculatePhase(storedArc('won')).messageCount, 20);
    });

    it('moves the reactivated arc to the end of storage order', async () => {
        chat_metadata.story_arc.arcs = [
            { ...arc('old', 'episode', 'normal'), status: 'completed', pausedAt: null },
            { ...arc('running', 'episode', 'normal'), pausedAt: null },
        ];
        await reactivateArc('old');
        assert.deepEqual(chat_metadata.story_arc.arcs.map(a => a.id), ['running', 'old']);
    });

    it('an active arc is left as it is', async () => {
        await reactivateArc('lit');
        assert.deepEqual(storedArc('lit'), { ...arc('lit', 'episode', 'spotlight'), pausedAt: null });
    });
});

describe('resumeArc — the spotlight stamp shifts like the re-plan stamp', () => {
    it('only the part of the pause after the stamp shifts it', async () => {
        chat_metadata.story_arc = {
            version: 1,
            arcs: [{ ...arc('a', 'act', 'paused'), pausedAt: 200, spotlitAt: 150, messageStart: 100 }],
            settings: {},
        };
        chat.length = 230;
        await resumeArc('a');
        assert.equal(chat_metadata.story_arc.arcs[0].spotlitAt, 180);
    });
});

describe('resumeArc — the reactivation stamp shifts like the re-plan stamp', () => {
    it('only the part of the pause after the stamp shifts it', async () => {
        chat_metadata.story_arc = {
            version: 1,
            arcs: [{ ...arc('a', 'act', 'paused'), pausedAt: 200, reactivatedAt: 180, messageStart: 100 }],
            settings: {},
        };
        chat.length = 230;
        await resumeArc('a');
        assert.equal(chat_metadata.story_arc.arcs[0].reactivatedAt, 210);
    });
});
