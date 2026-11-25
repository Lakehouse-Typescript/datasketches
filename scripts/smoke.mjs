// Smoke test of the built ESM bundle (dist/index.js).
import { createRequire } from 'node:module';
import * as ds from '../dist/index.js';

const runSmoke = createRequire(import.meta.url)('./smoke-cases.cjs');
console.log(`ESM bundle OK on Node ${process.version} (${runSmoke(ds)} exports)`);
