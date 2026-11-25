#!/usr/bin/env sh
# Creates ./.venv with the reference implementation (Apache DataSketches C++ via Python bindings).
set -e
cd "$(dirname "$0")/.."
python3 -m venv .venv
./.venv/bin/pip install --quiet "datasketches==5.2.0" numpy
./.venv/bin/python -c "import datasketches; print('datasketches reference ready')"
