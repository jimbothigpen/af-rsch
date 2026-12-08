'use strict';

// Test-only interop shim.
//
// `@agent-fabric/core` is published as ESM-only and its `exports` map declares
// no `require` condition, so the CommonJS loader used by `tsx --test` cannot
// resolve `@agent-fabric/core/*` subpaths. Node's `require(esm)` support can
// load the ESM files, but only once resolution yields a concrete path. This
// shim teaches the CommonJS resolver where the subpath bundles live.
//
// The application itself (Next.js) resolves the package through its own ESM
// aware bundler and does not need this shim.

const Module = require('node:module');
const path = require('node:path');

const SUBSYSTEMS = new Set([
  'ai',
  'agent',
  'auth',
  'config',
  'db',
  'icons',
  'mcp',
  'ops',
  'tailwind',
  'ui',
]);

const CORE_DIST = path.join(
  __dirname,
  '..',
  'node_modules',
  '@agent-fabric',
  'core',
  'dist',
);

const original = Module._resolveFilename;
Module._resolveFilename = function resolveFilename(request, ...rest) {
  if (typeof request === 'string' && request.startsWith('@agent-fabric/core/')) {
    const sub = request.slice('@agent-fabric/core/'.length);
    const [head] = sub.split('/');
    if (SUBSYSTEMS.has(head)) {
      return path.join(CORE_DIST, head, 'index.js');
    }
  }
  return original.call(this, request, ...rest);
};
