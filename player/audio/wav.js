// wav.js — writing WAV files: the header and the sample packing (plain functions, no browser needed).
// The exports (ui/exporter.js, stems/stem-sheet.js) write 24-bit files block by block: the header first, then each block as it is computed.

/** the most audio data a WAV file can hold, in bytes: its two length fields are 32 bits, and the first one also counts the 36 bytes of header after it */
export const WAV_MAX_BYTES = 0xffffffff - 36;
/**
 * WAV header (integer PCM, 24-bit unless said otherwise): followed by n samples × nCh channels of data.
 * More than the format can hold is an error, not a file with a wrong length written in it
 * @returns {ArrayBuffer} 44 bytes
 */
export function wavHeader(nCh, n, sr, bits = 24) {
  const bytes = bits / 8, size = n * nCh * bytes;
  if (size > WAV_MAX_BYTES) throw new RangeError("more than 4 GB of audio does not fit in a WAV file");
  const buf = new ArrayBuffer(44), v = new DataView(buf), str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + size, true); str(8, "WAVE"); str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nCh, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * nCh * bytes, true); v.setUint16(32, nCh * bytes, true); v.setUint16(34, bits, true); str(36, "data"); v.setUint32(40, size, true);
  return buf;
}
/** each channel's floats → interleaved 24-bit little-endian bytes */
export function pcm24(channels) {
  const nCh = channels.length, n = channels[0].length, u8 = new Uint8Array(n * nCh * 3);
  for (let i = 0, o = 0; i < n; i++) for (let c = 0; c < nCh; c++) { let x = Math.round(Math.max(-1, Math.min(1, channels[c][i])) * 8388607); if (x < 0) x += 0x1000000; u8[o++] = x & 255; u8[o++] = (x >> 8) & 255; u8[o++] = (x >> 16) & 255; }
  return u8;
}
