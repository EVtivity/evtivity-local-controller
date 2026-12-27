// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The admin page's one script, served same-origin at `/admin.js` (the content policy allows no
 * other and no inline one). Every form works without it: it only saves typing. It holds no data.
 *
 * - `#code=` in the address: the installer opens the first-run page with it. A browser never sends
 *   that part to a server; the script moves it into the field and takes it out of the address and
 *   the history entry at once, on whatever page it lands. The page then asks only for a password.
 * - A file input with `data-into` puts the text of the chosen file into that field.
 * - The repeated password is compared before the form goes out.
 * - A button with `data-copy` copies the text of that element.
 * - The minimum power of a station shows only while its EVSEs name a DC one.
 * - An element with `data-wait` asks until the controller answers that it is done.
 */
export const ADMIN_JS = `'use strict';
(() => {
  const byId = (id) => document.getElementById(id);
  const code = /^#code=([\\w-]{1,64})$/.exec(location.hash);
  if (code) {
    history.replaceState(null, '', location.pathname + location.search);
    const field = document.querySelector('form[action="/setup"] input[name="code"]');
    if (field) {
      field.value = code[1];
      for (const e of document.querySelectorAll('[data-without-code]')) e.hidden = true;
    }
  }
  const repeat = document.querySelector('input[name="repeat"]');
  if (repeat) {
    const first = document.querySelector('input[name="password"]');
    const check = () =>
      repeat.setCustomValidity(repeat.value === first.value ? '' : 'The two passwords are not the same.');
    first.addEventListener('input', check);
    repeat.addEventListener('input', check);
  }
  for (const input of document.querySelectorAll('input[type="file"][data-into]')) {
    input.closest('.file').hidden = false;
    const paste = byId(input.dataset.into);
    paste.closest('details').open = paste.value !== '';
    input.addEventListener('change', async () => {
      const file = input.files[0];
      if (!file) return;
      const field = byId(input.dataset.into);
      field.value = file.size > 262144 ? '' : await file.text();
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  for (const button of document.querySelectorAll('button[data-copy]')) {
    button.hidden = false;
    button.addEventListener('click', async () => {
      const text = byId(button.dataset.copy).textContent;
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = 'Copied';
      } catch {
        getSelection().selectAllChildren(byId(button.dataset.copy));
      }
    });
  }
  for (const evses of document.querySelectorAll('input[name="evses"]')) {
    const minimum = evses.form.elements.minPowerKw.closest('.field');
    const show = () => {
      minimum.hidden = !/:\\s*dc\\s*:/i.test(evses.value);
    };
    evses.addEventListener('input', show);
    show();
  }
  const waiting = document.querySelector('[data-wait]');
  if (waiting) {
    let silent = 0;
    const ask = async () => {
      try {
        const res = await fetch('/start/state', { cache: 'no-store' });
        silent = 0;
        if (res.redirected) location.href = '/sign-in';
        else if (res.ok) {
          const state = await res.json();
          if (state.done) location.href = waiting.dataset.wait;
          else {
            byId('wait-for').textContent = state.waits;
            byId('wait-problem').textContent = state.problem?.text || '';
            byId('wait-detail').textContent = state.problem?.detail || '';
          }
        }
      } catch {
        // The controller restarts, or the browser does not know its new certificate.
        silent += 1;
      }
      byId('wait-slow').hidden = silent < 5;
      setTimeout(ask, 1500);
    };
    setTimeout(ask, 1500);
  }
})();
`;
