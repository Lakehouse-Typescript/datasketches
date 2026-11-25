/**
 * Validates an optional options object passed to a `deserialize` (or similar) method. Positional
 * arguments in the style of the Java/C++ APIs (`deserialize(bytes, seed)`, `deserialize(bytes, serde)`)
 * would otherwise be silently ignored, so anything that is not a plain object is rejected.
 * @internal
 */
export function checkOptions<T>(options: T, method: string): T {
  if (options === undefined) return options;
  if (
    options === null ||
    typeof options !== 'object' ||
    Array.isArray(options) ||
    ArrayBuffer.isView(options)
  ) {
    const got = options === null ? 'null' : typeof options;
    throw new TypeError(`${method}: options must be an object such as { seed } or { serde }, got ${got}`);
  }
  return options;
}
