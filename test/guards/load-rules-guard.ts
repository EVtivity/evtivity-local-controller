// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The one-copy guard of the load management rules in the Local Controller (plan 10.4, I2, F40):
// every load decision is made by the pinned @evtivity/load-rules package. Four checks over every
// LC source, test and script file:
//
// 1. Names: no function, class or top-level constant carries a value name the package exports.
// 2. Function fingerprints: no function body has the token shape of a package function.
//    The package ships compiled JavaScript, so each LC TypeScript file is first stripped of its
//    types (TypeScript transpile, the package's ES2022 target); identifiers and literals become
//    placeholders and comments and spacing drop out, so a renamed, reformatted or typed copy
//    still matches. A match whose literals differ is reported as a variant.
// 3. File fingerprints: no file has the token shape of a package file.
// 4. load-balancer/: no function named like a rules decision (allocation, capacity or limit
//    counting), and no import other than @evtivity/load-rules, node: builtins and LC modules.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/** Bodies shorter than this many tokens are left out (one-line guards shared by unrelated code). */
export const MIN_TOKENS = 23;

/** Names of a rules decision: a load-balancer/ function named like this is local rules code. */
export const DECISION_NAME =
  /(compute|allocat|share|split|cut|reduce|fit|floor|pause|resume|stop|capacity|might|enforce)/i;

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage']);

/** Every .ts, .mts, .js, .mjs and .cjs file under `dir` (declaration files left out). */
export function codeFiles(dir: string): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (SKIP_DIRS.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...codeFiles(full));
    else if (/\.(ts|mts|js|mjs|cjs)$/.test(name) && !name.endsWith('.d.ts')) out.push(full);
  }
  return out.sort();
}

/** The JavaScript the package would carry for a TypeScript file: types stripped, ES2022. */
export function toJavaScript(file: string, text: string): string {
  if (!/\.(ts|mts)$/.test(file)) return text;
  return ts.transpileModule(text, {
    fileName: file,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      removeComments: true,
    },
  }).outputText;
}

const LITERALS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.RegularExpressionLiteral,
]);

/** Token shape: identifiers as `$`; with `masked`, every literal as `#` too. */
export function tokenShape(text: string, masked: boolean): string[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const tokens: string[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    if (kind === ts.SyntaxKind.Identifier) tokens.push('$');
    else if (masked && LITERALS.has(kind)) tokens.push('#');
    else tokens.push(scanner.getTokenText());
  }
  return tokens;
}

const hash = (tokens: string[]): string =>
  createHash('sha256').update(tokens.join(' ')).digest('hex');

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

interface FunctionInfo {
  name: string;
  fingerprint: string | null;
  exact: string;
}

/** The name a function goes by in an anonymous function's place, when it has none at all. */
export const ANONYMOUS = '<anonymous>';

/**
 * The name of a function-like node, from wherever the source gives it one (review M4): its own
 * name; the variable, object property, class field or assignment target that holds it;
 * `default` for a default export; `constructor`. Every function-like node gets a name, so no body
 * escapes the fingerprint check.
 */
function functionName(node: ts.Node): string | null {
  if (!(
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  )) {
    return null;
  }
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (!ts.isArrowFunction(node) && node.name !== undefined) return node.name.getText();
  if (ts.isFunctionDeclaration(node)) return 'default';
  const parent = node.parent;
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent)) &&
    parent.name.getText() !== ''
  ) {
    return parent.name.getText().replace(/^['"]|['"]$/g, '');
  }
  if (ts.isExportAssignment(parent)) return 'default';
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isPropertyAccessExpression(parent.left)
  ) {
    return parent.left.name.getText();
  }
  return ANONYMOUS;
}

/** Each function-like node of a JavaScript text with its name and body fingerprints. */
export function functionsOf(file: string, js: string): FunctionInfo[] {
  const source = parse(file, js);
  const out: FunctionInfo[] = [];
  const visit = (node: ts.Node): void => {
    const name = functionName(node);
    const body = (node as { body?: ts.Node }).body;
    if (name !== null && body !== undefined) {
      const text = body.getText(source);
      const shape = tokenShape(text, true);
      out.push({
        name,
        fingerprint: shape.length >= MIN_TOKENS ? hash(shape) : null,
        exact: hash(tokenShape(text, false)),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Top-level constant, class and function names a JavaScript text declares. */
export function topLevelNames(file: string, js: string): string[] {
  const source = parse(file, js);
  const out: string[] = [];
  for (const st of source.statements) {
    if ((ts.isClassDeclaration(st) || ts.isFunctionDeclaration(st)) && st.name !== undefined) {
      out.push(st.name.text);
    }
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name)) out.push(d.name.text);
    }
  }
  return out;
}

function exportedNames(file: string, js: string): string[] {
  const source = parse(file, js);
  const out: string[] = [];
  for (const st of source.statements) {
    const exported = ts.canHaveModifiers(st)
      ? (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      : false;
    if (!exported) continue;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) out.push(d.name.text);
      }
    } else if (
      (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) &&
      st.name !== undefined
    ) {
      out.push(st.name.text);
    }
  }
  return out;
}

export interface RulesInventory {
  names: Map<string, string>;
  functions: Map<string, { label: string; exact: string }>;
  files: Map<string, string>;
}

/** What the pinned package holds, read from its compiled `dist` folder. */
export function rulesInventory(distDir: string): RulesInventory {
  const names = new Map<string, string>();
  const functions = new Map<string, { label: string; exact: string }>();
  const files = new Map<string, string>();
  for (const file of codeFiles(distDir)) {
    const rel = path.relative(distDir, file);
    if (rel === 'index.js') continue;
    const js = readFileSync(file, 'utf8');
    for (const name of exportedNames(file, js)) names.set(name, rel);
    for (const fn of functionsOf(file, js)) {
      if (fn.fingerprint !== null) {
        functions.set(fn.fingerprint, { label: `${rel}#${fn.name}`, exact: fn.exact });
      }
    }
    files.set(hash(tokenShape(toJavaScript(file, js), true)), rel);
  }
  return { names, functions, files };
}

function loadBalancerImportFindings(rel: string, file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const check = (spec: string): void => {
    const allowed =
      spec === '@evtivity/load-rules' ||
      spec.startsWith('@evtivity/load-rules/') ||
      spec.startsWith('node:') ||
      spec.startsWith('./') ||
      spec.startsWith('../') ||
      (rel.endsWith('.test.ts') && spec === 'vitest');
    if (!allowed)
      out.push(`${rel} imports ${spec} (load-balancer/ may only call @evtivity/load-rules)`);
  };
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      check(node.moduleSpecifier.text);
    }
    // Dynamic `import()` and `require()` too (M4); a computed specifier is refused outright.
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isStringLiteralLike(arg)) check(arg.text);
      else
        out.push(
          `${rel} loads a computed module (load-balancer/ may only call @evtivity/load-rules)`,
        );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/**
 * Every place in `files` that redefines a rules name, holds a copy of a rules function or file,
 * or (under load-balancer/) holds local decision code. `root` makes paths relative.
 */
export function duplicateFindings(options: {
  distDir: string;
  files: string[];
  root: string;
  inventory?: RulesInventory;
}): string[] {
  const inventory = options.inventory ?? rulesInventory(options.distDir);
  const findings: string[] = [];
  for (const file of options.files) {
    const rel = path.relative(options.root, file).split(path.sep).join('/');
    const text = readFileSync(file, 'utf8');
    const js = toJavaScript(file, text);
    const fileModule = inventory.files.get(hash(tokenShape(js, true)));
    if (fileModule !== undefined) findings.push(`${rel} copy of the file ${fileModule}`);
    const inLoadBalancer = rel.split('/').includes('load-balancer');
    for (const fn of functionsOf(file, js)) {
      const copied = fn.fingerprint === null ? undefined : inventory.functions.get(fn.fingerprint);
      if (copied !== undefined) {
        const how = copied.exact === fn.exact ? 'copies' : 'is a variant of (other literals)';
        findings.push(`${rel} ${fn.name} ${how} ${copied.label}`);
      } else if (fn.name !== ANONYMOUS && inventory.names.has(fn.name)) {
        findings.push(
          `${rel} ${fn.name} redefines ${String(inventory.names.get(fn.name))}#${fn.name}`,
        );
      } else if (inLoadBalancer && DECISION_NAME.test(fn.name)) {
        findings.push(`${rel} ${fn.name} is local decision code in load-balancer/`);
      }
    }
    for (const name of topLevelNames(file, js)) {
      if (!inventory.names.has(name)) continue;
      if (findings.some((f) => f.startsWith(`${rel} ${name} `))) continue;
      findings.push(`${rel} ${name} redefines ${String(inventory.names.get(name))}#${name}`);
    }
    if (inLoadBalancer) findings.push(...loadBalancerImportFindings(rel, file, text));
  }
  return findings;
}
