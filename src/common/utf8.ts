/* UTF-8 payloads for C++ serde<std::string> and default_array_of_strings_serde. */
export const utf8Encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
let scratch: Uint8Array | undefined;

/** Counts UTF-8 bytes with bounded scratch space, even for long strings. */
export function utf8ByteLength(value: string): number {
  // Most sketch labels are short. Count their bytes without encoding them twice.
  if (value.length <= 64) {
    let length = value.length;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code < 128) continue;
      if (code < 2048) length++;
      else {
        // A surrogate pair needs four bytes for two code units. A lone
        // surrogate becomes U+FFFD, which needs three bytes for one unit.
        length += 2;
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = value.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) i++;
        }
      }
    }
    return length;
  }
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
