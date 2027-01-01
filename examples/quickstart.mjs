import { HllSketch } from 'datasketches';

const sketch = new HllSketch({ lgConfigK: 12 });
for (let i = 0; i < 100_000; i++) {
  const id = `user-${i}`;
  sketch.update(id);
  sketch.update(id);
}
console.log({
  estimate: sketch.getEstimate(),
  lower: sketch.getLowerBound(2),
  upper: sketch.getUpperBound(2),
});
