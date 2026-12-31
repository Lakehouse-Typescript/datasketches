/* UTF-8 payloads for C++ serde<std::string> and default_array_of_strings_serde. */
export const utf8Encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
let scratch: Uint8Array | undefined;

/** Counts UTF-8 bytes with bounded scratch space, even for long strings. */
export function utf8ByteLength(value: string): number {
  scratch ??= new Uint8Array(16 * 1024);
  let { read, written } = utf8Encoder.encodeInto(value, scratch);
  while (read < value.length) {
    // encodeInto stops before a partial code point. Resume at the UTF-16
    // offset it consumed, which can differ from the number of bytes written.
    const next = utf8Encoder.encodeInto(value.slice(read), scratch);
    read += next.read;
    written += next.written;
  }
  return written;
}

/** Decodes a string, preserving a leading U+FEFF as part of the item. */
export function utf8Decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}
