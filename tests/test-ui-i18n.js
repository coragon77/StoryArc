import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mockLocale } from '/scripts/i18n.js';
import { htmlFormat, htmlLabel, safeHtml, uiFormat, uiLabel } from '../lib/ui/i18n.js';
import { renderSettingsPanel } from '../lib/ui/settings-panel.js';
import { buildWandContent } from '../lib/ui/wand-menu.js';
import { buildDirectionStep, buildWizardShell, buildReviewControls } from '../lib/ui/wizard.js';
import { buildManagerContent, buildArcMenuItems } from '../lib/ui/arc-manager.js';

const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const russian = JSON.parse(readFileSync(new URL(`../${manifest.i18n['ru-ru']}`, import.meta.url), 'utf8'));

test('Story Arc registers namespaced translations through the SillyTavern manifest', () => {
    assert.ok(Object.keys(russian).length > 200);
    for (const [key, value] of Object.entries(russian)) {
        assert.match(key, /^storyArc\./);
        assert.ok(value.trim());
        const variables = s => [...new Set(s.match(/\$\{\d+\}/g) || [])].sort();
        assert.deepEqual(variables(value), variables(key), key);
    }
});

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
