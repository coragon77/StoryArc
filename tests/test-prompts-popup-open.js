/**
 * Opening the Prompts popup (#92): the focus on open, and a failure while
 * the popup opens, which must leave the Prompts button working. Its own
 * file: it puts a stand-in jQuery, document and toastr on globalThis.
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { extension_settings, mockPopups, mockPopupState, Popup } from '../tests/mocks/st-mocks.js';
import { clearTemplateCache } from '../lib/planning/generator.js';

/**
 * A stand-in for jQuery and the document with what showPromptsPopup
 * touches: delegated handlers on `document`, and the popup's root, whose
 * querySelector hands out elements that record the focus.
 */
function createFakeDom() {
    const handlers = [];
    const focusedSelectors = [];
    const promptsRoot = {
        innerHTML: '',
        querySelector: selector => ({ scrollTop: 0, focus: () => focusedSelectors.push(selector) }),
    };
    const fakeDocument = {
        getElementById: id => (id === 'story-arc-prompts' ? promptsRoot : null),
    };

    const documentChain = {
        on(events, selector, handler) {
            for (const event of events.split(/\s+/).filter(Boolean)) {
                const [type, ...namespaces] = event.split('.');
                handlers.push({ type, namespaces, selector, handler });
            }
            return documentChain;
        },
        off(events) {
            for (const event of events.split(/\s+/).filter(Boolean)) {
                const [type, ...namespaces] = event.split('.');
                for (let index = handlers.length - 1; index >= 0; index--) {
                    const bound = handlers[index];
                    const matches = (!type || bound.type === type) && namespaces.every(name => bound.namespaces.includes(name));
                    if (matches) handlers.splice(index, 1);
                }
            }
            return documentChain;
        },
    };
    const inertChain = new Proxy({}, { get: (target, name) => (name === 'length' ? 0 : () => inertChain) });
    const fakeJquery = target => (target === fakeDocument ? documentChain : inertChain);

    return { fakeJquery, fakeDocument, handlers, focusedSelectors };
}

const BUILT_IN = {
    'analyze-context.txt': 'ANALYSE {{GENRE_BLOCK}}',
    'ask-questions.txt': 'ASK {{USER_DIRECTION}}',
    'generate-arc.txt': 'OUTLINE {{PHASE1_ANALYSIS}}',
    'check-plan.txt': 'CHECK {{SECRETS}}',
    'watch-reply.txt': 'WATCH {{MESSAGES}}',
    'update-memory.txt': 'UPDATE {{MESSAGES}}',
};

const fake = createFakeDom();
const originalFetch = globalThis.fetch;
const originalShow = Popup.prototype.show;
const toastrErrors = [];
let showPromptsPopup;

/** The handlers the Prompts popup has bound on the document. */
function promptsHandlers() {
    return fake.handlers.filter(bound => bound.namespaces.includes('storyArcPrompts'));
}

/**
 * Poll until `condition()` returns truthy, instead of racing a fixed sleep
 * against cold template fetches plus showPromptsPopup's 50ms open delay.
 * @param {() => unknown} condition
 * @param {string} description
 * @param {number} [timeoutMs=2000]
 */
async function waitFor(condition, description, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() >= deadline) {
            throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

before(async () => {
    globalThis.$ = fake.fakeJquery;
    globalThis.document = fake.fakeDocument;
    globalThis.toastr = { error: text => toastrErrors.push(text), success() {}, info() {}, warning() {} };
    ({ showPromptsPopup } = await import('../lib/ui/prompts.js'));
});

after(() => {
    delete globalThis.$;
    delete globalThis.document;
    delete globalThis.toastr;
});

beforeEach(() => {
    extension_settings.story_arc = { enabled: true };
    globalThis.fetch = async (url) => new Response(BUILT_IN[String(url).split('/').pop()]);
    clearTemplateCache();
    mockPopups.length = 0;
    mockPopupState.holdOpen = true;
    toastrErrors.length = 0;
    fake.focusedSelectors.length = 0;
});

afterEach(async () => {
    Popup.prototype.show = originalShow;
    for (const popup of mockPopups) {
        if (popup.completedWith === undefined) popup.complete(0);
    }
    await waitFor(() => promptsHandlers().length === 0, 'Prompts popup controls to unbind');
    mockPopupState.holdOpen = false;
    globalThis.fetch = originalFetch;
    delete extension_settings.story_arc;
    clearTemplateCache();
});

describe('opening the Prompts popup', () => {
    it('puts the focus on the selected prompt row, not on the scrolling list', async () => {
        const opening = showPromptsPopup();
        await waitFor(() => promptsHandlers().length > 0, 'Prompts popup controls to bind');

        assert.deepEqual(fake.focusedSelectors, ['.pp-row[aria-current="true"]']);

        mockPopups[0].complete(0);
        await opening;
    });

    it('a failure while the popup is open is reported, unbinds its controls, and the button opens it again', async () => {
        let rejectPopup;
        Popup.prototype.show = () => new Promise((_, reject) => { rejectPopup = reject; });

        const failing = showPromptsPopup();
        await waitFor(() => promptsHandlers().length > 0, 'Prompts popup controls to bind');
        rejectPopup(new Error('the popup broke'));
        await failing;

        assert.equal(promptsHandlers().length, 0);
        assert.equal(toastrErrors.length, 1);
        assert.match(toastrErrors[0], /the popup broke/);

        Popup.prototype.show = originalShow;
        const opening = showPromptsPopup();
        await waitFor(() => promptsHandlers().length > 0, 'Prompts popup controls to rebind');

        assert.equal(mockPopups.length, 2);
        assert.ok(promptsHandlers().length > 0);
        mockPopups[1].complete(0);
        await opening;
    });
});
