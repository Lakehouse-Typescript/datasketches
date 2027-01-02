// Subpath entry points must resolve to the same classes as the root entry (ESM and CommonJS).
import * as root from 'datasketches';
import * as hll from 'datasketches/hll';
import * as common from 'datasketches/common';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const cjsRoot = require('datasketches');
const cjsHll = require('datasketches/hll');
const s = hll.HllSketch.deserialize(new root.HllSketch().serializeCompact());
const checks = {
  'ESM root and subpath classes are identical': root.HllSketch === hll.HllSketch,
  'ESM common subpath shares classes': root.SketchFormatError === common.SketchFormatError,
  'CommonJS root and subpath classes are identical': cjsRoot.HllSketch === cjsHll.HllSketch,
  'ESM recognizes CommonJS errors': root.isSketchFormatError(new cjsRoot.SketchFormatError('invalid')),
  'CommonJS recognizes ESM errors': cjsRoot.isSketchFormatError(new root.SketchFormatError('invalid')),
  'an error name alone is insufficient': !root.isSketchFormatError(
    Object.assign(new Error(), { name: 'SketchFormatError' }),
  ),
  'instanceof works across entry points': s instanceof root.HllSketch,
};
for (const [name, ok] of Object.entries(checks)) if (!ok) throw new Error(`subpath check failed: ${name}`);
console.log(`subpath entry points OK (${Object.keys(checks).length} checks)`);
