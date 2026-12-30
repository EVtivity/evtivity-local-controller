// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { LOGO_PATH, SCRIPT_PATH, STYLESHEET_PATH } from './http.js';

/**
 * Every UI element of the admin page. A page builds its body from these components and holds no
 * HTML tag itself (`test/guards/admin-ui.test.ts`). A string a page passes in is text and is
 * escaped here; only a component returns `Html`, which is shown as it is.
 */
class Html {
  readonly #markup: string;
  constructor(markup: string) {
    this.#markup = markup;
  }
  toString(): string {
    return this.#markup;
  }
}
export type { Html };

/** What a component shows: text (escaped), other components, or nothing (null, false). */
export type Content = string | Html | null | false | readonly Content[];

function esc(value: string): string {
  if (!/[&<>"']/.test(value)) return value;
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function render(content: Content): string {
  if (typeof content === 'string') return esc(content);
  if (content === null || content === false) return '';
  if (content instanceof Html) return content.toString();
  let out = '';
  for (const part of content) out += render(part);
  return out;
}

/** Markup with every value in it rendered as content: escaped unless a component made it. */
function markup(parts: TemplateStringsArray, ...values: Content[]): Html {
  let out = parts[0] ?? '';
  for (let i = 0; i < values.length; i++) out += render(values[i] ?? null) + (parts[i + 1] ?? '');
  return new Html(out);
}

/** Attributes in the given order: true is a bare attribute, undefined and false leave it out. */
function attrs(values: Record<string, string | number | boolean | undefined>): Html {
  let out = '';
  for (const name in values) {
    const v = values[name];
    if (v === true) out += ` ${name}`;
    else if (v !== undefined && v !== false) out += ` ${name}="${esc(String(v))}"`;
  }
  return new Html(out);
}

/** The nav links; `universal`: a settings page EVtivity mode does not show (decision D2). */
const NAV: readonly { href: string; label: string; universal: boolean }[] = [
  { href: '/', label: 'Status', universal: false },
  { href: '/csms', label: 'CSMS', universal: true },
  { href: '/members', label: 'Members', universal: true },
  { href: '/layout', label: 'Panel Layout', universal: true },
  { href: '/offline', label: 'Offline', universal: true },
  { href: '/certificate', label: 'Certificate', universal: true },
  { href: '/held', label: 'Refused Messages', universal: false },
  { href: '/updates', label: 'Updates', universal: true },
  { href: '/mode', label: 'Mode', universal: false },
  { href: '/audit', label: 'Audit Log', universal: false },
  { href: '/account', label: 'Account', universal: false },
];

/** What a signed-in page shows around its body: the controller, its mode, the nav and sign-out. */
export interface PageFrame {
  path: string;
  identity: string;
  /** The running mode in plain words ("Universal mode"). */
  mode: string;
  universal: boolean;
  /** The session's CSRF token, for the sign-out form. */
  csrf: string;
}

const logo = (size: number): Html =>
  markup`<img${attrs({ src: LOGO_PATH, alt: '', width: size, height: size })}>`;

/** The guided setup around its page: the steps, which one this is, and the way out. */
export interface SetupFrame {
  steps: readonly string[];
  /** The index of this step. */
  at: number;
  csrf: string;
  /** The last page: nothing is left to continue. */
  end?: boolean;
}

/** The pages before the sign-in say which controller this is. */
export interface OpenFrame {
  signedOut: true;
  identity: string;
}

/**
 * One admin page: server-rendered HTML, the same-origin stylesheet, script and logo only. Without
 * a frame (first run, sign-in, refusals) and in the guided setup it is centered under the logo.
 */
export function page(
  title: string,
  body: Content,
  frame: PageFrame | SetupFrame | OpenFrame | null,
  lead?: string,
): Html {
  const named = frame !== null && 'signedOut' in frame ? frame.identity : null;
  const head = markup`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${named !== null && `${named} - `}${title} - EVtivity Local Controller</title><link rel="icon" type="image/svg+xml" href="${LOGO_PATH}"><link rel="stylesheet" href="${STYLESHEET_PATH}"><script src="${SCRIPT_PATH}" defer></script></head>`;
  if (frame === null || 'signedOut' in frame) {
    return markup`${head}<body><main class="auth"><div class="auth-brand">${logo(64)}<span class="wordmark">EVtivity</span><span class="note">Local Controller</span>${named !== null && markup`<span class="identity">${named}</span>`}</div><section class="card"><h1>${title}</h1>${body}</section></main></body></html>`;
  }
  if ('steps' in frame) {
    const steps = frame.steps.map(
      (s, i) =>
        markup`<li${attrs({ 'aria-current': i === frame.at && 'step' })} class="${i < frame.at ? 'done' : 'todo'}">${s}</li>`,
    );
    return markup`${head}<body><main class="setup"><div class="auth-brand">${logo(48)}<span class="wordmark">EVtivity</span><span class="note">Local Controller</span></div><ol class="steps">${steps}</ol><section class="card"><h1>${title}</h1>${lead !== undefined && markup`<p class="lead">${lead}</p>`}${body}</section>${frame.end !== true && markup`<p class="later"><a href="/">Continue later</a></p>`}</main></body></html>`;
  }
  const links = NAV.filter((n) => frame.universal || !n.universal).map(
    (n) =>
      markup`<li><a${attrs({ href: n.href, 'aria-current': n.href === frame.path && 'page' })}>${n.label}</a></li>`,
  );
  const signOut = new Forms(frame.csrf).form('/sign-out', 'Sign Out', null, { kind: 'secondary' });
  return markup`${head}<body><header class="top"><a class="brand" href="/">${logo(32)}<span class="wordmark">EVtivity</span><span class="product">Local Controller</span></a><p class="who"><span class="identity">${frame.identity}</span> ${badge(frame.mode, 'ok')}</p></header><nav aria-label="Pages"><ul>${links}</ul>${signOut}</nav><main><div class="page-head"><h1>${title}</h1>${lead !== undefined && markup`<p class="lead">${lead}</p>`}</div>${body}</main></body></html>`;
}

export const p = (...content: Content[]): Html => markup`<p>${content}</p>`;
/** An explanation above a form. */
export const note = (...content: Content[]): Html => markup`<p class="note">${content}</p>`;
/** A smaller explanation under a value. */
export const hint = (...content: Content[]): Html => markup`<p class="hint">${content}</p>`;
/** A technical value: an address or a certificate subject. */
export const mono = (value: string): Html => markup`<p class="mono">${value}</p>`;
/** The next step of the guided setup, as a button. */
export const nextStep = (href: string, text: string): Html =>
  markup`<div class="actions"><a class="btn primary" href="${href}">${text}</a></div>`;

/** Values to choose from instead of typing one: each a link that opens the page with it. */
export const picks = (label: string, items: readonly { href: string; text: string }[]): Html =>
  markup`<div class="picks"><span class="hint">${label}</span>${items.map((i) => markup`<a class="btn secondary" href="${i.href}">${i.text}</a>`)}</div>`;

/** The technical words of a problem, small, for whoever helps. */
export const technical = (text: string): Html => markup`<p class="hint technical">${text}</p>`;

/** What the page does not need once the code came with its address; the script hides it. */
export const withoutCode = (...content: Content[]): Html =>
  markup`<div data-without-code>${content}</div>`;

/** Fields only shown while the select before them does not say `public`: the browser decides. */
export const unlessPublic = (...content: Content[]): Html =>
  markup`<div class="unless-public">${content}</div>`;

/** A decision between a few ways to go on: each a link with one sentence. */
export const choices = (
  items: readonly { href: string; title: string; text: string; tag?: string }[],
): Html =>
  markup`<ul class="choices">${items.map(
    (c) =>
      markup`<li><a href="${c.href}"><strong>${c.title}${c.tag !== undefined && [' ', badge(c.tag, 'plain')]}</strong><span class="note">${c.text}</span></a></li>`,
  )}</ul>`;

let copies = 0;
/** A value other people need, with a button that copies it. */
export function copyable(value: string): Html {
  copies = (copies + 1) % 1_000_000;
  const id = `copy${String(copies)}`;
  return markup`<div class="copy"><p class="mono" id="${id}">${value}</p><button type="button" class="btn secondary" data-copy="${id}" hidden>Copy</button></div>`;
}

/** Waits for the controller and then goes on to `next`; without the script the link does. */
export const waiting = (next: string, text: string): Html =>
  markup`<div class="waiting" data-wait="${next}" role="status"><span class="spinner"></span>${p(text)}</div><p class="note" id="wait-for"></p><p class="note" id="wait-slow" hidden>No answer yet. When the controller has a new certificate, the browser warns once more, as at the start. ${link(next, 'Open the page')} and continue.</p><p class="field-error" id="wait-problem"></p><p class="hint technical" id="wait-detail"></p><p class="hint">${link(next, 'Check now')}</p>`;

export const link = (href: string, text: string): Html => markup`<a href="${href}">${text}</a>`;

/** The note a form with required fields carries. */
export const REQUIRED_NOTE = note(
  'Fields marked ',
  markup`<span class="req">*</span>`,
  ' are required.',
);

export type Tone = 'ok' | 'off' | 'bad' | 'warn' | 'info';

/** A status as a colored badge; `plain` names a kind of thing and has no status dot. */
export const badge = (text: string, tone: Tone | 'plain'): Html =>
  markup`<span class="badge ${tone}">${text}</span>`;

/** A message above or in a page: a text, a list of problems, or both. */
export function banner(
  tone: 'ok' | 'bad' | 'warn',
  text: string | null,
  items: readonly string[] = [],
): Html {
  const role = { ok: 'status', bad: 'alert', warn: undefined }[tone];
  const list = items.length > 0 && markup`<ul>${items.map((i) => markup`<li>${i}</li>`)}</ul>`;
  return markup`<div class="banner ${tone}"${attrs({ role })}>${text !== null && p(text)}${list}</div>`;
}

/** What a page shows when it has nothing yet, and what to do next. */
export const emptyState = (title: string, next: string): Html =>
  markup`<div class="empty-state"><strong>${title}</strong>${p(next)}</div>`;

/** A section of a page. */
export const card = (heading: string | null, ...content: Content[]): Html =>
  markup`<section class="card">${heading !== null && markup`<h2>${heading}</h2>`}${content}</section>`;

/** The summary tiles of the Status page. */
export const tiles = (
  items: readonly { label: string; badge?: Html; value?: string; mono?: boolean; hint: Content }[],
): Html =>
  markup`<div class="tiles">${items.map(
    (t) =>
      markup`<div class="tile"><p class="tile-label">${t.label}</p>${t.badge !== undefined && p(t.badge)}${t.value !== undefined && markup`<p class="tile-value${t.mono === true && ' small'}">${t.value}</p>`}${t.hint !== null && hint(t.hint)}</div>`,
  )}</div>`;

/**
 * A table that scrolls sideways on a narrow screen instead of the whole page. Without a head it
 * lists details: the first cell of each row names the row.
 */
export function table(
  head: readonly string[] | null,
  rows: readonly (readonly Content[])[],
  empty = 'None',
): Html {
  const cell = (c: Content, i: number): Html =>
    head === null && i === 0 ? markup`<th scope="row">${c}</th>` : markup`<td>${c}</td>`;
  const body =
    rows.length === 0
      ? markup`<tr><td colspan="${String(head?.length ?? 2)}" class="empty">${empty}</td></tr>`
      : rows.map((r) => markup`<tr>${r.map(cell)}</tr>`);
  const top =
    head !== null &&
    markup`<thead><tr>${head.map((h) => markup`<th scope="col">${h}</th>`)}</tr></thead>`;
  return markup`<div class="table-wrap"><table>${top}<tbody>${body}</tbody></table></div>`;
}

/** A collapsed section: no script, the browser opens and closes it. */
export const more = (summary: string, ...content: Content[]): Html =>
  markup`<details class="more"><summary>${summary}</summary>${content}</details>`;

/** A node or station of the panel layout: its kind, its name and what it can carry. */
export interface LayoutItem {
  /** The id of its card, which the tree links to. */
  id: string;
  kind: string;
  name: string;
  meta: string;
}
export interface TreeItem extends LayoutItem {
  children: readonly TreeItem[];
}

/** The form card of a node or station; a station's card sits inside its circuit's. */
export const nodeCard = (item: LayoutItem, ...content: Content[]): Html =>
  markup`<section class="card node-card" id="${item.id}"><div class="node-head">${badge(item.kind, 'plain')}<h3>${item.name}</h3><span class="meta">${item.meta}</span></div>${content}</section>`;

const branch = (items: readonly TreeItem[]): Content =>
  items.map(
    (i) =>
      markup`<li><a href="#${i.id}">${badge(i.kind, 'plain')} ${i.name} <span class="meta">${i.meta}</span></a>${i.children.length > 0 && markup`<ul>${branch(i.children)}</ul>`}</li>`,
  );

/** The layout tree beside the cards its entries link to. */
export const treeSplit = (root: TreeItem, ...content: Content[]): Html =>
  markup`<div class="layout-split"><aside class="card tree-card" aria-label="Layout tree"><h2>Tree</h2><ul class="tree">${branch([root])}</ul></aside><div>${content}</div></div>`;

const SELECTED = markup` selected`;

export interface FormOptions {
  kind?: 'primary' | 'secondary' | 'danger';
  /** Hidden values the form posts, in this order. */
  hidden?: Record<string, string>;
}

export interface FieldOptions {
  value?: unknown;
  /** The input type (default text); `number` takes any step unless `step` says otherwise. */
  type?: 'text' | 'number' | 'password' | 'url';
  required?: boolean;
  /** Shown after the label in brackets: "Breaker (A)". */
  unit?: string;
  /** A sentence under the field. */
  hint?: string;
  /** The error of this field, shown next to it. */
  error?: string | null;
  min?: number;
  max?: number;
  step?: number | 'any';
  pattern?: string;
  autocomplete?: string;
  minlength?: number;
  /** A select of these [value, label] options in place of an input. */
  options?: readonly (readonly [string, string])[];
  textarea?: boolean;
  /** A text field a chosen file can fill: the file types to offer. */
  file?: string;
  placeholder?: string;
}

/** A field's hint and error, and the ids its control names them by. */
function described(id: string, o: FieldOptions): { by: string | false; notes: Html[] } {
  const styles = { hint: 'hint', error: 'field-error' };
  const shown = (['hint', 'error'] as const).filter((key) => (o[key] ?? '') !== '');
  return {
    by: shown.length > 0 && shown.map((key) => `${id}-${key}`).join(' '),
    notes: shown.map(
      (key) => markup`<p class="${styles[key]}" id="${id}-${key}">${o[key] ?? null}</p>`,
    ),
  };
}

/**
 * The forms of one page. Each field is a label tied to its own input by `for` and `id`, stacked
 * above it, with its unit, a required mark, a hint and its error next to it. One instance per
 * rendered page keeps the ids unique and puts the session's CSRF token, and `hidden`, in every
 * form (null: a page before sign-in, which has no session).
 */
export class Forms {
  #n = 0;
  readonly #hidden: Record<string, string>;

  constructor(csrf: string | null, hidden: Record<string, string> = {}) {
    this.#hidden = csrf === null ? hidden : { csrf, ...hidden };
  }

  #id(): string {
    this.#n += 1;
    return `f${String(this.#n)}`;
  }

  form(action: string, submit: string, fields: Content = null, o: FormOptions = {}): Html {
    const hidden = Object.entries({ ...this.#hidden, ...o.hidden }).map(
      ([name, value]) => markup`<input type="hidden" name="${name}" value="${value}">`,
    );
    return markup`<form method="post" action="${action}">${hidden}${fields}<div class="actions"><button type="submit" class="btn ${o.kind ?? 'primary'}">${submit}</button></div></form>`;
  }

  /**
   * A destructive action with its confirmation step built into the page (no script, no browser
   * dialog): the button opens a box that says what happens, and with `check` the form needs the
   * box ticked (`confirm=1`, checked again by the server).
   */
  confirm(
    action: string,
    o: FormOptions & { open: string; warning: string; check?: string; submit: string },
    fields: Content = null,
  ): Html {
    const check = o.check !== undefined && this.check(o.check, 'confirm', { required: true });
    const form = this.form(action, o.submit, [fields, check], { ...o, kind: 'danger' });
    return markup`<details class="confirm"><summary class="btn danger-outline">${o.open}</summary><div class="confirm-box">${p(o.warning)}${form}</div></details>`;
  }

  field(label: string, name: string, o: FieldOptions = {}): Html {
    const id = this.#id();
    const { by, notes } = described(id, o);
    const value = typeof o.value === 'string' || typeof o.value === 'number' ? String(o.value) : '';
    const common = markup` id="${id}" name="${name}"${attrs({
      required: o.required === true && o.file === undefined,
      'aria-describedby': by,
      'aria-invalid': (o.error ?? '') !== '' && 'true',
      autocomplete: o.autocomplete,
    })}`;
    let control: Html;
    if (o.options !== undefined) {
      const known = o.options.some(([v]) => v === value);
      // A stored value outside the list stays selectable, so a save never changes it silently.
      const options = known || value === '' ? o.options : [...o.options, [value, value] as const];
      control = markup`<select${common}>${options.map(
        ([v, text]) => markup`<option value="${v}"${v === value && SELECTED}>${text}</option>`,
      )}</select>`;
    } else if (o.textarea === true) {
      control = markup`<textarea${common}>${value}</textarea>`;
    } else {
      const type = o.type ?? 'text';
      const number = type === 'number';
      control = markup`<input${common} type="${type}"${attrs({
        step: number && (o.step ?? 'any'),
        min: o.min,
        max: o.max,
        minlength: o.minlength,
        pattern: o.pattern,
        placeholder: o.placeholder,
        inputmode: number && 'decimal',
      })} value="${value}">`;
    }
    const unit = o.unit !== undefined && markup` <span class="unit">(${o.unit})</span>`;
    const req = o.required === true && markup` <span class="req" aria-hidden="true">*</span>`;
    if (o.file !== undefined) {
      // The script puts the chosen file into the text field, which is what the form sends. Without
      // the script only the text field is there. The server checks that it is not empty: a browser
      // cannot point at an empty field that is folded away.
      return markup`<div class="field"><label for="${id}-file">${label}${unit}${req}</label><div class="file" hidden><input type="file" id="${id}-file" data-into="${id}" accept="${o.file}"></div><details class="paste" open><summary>Paste as text instead</summary><label for="${id}">${label} as text</label>${control}</details>${notes}</div>`;
    }
    return markup`<div class="field"><label for="${id}">${label}${unit}${req}</label>${control}${notes}</div>`;
  }

  /** A required password field with the admin's current password, unless `o` says otherwise. */
  password(label: string, name = 'password', o: FieldOptions = {}): Html {
    return this.field(label, name, {
      type: 'password',
      required: true,
      autocomplete: 'current-password',
      ...o,
    });
  }

  /** A checkbox with its label after it. */
  check(label: string, name: string, o: FieldOptions & { checked?: boolean } = {}): Html {
    const id = this.#id();
    const { by, notes } = described(id, o);
    const state = attrs({ checked: o.checked, required: o.required, 'aria-describedby': by });
    return markup`<div class="check"><input type="checkbox" id="${id}" name="${name}" value="1"${state}><label for="${id}">${label}</label>${notes}</div>`;
  }
}

/** A grid of fields: one column on a phone, more on a wider screen. */
export const grid = (...fields: Content[]): Html => markup`<div class="grid">${fields}</div>`;

const MODES: Record<string, string> = { universal: 'Universal mode', evtivity: 'EVtivity mode' };
/** A controller mode in plain words. */
export const modeLabel = (mode: string): string => MODES[mode] ?? mode;

const ADMISSIONS: Record<string, string> = {
  member_list: 'Station list',
  layout: 'Stations of the panel layout',
  open: 'Any station the CSMS accepts',
};
/** Which stations the controller admits, in plain words. */
export const admissionLabel = (kind: string): string => ADMISSIONS[kind] ?? kind;
