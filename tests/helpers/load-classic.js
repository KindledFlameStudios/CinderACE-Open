// load-classic.js — Test harness for classic (non-module) production scripts.
//
// Loads the CURRENT runtime source files (popup.js, pdf-export.js,
// export-themes.js, html-safe.js)
// into a minimal vm sandbox so tests execute the same code the browser loads —
// never frozen copies. Function declarations land on the sandbox global; a
// follow-up script in the same context can read the script's top-level
// let/const bindings (shared global lexical environment in Node's vm).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeElementStub(tagName) {
  return {
    __tag: tagName || 'div',
    style: { setProperty() {}, removeProperty() {} },
    classList: {
      add() {}, remove() {}, toggle() { return false; },
      contains() { return false; }
    },
    dataset: {},
    textContent: '',
    innerHTML: '',
    value: '',
    checked: false,
    disabled: false,
    addEventListener() {},
    appendChild() {},
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
    click() {}
  };
}

function makeDocumentStub() {
  const stub = {
    appendedToHead: [],
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {}, // DOMContentLoaded / click listeners: never fire in tests
    createElement(tag) { return makeElementStub(tag); },
    createTextNode(text) { return { __text: text }; },
    body: makeElementStub('body'),
    head: {
      appendChild(node) { stub.appendedToHead.push(node); }
    },
    title: '',
    documentElement: makeElementStub('html')
  };
  return stub;
}

function makeChromeStub() {
  return {
    runtime: {
      sendMessage() { return Promise.resolve({}); },
      onMessage: { addListener() {} },
      getURL(p) { return p; }
    },
    storage: {
      local: {
        get() { return Promise.resolve({}); },
        set() { return Promise.resolve(); },
        remove() { return Promise.resolve(); }
      }
    }
  };
}

function makeSandbox(extraGlobals) {
  const sandbox = Object.assign({
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    document: makeDocumentStub(),
    chrome: makeChromeStub(),
    setTimeout() { return 0; },
    clearTimeout() {},
    setInterval() { return 0; },
    clearInterval() {},
    matchMedia() { return { matches: false, addListener() {}, addEventListener() {} }; },
    navigator: { userAgent: 'node-test', clipboard: { writeText() { return Promise.resolve(); } } },
    location: { href: 'about:blank', protocol: 'about:' },
    URL,
    Blob,
    atob,
    TextEncoder,
    TextDecoder,
    fetch() { return Promise.reject(new Error('network disabled in tests')); }
  }, extraGlobals || {});
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  return sandbox;
}

// Load one classic script into a fresh sandbox. Returns { context, sandbox }.
function loadClassicScript(relPath, extraGlobals) {
  const sandbox = makeSandbox(extraGlobals);
  const context = vm.createContext(sandbox, { name: relPath });
  const absPath = path.join(REPO_ROOT, relPath);
  vm.runInContext(fs.readFileSync(absPath, 'utf8'), context, { filename: relPath });
  return { context, sandbox };
}

// Load several classic scripts into ONE shared context, in order — mirrors the
// <script> order in popup.html (vendored libraries first, then helpers).
// Returns { context, sandbox, filenames }.
function loadClassicBundle(relPaths, extraGlobals) {
  const sandbox = makeSandbox(extraGlobals);
  const context = vm.createContext(sandbox, { name: relPaths.join('+') });
  for (const relPath of relPaths) {
    const absPath = path.join(REPO_ROOT, relPath);
    vm.runInContext(fs.readFileSync(absPath, 'utf8'), context, { filename: relPath });
  }
  return { context, sandbox, filenames: relPaths };
}

// Run a follow-up snippet in the same context and return a value. Needed
// because top-level let/const from the first script are not properties of the
// global object, but are visible to later scripts in the same context.
function evalInContext(context, code) {
  return vm.runInContext(code, context, { filename: 'test-probe.js' });
}

module.exports = { REPO_ROOT, loadClassicScript, loadClassicBundle, evalInContext };
