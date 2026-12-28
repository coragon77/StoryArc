import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { chat } from '/script.js';
import { mockLocale } from '/scripts/i18n.js';
import { htmlFormat, htmlLabel, safeHtml, uiFormat, uiLabel } from '../lib/ui/i18n.js';
import { renderSettingsPanel } from '../lib/ui/settings-panel.js';
import { buildWandContent } from '../lib/ui/wand-menu.js';
import {
    buildContextStrip,
    buildDirectionStep,
    buildReviewControls,
    buildReviewStep,
    buildWizardShell,
} from '../lib/ui/wizard.js';
import {
    buildArcAlert,
    buildArcMenuItems,
    buildLastBeatCell,
    buildManagerContent,
    buildSummary,
    describeWhatNarratorGets,
} from '../lib/ui/arc-manager.js';
import { buildReplanNotice, renderProgressDisplay } from '../lib/ui/progress.js';
import { buildSentViewContent, describeHiddenRun, listSpoilers } from '../lib/ui/sent-view.js';
import {
    buildPromptChecks,
    buildPromptsButton,
    buildPromptsContent,
    buildPromptsDrawerNote,
} from '../lib/ui/prompts.js';
import { buildCastFactsContent } from '../lib/ui/knowledge-popup.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const russian = JSON.parse(readFileSync(new URL(`../${manifest.i18n['ru-ru']}`, import.meta.url), 'utf8'));
const UI_DIR = fileURLToPath(new URL('../lib/ui', import.meta.url));

// ─── Static UI i18n key extractor ────────────────────────────────────────────

const I18N_FNS = new Set(['uiLabel', 'htmlLabel', 'uiFormat', 'htmlFormat']);
const REGEX_PREV_KEYWORDS = new Set([
    'return', 'case', 'throw', 'typeof', 'void', 'delete',
    'in', 'instanceof', 'of', 'new', 'else', 'do', 'yield', 'await',
]);

function decodeJsString(raw, isTemplate) {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (isTemplate && ch === '\r') {
            if (raw[i + 1] === '\n') i++;
            out += '\n';
            continue;
        }
        if (ch !== '\\') {
            out += ch;
            continue;
        }
        i++;
        if (i >= raw.length) break;
        const esc = raw[i];
        if (esc === '\n') continue;
        if (esc === '\r') {
            if (raw[i + 1] === '\n') i++;
            continue;
        }
        switch (esc) {
            case 'n': out += '\n'; break;
            case 'r': out += '\r'; break;
            case 't': out += '\t'; break;
            case 'b': out += '\b'; break;
            case 'f': out += '\f'; break;
            case 'v': out += '\v'; break;
            case '0': out += '\0'; break;
            case '\\': out += '\\'; break;
            case '\'': out += '\''; break;
            case '"': out += '"'; break;
            case '`': out += '`'; break;
            case '$': out += '$'; break;
            case 'x': {
                out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 3), 16));
                i += 2;
                break;
            }
            case 'u': {
                if (raw[i + 1] === '{') {
                    const end = raw.indexOf('}', i + 2);
                    out += String.fromCodePoint(parseInt(raw.slice(i + 2, end), 16));
                    i = end;
                } else {
                    out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16));
                    i += 4;
                }
                break;
            }
            default:
                out += esc;
        }
    }
    return out;
}

function lineAt(src, pos) {
    let line = 1;
    for (let i = 0; i < pos; i++) {
        if (src[i] === '\n') line++;
    }
    return line;
}

/**
 * Statically scan a JavaScript module for every call to `uiLabel`, `htmlLabel`,
 * `uiFormat`, and `htmlFormat`. Returns extracted `storyArc.*` keys and any
 * non-static or aliased usages.
 */
function extractUiKeysFromSource(fileName, src) {
    const keys = new Set();
    const nonStatic = [];
    let i = 0;
    const len = src.length;

    function skipWsAndComments() {
        while (i < len) {
            const ch = src[i];
            if (/\s/.test(ch)) {
                i++;
            } else if (ch === '/' && src[i + 1] === '/') {
                i += 2;
                while (i < len && src[i] !== '\n') i++;
            } else if (ch === '/' && src[i + 1] === '*') {
                i += 2;
                while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i++;
                i += 2;
            } else {
                break;
            }
        }
    }

    function readQuotedString() {
        const quote = src[i++];
        const start = i;
        while (i < len) {
            const ch = src[i];
            if (ch === '\\') {
                i += 2;
                continue;
            }
            if (ch === quote) {
                const raw = src.slice(start, i);
                i++;
                return decodeJsString(raw, false);
            }
            i++;
        }
        throw new Error(`Unterminated string in ${fileName}:${lineAt(src, start)}`);
    }

    function readRegexLiteral() {
        i++;
        let inClass = false;
        while (i < len) {
            const ch = src[i];
            if (ch === '\\') {
                i += 2;
                continue;
            }
            if (ch === '[') inClass = true;
            else if (ch === ']') inClass = false;
            else if (ch === '/' && !inClass) {
                i++;
                while (i < len && /[a-z]/i.test(src[i])) i++;
                return;
            }
            i++;
        }
    }

    function readTemplateLiteral(isTagged) {
        i++;
        const parts = [];
        let partStart = i;
        while (i < len) {
            const ch = src[i];
            if (ch === '\\') {
                i += 2;
                continue;
            }
            if (ch === '$' && src[i + 1] === '{') {
                parts.push(decodeJsString(src.slice(partStart, i), true));
                i += 2;
                scanBlock('}');
                partStart = i;
                continue;
            }
            if (ch === '`') {
                parts.push(decodeJsString(src.slice(partStart, i), true));
                i++;
                if (isTagged) {
                    const exprCount = parts.length - 1;
                    return parts.reduce((acc, part, idx) => acc + part + (idx < exprCount ? '${' + idx + '}' : ''), '');
                }
                return { parts };
            }
            i++;
        }
        throw new Error(`Unterminated template literal in ${fileName}`);
    }

    function readStaticStringExpr() {
        skipWsAndComments();
        if (i >= len) return null;
        let combined = null;
        while (true) {
            skipWsAndComments();
            let piece = null;
            if (src[i] === '\'' || src[i] === '"') {
                piece = readQuotedString();
            } else if (src[i] === '`') {
                const tpl = readTemplateLiteral(false);
                if (tpl.parts.length !== 1) return null;
                piece = tpl.parts[0];
            } else {
                return null;
            }
            combined = combined === null ? piece : combined + piece;
            const save = i;
            skipWsAndComments();
            if (src[i] === '+' && src[i + 1] !== '+' && src[i + 1] !== '=') {
                i++;
                continue;
            }
            i = save;
            break;
        }
        return combined;
    }

    function recordKey(text) {
        keys.add(`storyArc.${text.replace(/\s+/g, ' ')}`);
    }

    function scanBlock(stopChar) {
        let braceDepth = 0;
        let parenDepth = 0;
        let prevType = 'punct';
        let inImport = false;
        let importHasStar = false;
        let importStartLine = 0;

        while (i < len) {
            skipWsAndComments();
            if (i >= len) break;
            const ch = src[i];

            if (stopChar === '}' && ch === '}' && braceDepth === 0) {
                i++;
                return;
            }
            if (stopChar === ')' && ch === ')' && parenDepth === 0 && braceDepth === 0) {
                i++;
                return;
            }

            if (ch === '\'' || ch === '"') {
                readQuotedString();
                prevType = 'value';
                continue;
            }
            if (ch === '`') {
                readTemplateLiteral(false);
                prevType = 'value';
                continue;
            }
            if (ch === '/') {
                if (prevType === 'punct') {
                    readRegexLiteral();
                    prevType = 'value';
                } else {
                    i++;
                    prevType = 'punct';
                }
                continue;
            }
            if (/[A-Za-z_$]/.test(ch)) {
                const start = i;
                while (i < len && /[A-Za-z0-9_$]/.test(src[i])) i++;
                const ident = src.slice(start, i);

                if (ident === 'import' && prevType !== 'dot') {
                    const afterImport = i;
                    skipWsAndComments();
                    const nextCh = src[i];
                    i = afterImport;
                    if (nextCh !== '(' && nextCh !== '.') {
                        inImport = true;
                        importHasStar = false;
                        importStartLine = lineAt(src, start);
                    }
                    prevType = 'punct';
                    continue;
                }
                if (inImport) {
                    if (ident === 'from') {
                        skipWsAndComments();
                        const specifier = (src[i] === '\'' || src[i] === '"') ? readQuotedString() : '';
                        if (importHasStar && /(?:^|\/)i18n\.js$/.test(specifier)) {
                            nonStatic.push(`${fileName}:${importStartLine} namespace import of ${specifier}`);
                        }
                        inImport = false;
                        importHasStar = false;
                        prevType = 'value';
                    } else if (I18N_FNS.has(ident)) {
                        const save = i;
                        skipWsAndComments();
                        if (src.slice(i, i + 2) === 'as' && /\s/.test(src[i + 2] || '')) {
                            nonStatic.push(`${fileName}:${lineAt(src, start)} aliased import of ${ident}`);
                        }
                        i = save;
                    }
                    continue;
                }

                if (I18N_FNS.has(ident) && prevType !== 'dot') {
                    const callLine = lineAt(src, start);
                    const afterIdent = i;
                    skipWsAndComments();
                    if (ident === 'uiLabel' || ident === 'htmlLabel') {
                        if (src[i] === '(') {
                            i++;
                            const argStart = i;
                            const staticText = readStaticStringExpr();
                            skipWsAndComments();
                            const nextCh = src[i];
                            if (staticText !== null && (nextCh === ')' || (ident === 'htmlLabel' && nextCh === ','))) {
                                recordKey(staticText);
                                if (nextCh === ')') {
                                    i++;
                                } else {
                                    i++;
                                    scanBlock(')');
                                }
                            } else {
                                i = argStart;
                                const snippet = src.slice(start, Math.min(len, start + 80)).replace(/\s+/g, ' ');
                                nonStatic.push(`${fileName}:${callLine} ${snippet}`);
                                scanBlock(')');
                            }
                            prevType = 'value';
                            continue;
                        }
                        i = afterIdent;
                        nonStatic.push(`${fileName}:${callLine} non-call reference to ${ident}`);
                        prevType = 'value';
                        continue;
                    }

                    if (src[i] === '`') {
                        recordKey(readTemplateLiteral(true));
                        prevType = 'value';
                        continue;
                    }
                    i = afterIdent;
                    const snippet = src.slice(start, Math.min(len, start + 80)).replace(/\s+/g, ' ');
                    nonStatic.push(`${fileName}:${callLine} ${snippet}`);
                    prevType = 'value';
                    continue;
                }

                prevType = REGEX_PREV_KEYWORDS.has(ident) ? 'punct' : 'value';
                continue;
            }

            if (ch === ';') {
                inImport = false;
                importHasStar = false;
                i++;
                prevType = 'punct';
                continue;
            }
            if (inImport && ch === '*') {
                importHasStar = true;
                i++;
                prevType = 'punct';
                continue;
            }
            if (ch === '{') { braceDepth++; i++; prevType = 'punct'; continue; }
            if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); i++; prevType = 'punct'; continue; }
            if (ch === '(') { parenDepth++; i++; prevType = 'punct'; continue; }
            if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); i++; prevType = 'value'; continue; }
            if (ch === ']') { i++; prevType = 'value'; continue; }
            if (ch === '.') { i++; prevType = 'dot'; continue; }
            if (/[0-9]/.test(ch)) {
                while (i < len && /[0-9a-zA-Z._]/.test(src[i])) i++;
                prevType = 'value';
                continue;
            }
            i++;
            prevType = 'punct';
        }
    }

    scanBlock(null);
    return { keys, nonStatic };
}

// ─── Catalog & CI parity tests ───────────────────────────────────────────────

test('static key extractor handles quotes, escapes, fallbacks, nested templates, dynamic imports, and flags non-static/namespace calls', () => {
    const sample = `
        import { uiLabel, htmlLabel, uiFormat, htmlFormat } from './i18n.js';
        import * as i18n from './i18n.js';
        const re = /['"\`]/;
        const a = uiLabel('Simple');
        const b = htmlLabel("Cast & Facts", "Cast &amp; Facts");
        const c = uiLabel(\`Multi\\n  line\`);
        const d = htmlFormat\`Outer \${uiLabel('Inner')} and \${n}\`;
        import('./m.js').then(() => uiLabel('DynamicAfterImport'));
        const meta = import.meta.url && uiLabel('AfterImportMeta');
        const e = uiLabel(dynamicVar);
        const f = htmlLabel(cond ? 'A' : 'B');
        const g = uiFormat(notATag);
    `;
    const { keys, nonStatic } = extractUiKeysFromSource('sample.js', sample);
    assert.deepEqual([...keys].sort(), [
        'storyArc.AfterImportMeta',
        'storyArc.Cast & Facts',
        'storyArc.DynamicAfterImport',
        'storyArc.Inner',
        'storyArc.Multi line',
        'storyArc.Outer ${0} and ${1}',
        'storyArc.Simple',
    ]);
    assert.equal(nonStatic.length, 4);
    assert.match(nonStatic[0], /namespace import of \.\/i18n\.js/);
    assert.match(nonStatic[1], /uiLabel\(dynamicVar\)/);
    assert.match(nonStatic[2], /htmlLabel\(cond/);
    assert.match(nonStatic[3], /uiFormat\(notATag\)/);
});

test('Story Arc registers namespaced translations through the SillyTavern manifest', () => {
    assert.ok(Object.keys(russian).length > 200);
    for (const [key, value] of Object.entries(russian)) {
        assert.match(key, /^storyArc\./);
        assert.equal(typeof value, 'string', key);
        assert.ok(value.trim(), key);
        const variables = s => [...new Set(s.match(/\$\{\d+\}/g) || [])].sort();
        assert.deepEqual(variables(value), variables(key), key);
    }
});

test('lib/ui/*.js has 1:1 static key parity with i18n/ru-ru.json and zero non-static calls', () => {
    const uiFiles = readdirSync(UI_DIR)
        .filter(file => file.endsWith('.js') && file !== 'i18n.js')
        .sort();
    assert.ok(uiFiles.length >= 10);

    const usedKeys = new Set();
    const nonStaticCalls = [];
    for (const file of uiFiles) {
        const src = readFileSync(join(UI_DIR, file), 'utf8');
        const { keys, nonStatic } = extractUiKeysFromSource(file, src);
        for (const key of keys) usedKeys.add(key);
        nonStaticCalls.push(...nonStatic);
    }

    assert.deepEqual(nonStaticCalls, [], `Non-static i18n calls found:\n${nonStaticCalls.join('\n')}`);

    const ruKeys = new Set(Object.keys(russian));
    const missing = [...usedKeys].filter(key => !ruKeys.has(key)).sort();
    const dead = [...ruKeys].filter(key => !usedKeys.has(key)).sort();

    assert.deepEqual(missing, [], `Missing Russian keys (${missing.length}):\n${missing.join('\n')}`);
    assert.deepEqual(dead, [], `Dead Russian keys (${dead.length}):\n${dead.join('\n')}`);
});

// ─── Escaping, fallback, and Russian render tests ────────────────────────────

test('English fallback leaves labels, markup and interpolation intact', () => {
    assert.equal(uiLabel('Activate'), 'Activate');
    assert.equal(htmlLabel('Cast & Facts', 'Cast &amp; Facts'), 'Cast &amp; Facts');
    assert.equal(uiFormat`Arc "${'A'}" activated!`, 'Arc "A" activated!');
    assert.match(renderSettingsPanel(), /Plan a new arc/);
});

test('Russian renders the main screens and does not translate saved/user data', () => {
    mockLocale.data = russian;
    try {
        assert.match(renderSettingsPanel(), /Новая арка/);
        assert.match(renderSettingsPanel(), /for="story-arc-tracker-profile">Профиль трекера<\/label>/);
        assert.match(renderSettingsPanel(), /id="story-arc-tracker-profile-help">Профиль для проверки ответов/);
        assert.match(buildWandContent(), /Story Arc/);
        assert.match(buildWizardShell(null), /Спланировать арку/);
        assert.match(buildDirectionStep({ tier: 'episode', genre: '', themeSeeds: '', direction: '' }), /value="episode" selected>Эпизод/);
        assert.match(buildReviewControls(null), /Активировать/);
        assert.match(buildManagerContent([], [], { activeOrder: [], expanded: new Set(), revealed: new Set() }), /Сюжетные арки/);
        assert.match(buildArcMenuItems({ id: 'existing-id', tier: 'saga' }, false), /data-act="edit-beats" data-id="existing-id"[^]*Изменить вехи/);
        assert.match(buildWizardShell({ title: '<em>My arc</em>' }), /&lt;em&gt;My arc&lt;\/em&gt;/);
        assert.equal(uiFormat`Arc "${'My arc'}" activated!`, 'Арка «My arc» активирована!');
    } finally {
        mockLocale.data = {};
    }
});

test('Russian renders full-sentence UI paths across arc-manager, progress, sent-view, wizard, prompts, and knowledge with zero half-English leaks', () => {
    mockLocale.data = russian;
    const savedChat = chat.splice(0, chat.length);
    for (let i = 0; i < 40; i++) chat.push({ mes: `msg ${i}`, is_user: i % 2 === 0 });
    try {
        const episodeArc = {
            id: 'arc-ep',
            title: 'Old Mill Mystery',
            tier: 'episode',
            focus: 'spotlight',
            status: 'active',
            premise: 'Strange lights appear at the mill.',
            worldFacts: ['The mill burned ten years ago.'],
            estimatedLength: 20,
            messageStart: 1,
            lastFulfilledAt: 8,
            beats: [
                { id: 'b1', phase: 'setup', status: 'completed', pressure: 'Smoke rises.', intention: 'They spotted smoke.' },
                { id: 'b2', phase: 'development', status: 'active', pressure: 'A lantern moves.', intention: 'They followed the lantern.' },
            ],
            secrets: [{ id: 's1', content: 'The miller survived.', revealPhase: 'climax', disclosed: false }],
            foreshadowing: [{ id: 'f1', clue: 'Fresh wax', target: 's1', planted: false }],
            triggers: [{ id: 't1', condition: 'Cellar opened', action: 'Bell rings', fired: false }],
            rulings: [],
        };
        const actArc = {
            id: 'arc-act',
            title: 'Guild Schism',
            tier: 'act',
            focus: 'background',
            status: 'active',
            premise: 'Two guild factions split.',
            worldFacts: [],
            estimatedLength: 60,
            messageStart: 1,
            lastFulfilledAt: 35,
            beats: [
                { id: 'm1', phase: 'setup', status: 'completed', pressure: 'Rumors spread.', intention: 'Rumors reached the council.' },
                { id: 'm2', phase: 'climax', status: 'completed', pressure: 'Vote fails.', intention: 'The council split.' },
            ],
            secrets: [{ id: 's2', content: 'Treasurer stole the ledger.', revealPhase: 'any', disclosed: false }],
            foreshadowing: [],
            triggers: [],
            rulings: [],
            readyToClose: true,
        };

        // arc-manager
        const summaryHtml = buildSummary([episodeArc, actArc]);
        assert.match(summaryHtml, /Активных арок: <b>2<\/b>/);
        assert.match(summaryHtml, /<b>Old Mill Mystery<\/b> — в центре внимания/);
        assert.match(summaryHtml, /в фоне: 1/);
        assert.match(summaryHtml, /чат на сообщении №39/);
        assert.doesNotMatch(summaryHtml, /active arcs|in the spotlight|in the background|chat at #|messages ago/);

        const getsEpisode = describeWhatNarratorGets(episodeArc);
        assert.match(getsEpisode, /завязку, 1 факт о мире и <strong>напряжение текущего события сцены<\/strong>, с правилами темпа/);
        assert.doesNotMatch(getsEpisode, /its premise|pacing rules|as its phase allows|clue to plant/);

        const getsBackground = describeWhatNarratorGets(actArc);
        assert.match(getsBackground, /<strong>только название<\/strong>, с указанием держать арку за кадром/);
        assert.doesNotMatch(getsBackground, /title only|off-screen|milestones still land/);

        const stallAlert = buildArcAlert(episodeArc);
        assert.match(stallAlert, /Нет событий сцены уже 31 сообщ\./);
        assert.match(stallAlert, /Арка в центре внимания, поэтому рассказчик подводит к развязке/);
        assert.doesNotMatch(stallAlert, /No scene beat in|in the spotlight|Warning for/);

        const lastBeatHtml = buildLastBeatCell({ ...actArc, focus: 'paused', pausedAt: 38 });
        assert.match(lastBeatHtml, /Пауза на сообщении №38/);
        assert.match(lastBeatHtml, /время не идёт/);
        assert.match(lastBeatHtml, /последняя веха №35/);
        assert.doesNotMatch(lastBeatHtml, /Paused at|clock stands still|last milestone/);

        // progress
        const progressHtml = renderProgressDisplay([episodeArc, actArc]);
        assert.match(progressHtml, /Активные арки/);
        assert.match(progressHtml, /Все вехи пройдены\. Ещё не раскрыт 1 секрет\./);
        assert.doesNotMatch(progressHtml, /All milestones reached|undisclosed|Ready to close|No scene beat/);

        const notice = buildReplanNotice(actArc, chat.length);
        assert.match(notice.html, /Арка «Guild Schism» прошла все вехи \(ещё не раскрыт 1 секрет\)\./);
        assert.doesNotMatch(notice.html, /reached all milestones|undisclosed/);

        // sent-view
        const hiddenRun = describeHiddenRun({ lines: ['a', 'b'], items: ['secret', 'trigger', 'trigger'] });
        assert.match(hiddenRun, /Скрыто: 1 секрет, триггеры \(2\) · /);
        assert.doesNotMatch(hiddenRun, /hidden|secret|trigger|tokens/);

        const sentViewHtml = buildSentViewContent({
            enabled: true,
            mode: 'sent',
            revealed: false,
            selectedKey: 'story_arc_plan',
            budget: 1200,
            sent: {
                replyIndex: 12,
                newestMessageIndex: 11,
                savedAt: '2026-12-28T10:15:00Z',
                parts: [
                    { key: 'story_arc_plan', name: 'План арки', text: 'Premise line', tokens: 120 },
                    { key: 'story_arc_knowledge', name: 'Кто что знает', text: '', tokens: 0 },
                    { key: 'story_arc_signals', name: 'Темп и проверки', text: 'Guard line', tokens: 30 },
                ],
            },
            next: {
                replyIndex: 13,
                newestMessageIndex: 12,
                parts: [
                    { key: 'story_arc_plan', name: 'План арки', text: 'Premise line', tokens: 120 },
                    { key: 'story_arc_knowledge', name: 'Кто что знает', text: '', tokens: 0 },
                    { key: 'story_arc_signals', name: 'Темп и проверки', text: 'Guard line', tokens: 30 },
                ],
            },
            spoilers: listSpoilers([episodeArc], null),
        });
        assert.match(sentViewHtml, /Story Arc добавил в запрос к ответу №12 \(<b>токенов: 150<\/b>\)/);
        assert.match(sentViewHtml, /токенов: 120 из бюджета 1[\s\u00a0,]200/);
        assert.doesNotMatch(sentViewHtml, /Story Arc added|tokens of a|Saved when the request|The request, top to bottom/);

        // wizard
        const stripHtml = buildContextStrip({
            context: {
                character: { name: 'Lyra' },
                persona: { name: 'Kael' },
                lorebook: { constants: [{ comment: 'Tavern', content: 'Warm hearth' }], arcSummaries: [], recent: [] },
                chatHistory: [{ mes: 'hi' }, { mes: 'hello' }],
                estimatedTokens: 320,
                existingArcs: [episodeArc],
            },
            contextFailed: false,
        });
        assert.match(stripHtml, /Основа плана: <b>Lyra<\/b> и <b>Kael<\/b>/);
        assert.match(stripHtml, /1 запись лорбука/);
        assert.match(stripHtml, /недавних сообщений: 2/);
        assert.match(stripHtml, /Активных арок: 1/);
        assert.doesNotMatch(stripHtml, /Planning from|lorebook entr|recent message|active arc/);

        const reviewHtml = buildReviewStep(episodeArc, null);
        assert.match(reviewHtml, /Скрыто: завязка, 1 факт о мире, события \(2\), 1 секрет, 1 зацепка и 1 триггер\. Открыв план, вы можете увидеть спойлеры\./);
        assert.doesNotMatch(reviewHtml, /Hidden:|Revealing it may spoil|world fact|beats|revealed in/);

        // prompts
        const promptObj = {
            name: 'generate-arc',
            group: 'planning',
            displayName: 'Arc outline',
            runs: 'Writes the plan: premise, beats, secrets, clues',
            profile: 'generation profile',
            state: 'edited',
            builtIn: 'Hello {{USER_DIRECTION}}',
            text: 'Custom {{UNKNOWN_TAG}}',
            placeholders: ['USER_DIRECTION'],
        };
        const checksHtml = buildPromptChecks(promptObj, {
            text: 'Custom {{UNKNOWN_TAG}}',
            missing: ['USER_DIRECTION'],
            unknown: ['UNKNOWN_TAG'],
        });
        assert.match(checksHtml, /<code>\{\{USER_DIRECTION\}\}<\/code> отсутствует: ваши указания по арке не попадут в планировщик\./);
        assert.match(checksHtml, /<code>\{\{UNKNOWN_TAG\}\}<\/code> нет во встроенном тексте этого промпта/);
        assert.match(checksHtml, /Подставлено плейсхолдеров: 0 из 1 · символов: 22/);
        assert.doesNotMatch(checksHtml, /is missing:|is not in this prompt|Fills /);

        const promptsPopupHtml = buildPromptsContent({
            prompts: { prompts: [promptObj], editedCount: 1 },
            selectedName: 'generate-arc',
            mode: 'template',
            revealed: false,
            draft: { text: promptObj.text, missing: ['USER_DIRECTION'], unknown: [] },
            lastSent: null,
            message: null,
        });
        assert.match(promptsPopupHtml, /План арки/);
        assert.match(promptsPopupHtml, /Изменено: 1 из 1/);
        assert.doesNotMatch(promptsPopupHtml, /Arc outline|your edits apply|All built-in/);

        assert.match(buildPromptsButton({ editedCount: 2 }), /изменено: 2/);
        assert.match(buildPromptsDrawerNote({ prompts: [{ ...promptObj, state: 'changed' }] }), /Встроенный промпт «План арки» обновился после вашей правки/);

        // knowledge-popup
        const castHtml = buildCastFactsContent({
            lastUpdatedAt: 39,
            lastBatchAt: 30,
            characters: [{ id: 'c1', name: 'Lyra', aliases: [], details: {}, appearance: {} }],
            facts: [{ id: 'f1', text: 'Key is hidden', public: false, holders: [{ characterId: 'c1' }] }],
            scene: { present: ['c1'] },
        }, { tab: 'facts', search: '', selectedId: null, batchRunning: false });
        assert.match(castHtml, /Персонажей: 1 · Скрытых фактов: 1 · Проверено до сообщения №39 · пакет памяти №30/);
        assert.match(castHtml, /Знают только: Lyra/);
        assert.doesNotMatch(castHtml, /restricted fact|Watched through|memory batch|Known only to/);
    } finally {
        chat.splice(0, chat.length, ...savedChat);
        mockLocale.data = {};
    }
});

test('localized labels are escaped for both HTML content and quoted attributes', () => {
    mockLocale.data = { 'storyArc.Close': '"<>&\'' };
    try {
        assert.equal(htmlLabel('Close'), '&quot;&lt;&gt;&amp;&#39;');
    } finally {
        mockLocale.data = {};
    }
});

test('htmlFormat preserves English fallback and escapes template and plain values', () => {
    assert.equal(htmlFormat`Arc "${'A & B'}" <activated>!`, 'Arc &quot;A &amp; B&quot; &lt;activated&gt;!');
    assert.equal(htmlFormat`Create '${'Story Arc'}'`, 'Create &#39;Story Arc&#39;');
    assert.equal(htmlFormat`Delete ${'<img onerror="x">'}?`, 'Delete &lt;img onerror=&quot;x&quot;&gt;?');
});

test('htmlFormat escapes quotes and HTML in translated templates and interpolated values', () => {
    mockLocale.data = {
        'storyArc.Delete ${0} & ${1}?': 'Удалить "<script>" ${0} & ${1}?',
    };
    try {
        assert.equal(
            htmlFormat`Delete ${'<b>foo</b>'} & ${'"bar"'}?`,
            'Удалить &quot;&lt;script&gt;&quot; &lt;b&gt;foo&lt;/b&gt; &amp; &quot;bar&quot;?',
        );
    } finally {
        mockLocale.data = {};
    }
});

test('htmlFormat passes safeHtml through verbatim while escaping forged objects', () => {
    mockLocale.data = {
        'storyArc.${0} active arcs': 'Активных арок: ${0}',
    };
    try {
        assert.equal(htmlFormat`${safeHtml('<b>3</b>')} active arcs`, 'Активных арок: <b>3</b>');
        assert.equal(htmlFormat`${{ __html: '<script>x</script>' }} active arcs`, 'Активных арок: [object Object]');
    } finally {
        mockLocale.data = {};
    }
    assert.equal(htmlFormat`${safeHtml('<q>quoted</q>')} & plain`, '<q>quoted</q> &amp; plain');
});

test('settings panel preset tooltip and arc menu replan description escape cleanly without double-wrapping', () => {
    mockLocale.data = {
        "storyArc.Create a barebones '${0}' preset tuned for arc planning, plus a connection profile cloned from the selected generation profile": 'Пресет "${0}" <test>',
        'storyArc.Regenerate the unfulfilled part from where the story is now, following your rulings': 'Обновить & перепланировать "арку"',
    };
    try {
        const panelHtml = renderSettingsPanel();
        assert.match(panelHtml, /title="Пресет &quot;Story Arc Generation&quot; &lt;test&gt;"/);
        const menuHtml = buildArcMenuItems({
            id: 'arc-1',
            tier: 'episode',
            rulings: [{ text: 'keep it quiet', atMessage: 5 }],
        }, false);
        assert.match(menuHtml, /<span class="d">Обновить &amp; перепланировать &quot;арку&quot;<\/span>/);
    } finally {
        mockLocale.data = {};
    }
});
