# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Initial TypeScript port of Apache DataSketches, binary compatible with the Java, C++ and Python
  libraries:
  - Distinct counting: Theta (update, compact, union, intersection, A-not-B, Jaccard; serial
    versions 1-4 including compressed), HLL (HLL_4/6/8, all modes, union), CPC (all flavors, union).
  - Tuple sketches with generic summaries, Java's DoubleSummary / IntegerSummary, array-of-strings
    and ArrayOfDoubles sketches with all set operations.
  - Quantiles: KLL (doubles, floats, ints, generic items), classic Quantiles (doubles, floats, ints,
    items), REQ (floats, ints, items), t-Digest (double, float), Kolmogorov-Smirnov test.
  - Frequencies: frequent items (generic and Java LongsSketch), Count-Min, Bloom filter.
  - Sampling: VarOpt sketch and union, EBPPS, Java reservoir sketches and unions; density sketch.
- Cross-language verification against datasketches-cpp, datasketches-java and the Python package:
  byte-identical serialization for deterministic sketches and query checks using each reference's
  documented arithmetic.
- A seeded fuzz suite covering every deserializer.
- Correctly rounded `exp`, `log` and `pow`, so every result is bit-identical on every JavaScript
  engine (verified on Node.js 18-24, Deno, Bun and Chromium).
- t-Digest centroid merging and rank/quantile calculations follow current C++ arithmetic and stay
  finite for large finite values.
- ESM and CommonJS builds, per-family subpath exports (`datasketches/hll`, ...) and
  code-split ESM chunks so bundlers drop unused families, type definitions with internal members
  stripped, API reference via TypeDoc, benchmarks.
