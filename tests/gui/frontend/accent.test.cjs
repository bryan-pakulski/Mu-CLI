// Run after npm ci in mobile/android:
// NODE_PATH=mobile/android/node_modules node --test tests/gui/frontend/*.test.cjs
// Settings → Appearance → Accent (route_theme.js MuAccent): Automatic (the default) leaves each
// place its own accent; a choice is stored, applied as html[data-accent] (tokens.css recolours the
// accent from it) and announced so embedded views follow.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { JSDOM } = require('jsdom');
const root = resolve(__dirname, '../../..');
const tokens = JSON.parse(readFileSync(resolve(root, 'mu/design/tokens.json'), 'utf8'));
const choices = tokens.accents.choices.map(c => c.name);

async function page(stored) {
    const buttons = ['auto', ...choices].map(n => `<button data-accent-choice="${n}" aria-pressed="false">${n}</button>`).join('');
    const dom = new JSDOM(`<!doctype html>${buttons}`, { runScripts: 'outside-only', url: 'http://127.0.0.1/' });
    dom.window.MU_ACCENTS = choices;
    if (stored != null) dom.window.localStorage.setItem('mucli-accent', stored);
    dom.window.eval(readFileSync(resolve(root, 'mu/gui/static/js/route_theme.js'), 'utf8'));
    if (dom.window.document.readyState === 'loading') await new Promise(done => dom.window.document.addEventListener('DOMContentLoaded', done));
    return dom.window;
}
const accentOf = w => w.document.documentElement.getAttribute('data-accent');
const pressed = w => [...w.document.querySelectorAll('[data-accent-choice][aria-pressed="true"]')].map(b => b.getAttribute('data-accent-choice'));

test('offers about a dozen accents', () => {
    assert.ok(choices.length >= 10 && choices.length <= 14, `${choices.length} choices`);
    assert.equal(new Set(choices).size, choices.length);
});

test('Automatic is the default and sets nothing', async () => {
    const w = await page();
    assert.equal(accentOf(w), null);
    assert.deepEqual(pressed(w), ['auto']);
});

test('a stored accent applies on load; an unknown one falls back to Automatic', async () => {
    const w = await page(choices[3]);
    assert.equal(accentOf(w), choices[3]);
    assert.deepEqual(pressed(w), [choices[3]]);
    assert.equal(accentOf(await page('not-a-colour')), null);
});

test('choosing an accent stores, applies and announces it; Automatic clears it', async () => {
    const w = await page();
    const seen = [];
    w.addEventListener('mucli-accent-change', e => seen.push(e.detail.accent));
    w.document.querySelector(`[data-accent-choice="${choices[5]}"]`).click();
    assert.equal(accentOf(w), choices[5]);
    assert.equal(w.localStorage.getItem('mucli-accent'), choices[5]);
    assert.deepEqual(pressed(w), [choices[5]]);
    w.document.querySelector('[data-accent-choice="auto"]').click();
    assert.equal(accentOf(w), null);
    assert.equal(w.localStorage.getItem('mucli-accent'), 'auto');
    assert.deepEqual(seen, [choices[5], 'auto']);
});
