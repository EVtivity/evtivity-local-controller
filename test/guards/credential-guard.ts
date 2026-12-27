// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// AST source guards of plan 10.4 (review L6), type-checked with the TypeScript 6 API:
//
// 1. No path persists or logs a plaintext station password (I8, LC.053). The guard follows the
//    station's Basic credentials by symbol, not by text: `StationCredentials.basic` and its
//    `password` and `header` (the header is the password in base64), and the Basic `header` of
//    `CsmsAuth`. Any reference to them (property access, element access, destructuring) outside
//    the listed modules is a finding, and so is any reference, or any value of the Basic
//    credentials type, inside the arguments of a logger call, `console`, `JSON.stringify` or a
//    store write (`put*`, `set*`, `write*`, `insert*`, `enqueue*`, `append*`, `upsert*`) anywhere.
// 2. No LC code builds `ChargingStationExternalConstraints` (K03.FR.08, K14.FR.06): string
//    constants are folded (concatenation and templates of literals), and a
//    `chargingProfilePurpose` the LC writes must be a string literal.

import path from 'node:path';
import ts from 'typescript';

/** Modules allowed to read the station's Basic credentials (and none of them may log or store them). */
export const CREDENTIAL_READERS = new Set([
  // Parses what a station presents and checks it against the limits and the cache.
  'src/station-server/index.ts',
  // Relays the header to the CSMS and hands the password to the credentials cache.
  'src/bridge/members.ts',
  // Sends the Basic header on the CSMS socket.
  'src/csms-link/connect.ts',
]);

const LOG_METHODS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'log']);
const STORE_WRITE = /^(put|set|write|insert|enqueue|append|upsert)([A-Z]|$)/;

/** A program over the LC sources, with some files replaced or added (mutation checks). */
export function lcProgram(root: string, overrides: Record<string, string> = {}): ts.Program {
  const configPath = path.join(root, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, (f) => ts.sys.readFile(f));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const virtual = new Map(
    Object.entries(overrides).map(([rel, text]) => [path.join(root, rel), text]),
  );
  const host = ts.createCompilerHost(parsed.options, true);
  const readFile = host.readFile.bind(host);
  host.readFile = (f) => virtual.get(path.resolve(f)) ?? readFile(f);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (f) => virtual.has(path.resolve(f)) || fileExists(f);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (f, lang, onError, create) => {
    const text = virtual.get(path.resolve(f));
    return text === undefined
      ? getSourceFile(f, lang, onError, create)
      : ts.createSourceFile(f, text, lang, true);
  };
  const names = [...new Set([...parsed.fileNames, ...virtual.keys()])];
  return ts.createProgram({ rootNames: names, options: parsed.options, host });
}

function relOf(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

function scanned(root: string, sf: ts.SourceFile): boolean {
  const rel = relOf(root, sf.fileName);
  return rel.startsWith('src/') && !rel.endsWith('.test.ts') && !rel.startsWith('src/testing/');
}

/** The tracked property symbols: StationCredentials.basic, its password and header, CsmsAuth's header. */
function trackedSymbols(
  program: ts.Program,
  root: string,
): { symbols: Set<ts.Symbol>; basicType: ts.Type } {
  const checker = program.getTypeChecker();
  const symbols = new Set<ts.Symbol>();
  let basicType: ts.Type | undefined;
  const station = program.getSourceFile(path.join(root, 'src/station-server/index.ts'));
  const connect = program.getSourceFile(path.join(root, 'src/csms-link/connect.ts'));
  if (station === undefined || connect === undefined) throw new Error('LC sources not found');
  for (const st of station.statements) {
    if (ts.isInterfaceDeclaration(st) && st.name.text === 'StationCredentials') {
      const iface = checker.getTypeAtLocation(st);
      const basic = iface.getProperty('basic');
      if (basic === undefined) throw new Error('StationCredentials.basic not found');
      symbols.add(basic);
      basicType = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(basic, st));
      for (const name of ['password', 'header']) {
        const prop = basicType.getProperty(name);
        if (prop === undefined) throw new Error(`StationCredentials.basic.${name} not found`);
        symbols.add(prop);
      }
    }
  }
  for (const st of connect.statements) {
    if (ts.isTypeAliasDeclaration(st) && st.name.text === 'CsmsAuth') {
      const union = checker.getTypeAtLocation(st);
      for (const member of union.isUnion() ? union.types : [union]) {
        const header = member.getProperty('header');
        if (header !== undefined) symbols.add(header);
      }
    }
  }
  if (basicType === undefined || symbols.size < 4) throw new Error('credential symbols not found');
  return { symbols, basicType };
}

function isSinkCall(node: ts.CallExpression): string | null {
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee)) {
    const name = callee.name.text;
    const receiver = callee.expression.getText();
    if (receiver === 'JSON' && name === 'stringify') return 'JSON.stringify';
    if (receiver === 'console') return 'console';
    if (LOG_METHODS.has(name)) return 'a log call';
    if (STORE_WRITE.test(name)) return 'a store write';
  }
  return null;
}

/** Every finding of the credential guard over the program's LC sources. */
export function credentialFindings(
  program: ts.Program,
  root: string,
  readers: ReadonlySet<string> = CREDENTIAL_READERS,
): string[] {
  const checker = program.getTypeChecker();
  const { symbols, basicType } = trackedSymbols(program, root);
  const findings: string[] = [];
  const symbolOf = (node: ts.Node): ts.Symbol | undefined => {
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = (node.propertyName ?? node.name).getText();
      const source = checker.getNonNullableType(checker.getTypeAtLocation(node.parent));
      return checker.getPropertyOfType(source, key);
    }
    if (ts.isPropertyAccessExpression(node)) return checker.getSymbolAtLocation(node.name);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      const source = checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
      return checker.getPropertyOfType(source, node.argumentExpression.text);
    }
    return undefined;
  };
  const holdsBasic = (node: ts.Node): boolean => {
    if (!ts.isExpression(node)) return false;
    const type = checker.getTypeAtLocation(node);
    const parts = type.isUnion() ? type.types : [type];
    return parts.some((t) => t === basicType);
  };
  for (const sf of program.getSourceFiles()) {
    if (!scanned(root, sf)) continue;
    const rel = relOf(root, sf.fileName);
    const visit = (node: ts.Node, sink: string | null): void => {
      const symbol = symbolOf(node);
      const tracked = symbol !== undefined && symbols.has(symbol);
      if (tracked && !readers.has(rel)) {
        findings.push(`${rel} reads ${symbol.name} of the station credentials`);
      }
      if (sink !== null && (tracked || holdsBasic(node))) {
        findings.push(`${rel} passes the station credentials to ${sink}`);
      }
      let inner = sink;
      if (ts.isCallExpression(node)) {
        const kind = isSinkCall(node);
        if (kind !== null) {
          ts.forEachChild(node.expression, (c) => {
            visit(c, sink);
          });
          for (const arg of node.arguments) visit(arg, kind);
          return;
        }
      }
      if (inner !== null && ts.isFunctionLike(node)) inner = null;
      ts.forEachChild(node, (c) => {
        visit(c, inner);
      });
    };
    visit(sf, null);
  }
  return [...new Set(findings)];
}

/** Folds a string-valued expression built from literals only; null when it is not one. */
function foldString(node: ts.Expression): string | null {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return foldString(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = foldString(node.left);
    const right = foldString(node.right);
    return left === null || right === null ? null : left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const value = foldString(span.expression);
      if (value === null) return null;
      text += value + span.literal.text;
    }
    return text;
  }
  return null;
}

/** Findings of the ExternalConstraints guard over the program's LC sources. */
export function externalConstraintFindings(program: ts.Program, root: string): string[] {
  const findings: string[] = [];
  for (const sf of program.getSourceFiles()) {
    if (!scanned(root, sf)) continue;
    const rel = relOf(root, sf.fileName);
    const visit = (node: ts.Node): void => {
      if (ts.isExpression(node)) {
        const folded = foldString(node);
        const isLeafOfFold = ts.isExpression(node.parent) && foldString(node.parent) !== null;
        if (folded !== null && !isLeafOfFold && /externalconstraints/i.test(folded)) {
          findings.push(`${rel} builds ${folded}`);
        }
      }
      // A purpose the LC writes is a literal, so this guard can read it.
      let purposeValue: ts.Expression | undefined;
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText().replace(/['"]/g, '') === 'chargingProfilePurpose'
      ) {
        purposeValue = node.initializer;
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ((ts.isPropertyAccessExpression(node.left) &&
          node.left.name.text === 'chargingProfilePurpose') ||
          (ts.isElementAccessExpression(node.left) &&
            ts.isStringLiteralLike(node.left.argumentExpression) &&
            node.left.argumentExpression.text === 'chargingProfilePurpose'))
      ) {
        purposeValue = node.right;
      }
      if (purposeValue !== undefined && !ts.isStringLiteralLike(purposeValue)) {
        findings.push(`${rel} writes a chargingProfilePurpose that is not a string literal`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return findings;
}
