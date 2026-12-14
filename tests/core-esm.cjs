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
  'cache',
  'config',
  'db',
  'icons',
  'mcp',
  'net',
  'ops',
  'otel',
  'secrets',
  'storage',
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

const MODELS_DIST = path.join(
  __dirname,
  '..',
  'node_modules',
  '@agent-fabric',
  'models',
  'dist',
);

const MODELS_SUBPATHS = {
  providers: path.join('providers', 'index.js'),
  registry: 'registry.js',
  specialists: 'specialists.js',
  'pii-guard': 'piiGuard.js',
};

const original = Module._resolveFilename;
Module._resolveFilename = function resolveFilename(request, ...rest) {
  if (typeof request === 'string') {
    if (request.startsWith('@agent-fabric/core/')) {
      const sub = request.slice('@agent-fabric/core/'.length);
      const [head] = sub.split('/');
      if (SUBSYSTEMS.has(head)) {
        return path.join(CORE_DIST, head, 'index.js');
      }
    } else if (request === '@agent-fabric/models') {
      return path.join(MODELS_DIST, 'index.js');
    } else if (request.startsWith('@agent-fabric/models/')) {
      const sub = request.slice('@agent-fabric/models/'.length);
      if (Object.prototype.hasOwnProperty.call(MODELS_SUBPATHS, sub)) {
        return path.join(MODELS_DIST, MODELS_SUBPATHS[sub]);
      }
    }
  }
  return original.call(this, request, ...rest);
};
