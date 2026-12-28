import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Both this file and pacing.js import chat from '/script.js', which the
// ESM loader resolves to the same mock module — so they share the same array.
import { chat } from '/script.js';
import { calculatePhase, getPacingDirective } from '../lib/injection/pacing.js';
import { createDefaultArc } from '../lib/core/constants.js';

/** The arc's phase with the mock chat holding `length` messages. */
function phaseAtChatLength(arc, length) {
    chat.length = 0;
    for (let i = 0; i < length; i++) chat.push({});
    try {
        return calculatePhase(arc).phase;
    } finally {
        chat.length = 0;
    }
}

describe('calculatePhase', () => {
    it('returns setup for a fresh arc with no completed beats', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 40,
            beats: [
                { id: 'b1', status: 'active', phase: 'setup', optional: false },
                { id: 'b2', status: 'pending', phase: 'climax', optional: false },
            ],
        });
        chat.length = 0;
        const { phase } = calculatePhase(arc);
        assert.equal(phase, 'setup');
    });

    it('returns resolution when all beats completed and messages exceeded', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 10,
            beats: [
                { id: 'b1', status: 'completed', optional: false },
                { id: 'b2', status: 'completed', optional: false },
            ],
        });
        chat.length = 0;
        for (let i = 0; i < 15; i++) chat.push({});
        const { phase } = calculatePhase(arc);
        assert.equal(phase, 'resolution');
        chat.length = 0;
    });

    it('is in resolution once every non-optional beat is closed, whatever an optional one does', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 100,
            beats: [
                { id: 'b1', status: 'completed', phase: 'setup', optional: false },
                { id: 'b2', status: 'pending', phase: 'development', optional: true },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 100), 'resolution');
    });

    it('puts an episode in its active beat\'s planned phase without holding it back by message count', () => {
        // 5 of 100 messages (0.05) would have been setup under the old message brake,
        // but episodes take their phase directly from plannedPhase like acts and sagas.
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 100,
            beats: [
                { id: 'b1', status: 'completed', phase: 'setup', optional: false },
                { id: 'b2', status: 'active', phase: 'escalation', optional: false },
                { id: 'b3', status: 'pending', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 5), 'escalation');
        assert.equal(phaseAtChatLength(arc, 60), 'escalation');
    });

    it('reaches resolution for an episode once every non-optional beat is closed, even at message 0', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 20,
            beats: [
                { id: 'b1', status: 'skipped', phase: 'setup', optional: false },
                { id: 'b2', status: 'completed', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 0), 'resolution');
    });

    it('counts a skipped episode beat\'s phase as reached and never goes backwards', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 20,
            beats: [
                { id: 'b1', status: 'skipped', phase: 'escalation', optional: false },
                { id: 'b2', status: 'completed', phase: 'development', optional: false },
                { id: 'b3', status: 'pending', phase: 'development', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 2), 'escalation');
    });

    it('holds an episode back by its active beat: a setup beat keeps it in setup late in the count', () => {
        // 60 of 100 messages (0.6) would be escalation.
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 100,
            beats: [
                { id: 'b1', status: 'active', phase: 'setup', optional: false },
                { id: 'b2', status: 'pending', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 60), 'setup');
    });

    it('keeps the completed beat\'s phase in the gap before the next scene beat is active', () => {
        const arc = createDefaultArc({
            messageStart: 0,
            estimatedLength: 100,
            beats: [
                { id: 'b1', status: 'completed', phase: 'development', optional: false },
                { id: 'b2', status: 'pending', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 60), 'development');
    });

    it('puts an act in its current milestone\'s planned phase: six milestones, one closed, the second planned for development', () => {
        // The Luther Arkwright act: one of six closed is 0.17, which the old
        // count read as setup and so hid the second milestone's secret.
        const arc = createDefaultArc({
            tier: 'act',
            messageStart: 8,
            estimatedLength: 110,
            beats: [
                { id: 'm1', status: 'completed', phase: 'setup', optional: false },
                { id: 'm2', status: 'active', phase: 'development', optional: false },
                { id: 'm3', status: 'active', phase: 'development', optional: false },
                { id: 'm4', status: 'active', phase: 'escalation', optional: false },
                { id: 'm5', status: 'active', phase: 'escalation', optional: false },
                { id: 'm6', status: 'active', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 50), 'development');
    });

    it('does not hold an act back by its message count', () => {
        // 2 of 110 messages (0.02) is setup by the message count.
        const arc = createDefaultArc({
            tier: 'act',
            messageStart: 0,
            estimatedLength: 110,
            beats: [
                { id: 'm1', status: 'completed', phase: 'setup', optional: false },
                { id: 'm2', status: 'active', phase: 'escalation', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 2), 'escalation');
    });

    it('lets an act of three milestones reach the climax while its last one is open', () => {
        // Two of three closed is 0.67, which the old count read as escalation.
        const arc = createDefaultArc({
            tier: 'act',
            messageStart: 0,
            estimatedLength: 60,
            beats: [
                { id: 'm1', status: 'completed', phase: 'setup', optional: false },
                { id: 'm2', status: 'completed', phase: 'escalation', optional: false },
                { id: 'm3', status: 'active', phase: 'climax', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 30), 'climax');
    });

    it('never goes backwards: a current milestone planned for an earlier phase keeps the phase already reached', () => {
        const arc = createDefaultArc({
            tier: 'saga',
            messageStart: 0,
            estimatedLength: 400,
            beats: [
                { id: 'm1', status: 'completed', phase: 'setup', optional: false },
                { id: 'm2', status: 'completed', phase: 'escalation', optional: false },
                { id: 'm3', status: 'active', phase: 'development', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 200), 'escalation');
    });

    it('counts a beat without a known phase as development, as validation does', () => {
        const arc = createDefaultArc({
            tier: 'act',
            messageStart: 0,
            estimatedLength: 60,
            beats: [
                { id: 'm1', status: 'active', optional: false },
                { id: 'm2', status: 'active', phase: 'no such phase', optional: false },
            ],
        });
        assert.equal(phaseAtChatLength(arc, 0), 'development');
    });

    it('counts messages from the arc start, not from the start of the chat', () => {
        // 50 messages, arc started at 40: 10 arc messages of ~20 = ratio 0.5.
        const arc = createDefaultArc({
            messageStart: 40,
            estimatedLength: 20,
            beats: [{ id: 'b1', status: 'completed', optional: false }],
        });
        chat.length = 0;
        for (let i = 0; i < 50; i++) chat.push({});
        const result = calculatePhase(arc);
        assert.equal(result.messageCount, 10);
        assert.equal(result.messageRatio, 0.5);
        chat.length = 0;
    });

    it('is in setup for an arc with only an open optional beat or with no beat at all', () => {
        // 20 of 20 messages: the message count would allow resolution.
        const onlyOptional = createDefaultArc({
            messageStart: 0,
            estimatedLength: 20,
            beats: [{ id: 'b1', status: 'pending', phase: 'climax', optional: true }],
        });
        assert.equal(phaseAtChatLength(onlyOptional, 20), 'setup');
        const noBeats = createDefaultArc({ messageStart: 0, estimatedLength: 20, beats: [] });
        assert.equal(phaseAtChatLength(noBeats, 20), 'setup');
    });

    it('gives a message ratio of 0, not Infinity or NaN, for an arc without an estimated length', () => {
        chat.length = 0;
        for (let i = 0; i < 10; i++) chat.push({});
        const zero = createDefaultArc({ messageStart: 0, estimatedLength: 0, beats: [] });
        assert.equal(calculatePhase(zero).messageRatio, 0);
        const missing = createDefaultArc({ messageStart: 0, beats: [] });
        delete missing.estimatedLength;
        assert.equal(calculatePhase(missing).messageRatio, 0);
        chat.length = 0;
    });
    it('clamps messageCount to 0 when the chat is shorter than messageStart (messages deleted)', () => {
        const arc = createDefaultArc({
            messageStart: 30,
            estimatedLength: 20,
            beats: [{ id: 'b1', status: 'active', phase: 'setup', optional: false }],
        });
        chat.length = 0;
        for (let i = 0; i < 20; i++) chat.push({});
        const result = calculatePhase(arc);
        chat.length = 0;
        assert.equal(result.messageCount, 0);
        assert.equal(result.messageRatio, 0);
        assert.equal(result.phase, 'setup');
    });
});

describe('getPacingDirective', () => {
    it('returns the directive text of each phase', () => {
        assert.equal(getPacingDirective('setup'), 'Plant seeds. Build atmosphere. No revelations. No confrontations.');
        assert.equal(getPacingDirective('development'), 'Tensions grow. Complications deepen. Hints become patterns.');
        assert.equal(getPacingDirective('escalation'), 'Stakes rise sharply. Confrontations can begin. Secrets start surfacing.');
        assert.equal(getPacingDirective('climax'), 'Major beats resolve. Secrets revealed. Decisive moments.');
        assert.equal(getPacingDirective('resolution'), 'Aftermath. Emotional processing. Seeds for the next arc.');
    });

    it('falls back to the development directive for an unknown phase', () => {
        assert.equal(getPacingDirective('nonsense'), 'Tensions grow. Complications deepen. Hints become patterns.');
        assert.equal(getPacingDirective(undefined), 'Tensions grow. Complications deepen. Hints become patterns.');
    });
});
