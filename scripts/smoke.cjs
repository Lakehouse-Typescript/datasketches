// Smoke test of the built CommonJS bundle (dist/index.cjs).
const ds = require('../dist/index.cjs');
const runSmoke = require('./smoke-cases.cjs');

console.log(`CJS bundle OK on Node ${process.version} (${runSmoke(ds)} exports)`);
