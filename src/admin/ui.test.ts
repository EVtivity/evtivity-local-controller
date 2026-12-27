// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { STYLESHEET_PATH, securityHeaders } from './http.js';
import { ADMIN_CSS } from './style.js';
import { Forms, admissionLabel, banner, modeLabel, p, page, table } from './ui.js';

describe('admin page markup (owner decision 2026-12-19)', () => {
  it('loads only the same-origin stylesheet, with no inline style the CSP would have to allow', () => {
    const html = page('Status', p('<i>x</i>'), {
      path: '/',
      identity: 'LC-<1>',
      mode: 'Universal mode',
      universal: true,
      csrf: 'tok',
    }).toString();
    expect(html).toContain(`<link rel="stylesheet" href="${STYLESHEET_PATH}">`);
    expect(html).not.toMatch(/<style|style=/);
    expect(html).toContain('LC-&lt;1&gt;');
    expect(html).toContain('<p>&lt;i&gt;x&lt;/i&gt;</p>');
    expect(html).toContain('<a href="/" aria-current="page">Status</a>');
    const csp = securityHeaders()['content-security-policy'];
    expect(csp).toContain("style-src 'self'");
    expect(csp).not.toContain('unsafe-inline');
    expect(ADMIN_CSS).toContain('prefers-color-scheme:dark');
  });

  it('hides the settings pages from the nav in EVtivity mode', () => {
    const html = page('Status', null, {
      path: '/',
      identity: 'LC',
      mode: 'EVtivity mode',
      universal: false,
      csrf: 'tok',
    }).toString();
    expect(html).not.toContain('href="/layout"');
    expect(html).toContain('href="/audit"');
  });

  it('ties each label to its own field, with the hint and the error next to it', () => {
    const f = new Forms(null);
    const a = f.field('Breaker rating', 'breakerRatingAmps', {
      type: 'number',
      unit: 'A',
      required: true,
      hint: 'The <main> breaker.',
      error: 'Must be a number.',
      value: '"63"',
    });
    const b = f.field('Name', 'name');
    expect(a.toString()).toBe(
      '<div class="field"><label for="f1">Breaker rating <span class="unit">(A)</span> <span class="req" aria-hidden="true">*</span></label><input id="f1" name="breakerRatingAmps" required aria-describedby="f1-hint f1-error" aria-invalid="true" type="number" step="any" inputmode="decimal" value="&quot;63&quot;"><p class="hint" id="f1-hint">The &lt;main&gt; breaker.</p><p class="field-error" id="f1-error">Must be a number.</p></div>',
    );
    expect(b.toString()).toContain('<label for="f2">Name</label><input id="f2" name="name"');
  });

  it('keeps a stored value outside a select list selectable, so a save never changes it', () => {
    const html = new Forms(null).field('Boot answer', 'x', {
      value: 'Odd',
      options: [['Pending', 'Pending']],
    });
    expect(html.toString()).toContain('<option value="Odd" selected>Odd</option>');
  });

  it('puts the CSRF token and the hidden values in every form, and none without a session', () => {
    const f = new Forms('to"k', { version: '7' });
    const hidden =
      '<input type="hidden" name="csrf" value="to&quot;k"><input type="hidden" name="version" value="7">';
    expect(f.form('/x', 'Save').toString()).toContain(`action="/x">${hidden}<div`);
    const o = { open: 'Remove', warning: 'It goes.', check: 'Remove it', submit: 'Remove' };
    expect(f.confirm('/x', { ...o, hidden: { id: 'a' } }).toString()).toMatch(
      /name="version" value="7"><input type="hidden" name="id" value="a"><div class="check"><input type="checkbox" id="f1" name="confirm" value="1" required>/,
    );
    expect(new Forms(null).form('/setup', 'Set Up').toString()).not.toContain('hidden');
  });

  it('escapes every text a table and a banner show, and shows a component in a cell as it is', () => {
    expect(table(null, [['<a>', p('<b>')]]).toString()).toContain(
      '<tr><th scope="row">&lt;a&gt;</th><td><p>&lt;b&gt;</p></td></tr>',
    );
    expect(banner('bad', '<x>', ['<y>']).toString()).toBe(
      '<div class="banner bad" role="alert"><p>&lt;x&gt;</p><ul><li>&lt;y&gt;</li></ul></div>',
    );
  });

  it('names modes and admission in plain words', () => {
    expect(modeLabel('universal')).toBe('Universal mode');
    expect(modeLabel('evtivity')).toBe('EVtivity mode');
    expect(admissionLabel('member_list')).toBe('Station list');
    expect(admissionLabel('layout')).toBe('Stations of the panel layout');
    expect(admissionLabel('open')).toBe('Any station the CSMS accepts');
  });
});
