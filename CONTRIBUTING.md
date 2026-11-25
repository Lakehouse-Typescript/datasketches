# Contributing

Thanks for helping improve datasketches-typescript.

## Setup

```bash
npm install
npm run compat:setup   # optional: Python venv with the C++ reference implementation
```

## Workflow

- Read [docs/CONVENTIONS.md](docs/CONVENTIONS.md) before writing code. It defines the API shape,
  number handling, hashing rules, error types and the three required test layers.
- Port behavior from the reference implementation
  ([datasketches-cpp](https://github.com/apache/datasketches-cpp), consulting
  [datasketches-java](https://github.com/apache/datasketches-java)). Mention the source file in a
  header comment.
- Every change must keep `npm run check` green (typecheck, lint, format, unit tests, build).
- Changes to a sketch's serialization or estimation must also pass `npm run test:compat`.

## Regenerating fixtures

Fixtures in `test/fixtures/<family>` come from the reference implementation:

```bash
.venv/bin/python compat/python/<family>_fixtures.py
```

C++ generators in `compat/cpp/` document their build command at the top of the file.

## Releasing

1. Update `CHANGELOG.md` and the version in `package.json`.
2. `npm run check && npm run test:compat`
3. `npm publish`
