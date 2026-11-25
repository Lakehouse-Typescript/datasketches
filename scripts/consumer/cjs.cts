// Type-checks the published declarations the way a CommonJS consumer sees them.
import ds = require('datasketches-typescript');

const sketch = new ds.CpcSketch({ lgK: 11 });
sketch.update(42);
export const estimate: number = sketch.getEstimate();
