// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Writes the pages of the macOS installer: resources/*.html with the style and version filled in,
// and the license page from LICENSE. Usage: LC_VERSION=... node pages.mjs <folder>

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const out = process.argv[2];
const read = (path) => readFileSync(join(HERE, path), 'utf8');
const style = `<style>${read('resources/style.css')}</style>`;

for (const page of ['welcome.html', 'conclusion.html']) {
  const html = read(`resources/${page}`)
    .replace('<!--style-->', style)
    .replaceAll('@VERSION@', process.env.LC_VERSION);
  writeFileSync(join(out, page), html);
}

/** The few Markdown forms LICENSE uses; every other character is shown as it is. */
const escape = (text) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const inline = (text) =>
  escape(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`(.+?)`/g, '<code>$1</code>');
const body = [];
let list = false;
for (const line of read('../../LICENSE').split('\n')) {
  const item = /^- (.*)$/.exec(line);
  if (list && item === null) body.push('</ul>');
  if (!list && item !== null) body.push('<ul>');
  list = item !== null;
  const heading = /^(#+) (.*)$/.exec(line);
  if (item !== null) body.push(`<li>${inline(item[1])}</li>`);
  else if (heading !== null) {
    const tag = heading[1].length === 1 ? 'h1' : 'h3';
    body.push(`<${tag}>${inline(heading[2])}</${tag}>`);
  } else if (line === '---') body.push('<hr>');
  else if (line !== '') body.push(`<p>${inline(line)}</p>`);
}
if (list) body.push('</ul>');
writeFileSync(
  join(out, 'license.html'),
  `<!doctype html>\n<html lang="en"><head><meta charset="utf-8">${style}</head><body>\n${body.join('\n')}\n</body></html>\n`,
);
