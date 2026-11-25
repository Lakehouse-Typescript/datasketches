#!/usr/bin/env sh
# Builds the datasketches-java reference jar with plain javac (no Maven toolchains needed).
# Usage: compat/build-java-jar.sh <datasketches-java checkout> <output jar>
set -e
SRC="$1"
OUT="$2"
CLASSES="$(mktemp -d)"
find "$SRC/src/main/java" -name '*.java' > "$CLASSES/sources.txt"
javac -nowarn -encoding UTF-8 --release 25 -d "$CLASSES/classes" @"$CLASSES/sources.txt"
jar cf "$OUT" -C "$CLASSES/classes" .
echo "built $OUT"
