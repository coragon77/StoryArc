import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    addCharacter,
    updateCharacter,
    addFact,
    updateFact,
    deleteFact,
    soleHolderFacts,
} from '../lib/knowledge/ledger-ops.js';

function makeLedger() {
    return {
        characters: [
            { id: 'c1', name: 'Ellie', aliases: ['Dice'], scenesSeen: 4, voiceAnchor: 'Sharp, quick.' },
            { id: 'c2', name: 'Noor', aliases: ['Captain'], scenesSeen: 2 },
        ],
        facts: [
            {
                id: 'f1',
                text: 'Ellie is Dice',
                public: false,
                holders: [{ characterId: 'c1', how: 'witnessed', toldBy: null, at: 5, messageId: 'm5' }],
            },
            {
                id: 'f2',
                text: 'The bridge closed at dusk',
                public: true,
                holders: [{ characterId: 'c1', how: 'witnessed', toldBy: null, at: 6 }],
            },
            {
                id: 'f3',
                text: 'The vault key is brass',
                public: false,
                holders: [
                    { characterId: 'c1', how: 'witnessed', toldBy: null, at: 7 },
                    { characterId: 'c2', how: 'told', toldBy: 'c1', at: 8 },
                ],
            },
        ],
        scene: { at: 10, present: ['c1'] },
        sceneHistory: [],
        meetings: [],
        lastUpdatedAt: 10,
    };
}

describe('ledger-ops — addCharacter', () => {
    it('rejects blank names and case-insensitive duplicate names', () => {
        const ledger = makeLedger();
        assert.deepEqual(addCharacter(ledger, { name: '   ' }), { error: 'Name cannot be empty.' });
        assert.deepEqual(addCharacter(ledger, { name: '  ellie ' }), { error: '"ellie" is already in the cast.' });
        assert.equal(ledger.characters.length, 2);
    });

    it('adds a character with optional aliases, voiceAnchor, and user-locked details', () => {
        const ledger = makeLedger();
        const result = addCharacter(ledger, {
            name: 'Mira Vance',
            aliases: ['Mira', 'mira vance', 'Vance', 'mira'],
            voiceAnchor: 'Soft, measured.',
            details: { age: '29', hair: 'silver braid' },
        });
        assert.equal(result.error, undefined);
        assert.equal(result.character.name, 'Mira Vance');
        assert.deepEqual(result.character.aliases, ['Mira', 'Vance']);
        assert.equal(result.character.voiceAnchor, 'Soft, measured.');
        assert.equal(result.character.scenesSeen, 0);
        assert.deepEqual(result.character.details.age, [{ value: '29', at: null, by: 'user' }]);
        assert.deepEqual(result.character.details.hair, [{ value: 'silver braid', at: null, by: 'user' }]);
        assert.equal(ledger.characters.length, 3);
    });

    it('does not leave a partial character behind if initial details fail validation', () => {
        const ledger = makeLedger();
        const result = addCharacter(ledger, {
            name: 'Tomas',
            details: { relation: { kind: '', of: 'c2' } },
        });
        assert.deepEqual(result, { error: 'Relation must include kind and of.' });
        assert.equal(ledger.characters.length, 2);
    });
});

describe('ledger-ops — updateCharacter', () => {
    it('returns an error when character is missing or rename is blank', () => {
        const ledger = makeLedger();
        assert.deepEqual(updateCharacter(ledger, 'missing', { name: 'X' }), { error: 'Character not found.' });
        assert.deepEqual(updateCharacter(ledger, 'c1', { name: '  ' }), { error: 'Name cannot be empty.' });
        assert.equal(ledger.characters[0].name, 'Ellie');
    });

    it('renames, dedupes aliases against the new name, and sets or clears voiceAnchor', () => {
        const ledger = makeLedger();
        const updated = updateCharacter(ledger, 'c1', {
            name: 'Ellie Masters',
            aliases: ['Dice', 'ellie masters', 'E', 'dice'],
            voiceAnchor: 'Low, clipped.',
        });
        assert.equal(updated.character.name, 'Ellie Masters');
        assert.deepEqual(updated.character.aliases, ['Dice', 'E']);
        assert.equal(updated.character.voiceAnchor, 'Low, clipped.');

        updateCharacter(ledger, 'c1', { voiceAnchor: null });
        assert.equal('voiceAnchor' in ledger.characters[0], false);

        updateCharacter(ledger, 'c1', { voiceAnchor: 'Back.' });
        assert.equal(ledger.characters[0].voiceAnchor, 'Back.');

        updateCharacter(ledger, 'c1', { voiceAnchor: '   ' });
        assert.equal('voiceAnchor' in ledger.characters[0], false);
    });

    it('leaves unspecified fields untouched', () => {
        const ledger = makeLedger();
        updateCharacter(ledger, 'c1', { details: { age: '21' } });
        const ellie = ledger.characters[0];
        assert.equal(ellie.name, 'Ellie');
        assert.deepEqual(ellie.aliases, ['Dice']);
        assert.equal(ellie.voiceAnchor, 'Sharp, quick.');
        assert.deepEqual(ellie.details.age, [{ value: '21', at: null, by: 'user' }]);
    });

    it('locks changed details/appearance, clears with empty string or null, and preserves structured relations', () => {
        const ledger = makeLedger();
        ledger.characters[0].details = {
            relation: [{ value: { kind: 'sister', of: 'c2' }, at: 5 }],
            hair: [{ value: 'brown', at: 5 }],
            eyes: [{ value: 'hazel', at: 5 }],
        };

        const res = updateCharacter(ledger, 'c1', {
            details: {
                relation: "Noor's sister",
                hair: 'black bob',
                eyes: '',
                build: 'wiry',
            },
        });
        assert.equal(res.error, undefined);
        const details = ledger.characters[0].details;
        assert.deepEqual(details.relation, [{ value: { kind: 'sister', of: 'c2' }, at: 5 }]);
        assert.deepEqual(details.hair.at(-1), { value: 'black bob', at: null, by: 'user' });
        assert.equal('eyes' in details, false);
        assert.deepEqual(details.build, [{ value: 'wiry', at: null, by: 'user' }]);

        updateCharacter(ledger, 'c1', { details: { build: null } });
        assert.equal('build' in details, false);

        updateCharacter(ledger, 'c1', { details: { relation: { kind: 'partner', of: 'c2' } } });
        assert.deepEqual(details.relation.at(-1), { value: { kind: 'partner', of: 'c2' }, at: null, by: 'user' });

        const beforeLen = details.relation.length;
        updateCharacter(ledger, 'c1', { details: { relation: { kind: 'partner', of: 'c2' } } });
        assert.equal(details.relation.length, beforeLen);
    });

    it('lockUnchanged locks unchanged unlocked entries without duplicating already locked ones', () => {
        const ledger = makeLedger();
        ledger.characters[0].details = {
            hair: [{ value: 'brown', at: 5 }],
            relation: [{ value: { kind: 'sister', of: 'c2' }, at: 5 }],
        };

        // Explicit lockUnchanged: false (and default) leaves unlocked entries untouched.
        updateCharacter(ledger, 'c1', {
            lockUnchanged: false,
            details: {
                hair: 'brown',
                relation: "Noor's sister",
            },
        });
        assert.deepEqual(ledger.characters[0].details.hair, [{ value: 'brown', at: 5 }]);
        assert.deepEqual(ledger.characters[0].details.relation, [{ value: { kind: 'sister', of: 'c2' }, at: 5 }]);

        // lockUnchanged: true locks string detail and rendered-string structured relation,
        // preserving the structured { kind, of } value.
        updateCharacter(ledger, 'c1', {
            lockUnchanged: true,
            details: {
                hair: 'brown',
                relation: "Noor's sister",
            },
        });
        assert.deepEqual(ledger.characters[0].details.hair, [
            { value: 'brown', at: 5 },
            { value: 'brown', at: null, by: 'user' },
        ]);
        assert.deepEqual(ledger.characters[0].details.relation, [
            { value: { kind: 'sister', of: 'c2' }, at: 5 },
            { value: { kind: 'sister', of: 'c2' }, at: null, by: 'user' },
        ]);

        // Re-running with lockUnchanged: true does not append duplicates when already locked.
        updateCharacter(ledger, 'c1', {
            lockUnchanged: true,
            details: {
                hair: 'brown',
                relation: { kind: 'sister', of: 'c2' },
            },
        });
        assert.equal(ledger.characters[0].details.hair.length, 2);
        assert.equal(ledger.characters[0].details.relation.length, 2);

        // Unlocking and updating with a matching { kind, of } object re-locks it.
        updateCharacter(ledger, 'c1', { unlockDetails: ['relation'] });
        assert.equal(ledger.characters[0].details.relation.at(-1).by, undefined);
        updateCharacter(ledger, 'c1', {
            lockUnchanged: true,
            details: { relation: { kind: 'sister', of: 'c2' } },
        });
        assert.equal(ledger.characters[0].details.relation.length, 3);
        assert.deepEqual(ledger.characters[0].details.relation.at(-1), {
            value: { kind: 'sister', of: 'c2' },
            at: null,
            by: 'user',
        });
    });

    it('unlockDetails removes by: "user" from the latest entry while keeping value and at', () => {
        const ledger = makeLedger();
        ledger.characters[0].details = {
            age: [{ value: '20', at: 2 }, { value: '21', at: null, by: 'user' }],
            hair: [{ value: 'black', at: 3 }],
        };

        updateCharacter(ledger, 'c1', { unlockDetails: ['age', 'hair', 'missing'] });
        assert.deepEqual(ledger.characters[0].details.age, [
            { value: '20', at: 2 },
            { value: '21', at: null },
        ]);
        assert.deepEqual(ledger.characters[0].details.hair, [{ value: 'black', at: 3 }]);
    });

    it('does not partially mutate character when relation object is invalid', () => {
        const ledger = makeLedger();
        const result = updateCharacter(ledger, 'c1', {
            name: 'New Name',
            details: { relation: { kind: 'rival', of: '' } },
        });
        assert.deepEqual(result, { error: 'Relation must include kind and of.' });
        assert.equal(ledger.characters[0].name, 'Ellie');
    });
});

describe('ledger-ops — addFact, updateFact, deleteFact', () => {
    it('validates text, holders, holder source, and secret link on addFact', () => {
        const ledger = makeLedger();
        assert.deepEqual(addFact(ledger, { text: '   ', holders: ['c1'] }), { error: 'Fact text cannot be empty.' });
        assert.deepEqual(addFact(ledger, { text: 'A secret', holders: ['unknown'] }), { error: 'Pick at least one character who knows this fact.' });
        assert.deepEqual(addFact(ledger, { text: 'A secret', holders: [{ characterId: 'c1', how: 'rumor' }] }), { error: 'Invalid holder source "rumor".' });
        assert.deepEqual(addFact(ledger, { text: 'A secret', holders: ['c1'], secret: { arcId: 'arc-1' } }), { error: 'Secret link must include arcId and secretId.' });
        assert.equal(ledger.facts.length, 3);
    });

    it('adds a public fact without holders and a restricted fact with structured holders and secret link', () => {
        const ledger = makeLedger();
        const pub = addFact(ledger, { text: 'The bells rang at noon', public: true });
        assert.equal(pub.fact.id.length, 8);
        assert.equal(pub.fact.public, true);
        assert.deepEqual(pub.fact.holders, []);
        assert.equal('secret' in pub.fact, false);

        const restricted = addFact(ledger, {
            text: 'Noor forged the pass',
            holders: [
                'c1',
                'c1',
                { characterId: 'c2', how: 'told', toldBy: 'c1' },
                { characterId: 'missing' },
            ],
            secret: { arcId: 'arc-1', secretId: 'secret_2' },
        });
        assert.equal(restricted.fact.public, false);
        assert.deepEqual(restricted.fact.holders, [
            { characterId: 'c1', how: 'user', toldBy: null, at: null },
            { characterId: 'c2', how: 'told', toldBy: 'c1', at: null },
        ]);
        assert.deepEqual(restricted.fact.secret, { arcId: 'arc-1', secretId: 'secret_2' });
    });

    it('updateFact preserves existing holder metadata when retained without overrides', () => {
        const ledger = makeLedger();
        const res = updateFact(ledger, 'f1', {
            text: 'Ellie is actually Dice',
            holders: ['c1', { characterId: 'c2', how: 'told', toldBy: 'c1' }],
            secret: { arcId: 'arc-1', secretId: 's1' },
        });
        assert.equal(res.error, undefined);
        assert.equal(res.fact.text, 'Ellie is actually Dice');
        assert.deepEqual(res.fact.holders, [
            { characterId: 'c1', how: 'witnessed', toldBy: null, at: 5, messageId: 'm5' },
            { characterId: 'c2', how: 'told', toldBy: 'c1', at: null },
        ]);
        assert.deepEqual(res.fact.secret, { arcId: 'arc-1', secretId: 's1' });

        // Override how/toldBy on existing holder while keeping at/messageId
        updateFact(ledger, 'f1', {
            holders: [{ characterId: 'c1', how: 'told', toldBy: 'c2' }],
            secret: null,
        });
        assert.deepEqual(ledger.facts[0].holders, [
            { characterId: 'c1', how: 'told', toldBy: 'c2', at: 5, messageId: 'm5' },
        ]);
        assert.equal('secret' in ledger.facts[0], false);
    });

    it('updateFact rejects missing fact, blank text, or non-public fact with zero holders without partial mutation', () => {
        const ledger = makeLedger();
        assert.deepEqual(updateFact(ledger, 'missing', { text: 'X' }), { error: 'Fact not found.' });
        assert.deepEqual(updateFact(ledger, 'f1', { text: '  ' }), { error: 'Fact text cannot be empty.' });
        assert.deepEqual(updateFact(ledger, 'f1', { text: 'Updated', holders: [] }), { error: 'Pick at least one character who knows this fact.' });
        assert.equal(ledger.facts[0].text, 'Ellie is Dice');
        assert.equal(ledger.facts[0].holders.length, 1);

        // Switching to public allows empty holders
        const pub = updateFact(ledger, 'f1', { public: true, holders: [] });
        assert.equal(pub.fact.public, true);
        assert.deepEqual(pub.fact.holders, []);
    });

    it('deleteFact returns true when removed and false when absent', () => {
        const ledger = makeLedger();
        assert.equal(deleteFact(ledger, 'missing'), false);
        assert.equal(deleteFact(ledger, 'f1'), true);
        assert.equal(deleteFact(ledger, 'f1'), false);
        assert.deepEqual(ledger.facts.map(f => f.id), ['f2', 'f3']);
    });
});

describe('ledger-ops — soleHolderFacts', () => {
    it('returns only non-public facts held exclusively by the given character', () => {
        const ledger = makeLedger();
        assert.deepEqual(soleHolderFacts(ledger, 'c1').map(f => f.id), ['f1']);
        assert.deepEqual(soleHolderFacts(ledger, 'c2'), []);
        assert.deepEqual(soleHolderFacts(ledger, ''), []);
    });
});
