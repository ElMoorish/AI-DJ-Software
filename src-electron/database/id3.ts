/**
 * Minimal ID3v2.3 / v2.4 frame editor.
 *
 * Replaces only the frames we own (TBPM, TKEY, TCON, our COMM/TXXX, the
 * "Serato Markers2" GEOB) and keeps every other frame byte-for-byte, so other
 * software's data (Serato BeatGrid/Overview/Analysis, artwork, …) survives.
 * Pure Buffer functions: no file I/O, no Electron.
 */

export interface Id3Frame {
  id: string;
  flags: number;
  body: Buffer;
}

export interface Id3Tag {
  major: 3 | 4;
  frames: Id3Frame[];
  /** Byte offset where the audio starts (after tag, padding and any footer). */
  audioOffset: number;
}

const syncsafeDecode = (b: Buffer, o: number) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
function syncsafeEncode(n: number): Buffer {
  if (n > 0x0fffffff) throw new Error('ID3 size too large');
  return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}

/** Parses the ID3v2 tag at the start of `file`, or returns null if there is none. */
export function parseId3(file: Buffer): Id3Tag | null {
  if (file.length < 10 || file.toString('latin1', 0, 3) !== 'ID3') return null;
  const major = file[3];
  if (major !== 3 && major !== 4) throw new Error(`Unsupported ID3v2.${major} tag`);
  const flags = file[5];
  if (flags & 0x80) throw new Error('Unsynchronised ID3 tags are not supported');
  const size = syncsafeDecode(file, 6);
  const end = 10 + size;
  if (end > file.length) throw new Error('Truncated ID3 tag');
  let p = 10;
  if (flags & 0x40) {
    // Extended header: dropped on rewrite (it only carries CRC/restrictions).
    p += major === 4 ? syncsafeDecode(file, p) : file.readUInt32BE(p) + 4;
  }
  const frames: Id3Frame[] = [];
  while (p + 10 <= end) {
    const id = file.toString('latin1', p, p + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;                       // padding reached
    const fsize = major === 4 ? syncsafeDecode(file, p + 4) : file.readUInt32BE(p + 4);
    const fflags = file.readUInt16BE(p + 8);
    const bodyStart = p + 10;
    if (bodyStart + fsize > end) throw new Error(`Frame ${id} overruns the tag`);
    frames.push({ id, flags: fflags, body: Buffer.from(file.subarray(bodyStart, bodyStart + fsize)) });
    p = bodyStart + fsize;
  }
  const footer = major === 4 && (flags & 0x10) ? 10 : 0;
  return { major: major as 3 | 4, frames, audioOffset: end + footer };
}

/** Serialises frames into a complete tag (with `padding` zero bytes). */
export function buildId3(major: 3 | 4, frames: Id3Frame[], padding = 1024): Buffer {
  const parts = frames.map(f => {
    const h = Buffer.alloc(10);
    h.write(f.id, 0, 'latin1');
    if (major === 4) syncsafeEncode(f.body.length).copy(h, 4);
    else h.writeUInt32BE(f.body.length, 4);
    h.writeUInt16BE(f.flags, 8);
    return Buffer.concat([h, f.body]);
  });
  const body = Buffer.concat([...parts, Buffer.alloc(padding)]);
  const header = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([major, 0, 0]), syncsafeEncode(body.length)]);
  return Buffer.concat([header, body]);
}

const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);

/** Encodes `s` for a frame: Latin-1 when plain ASCII, else UTF-16 with BOM. Returns [encodingByte, bytes, terminator]. */
function encodeText(s: string): [number, Buffer, Buffer] {
  if (isAscii(s)) return [0, Buffer.from(s, 'latin1'), Buffer.from([0])];
  return [1, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]), Buffer.from([0, 0])];
}

/** Text frame (TBPM, TKEY, TCON, …). */
export function textFrame(id: string, text: string): Id3Frame {
  const [enc, bytes] = encodeText(text);
  return { id, flags: 0, body: Buffer.concat([Buffer.from([enc]), bytes]) };
}

/** User text frame TXXX with a description. */
export function txxxFrame(description: string, text: string): Id3Frame {
  const enc = isAscii(description) && isAscii(text) ? 0 : 1;
  const enc1 = (s: string) => enc === 0 ? Buffer.concat([Buffer.from(s, 'latin1'), Buffer.from([0])])
    : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le'), Buffer.from([0, 0])]);
  const value = enc === 0 ? Buffer.from(text, 'latin1') : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  return { id: 'TXXX', flags: 0, body: Buffer.concat([Buffer.from([enc]), enc1(description), value]) };
}

/** Comment frame COMM (language "eng"). */
export function commFrame(description: string, text: string): Id3Frame {
  const enc = isAscii(description) && isAscii(text) ? 0 : 1;
  const str = (s: string, term: boolean) => enc === 0
    ? Buffer.concat([Buffer.from(s, 'latin1'), term ? Buffer.from([0]) : Buffer.alloc(0)])
    : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le'), term ? Buffer.from([0, 0]) : Buffer.alloc(0)]);
  return { id: 'COMM', flags: 0, body: Buffer.concat([Buffer.from([enc]), Buffer.from('eng', 'latin1'), str(description, true), str(text, false)]) };
}

/** GEOB written exactly as Serato does: Latin-1, application/octet-stream, empty filename. */
export function geobFrame(description: string, data: Buffer, mime = 'application/octet-stream'): Id3Frame {
  return {
    id: 'GEOB',
    flags: 0,
    body: Buffer.concat([Buffer.from([0]), Buffer.from(mime + '\0', 'latin1'), Buffer.from([0]), Buffer.from(description + '\0', 'latin1'), data]),
  };
}

/** Reads a null-terminated string in `enc` from `b` at `o`; returns [text, nextOffset]. */
function readStr(b: Buffer, o: number, enc: number): [string, number] {
  if (enc === 0 || enc === 3) {
    const e = b.indexOf(0, o);
    const end = e < 0 ? b.length : e;
    return [b.toString(enc === 0 ? 'latin1' : 'utf8', o, end), end + 1];
  }
  let e = o;
  while (e + 1 < b.length && !(b[e] === 0 && b[e + 1] === 0)) e += 2;
  let s = b.subarray(o, e);
  let le = true;
  if (s.length >= 2 && s[0] === 0xfe && s[1] === 0xff) { le = false; s = s.subarray(2); }
  else if (s.length >= 2 && s[0] === 0xff && s[1] === 0xfe) s = s.subarray(2);
  if (!le) { const t = Buffer.from(s); t.swap16(); s = t; }
  return [s.toString('utf16le'), e + 2];
}

export function readGeob(body: Buffer): { mime: string; filename: string; description: string; data: Buffer } {
  const enc = body[0];
  let o = 1;
  const mimeEnd = body.indexOf(0, o);
  const mime = body.toString('latin1', o, mimeEnd);
  o = mimeEnd + 1;
  const [filename, o2] = readStr(body, o, enc);
  const [description, o3] = readStr(body, o2, enc);
  return { mime, filename, description, data: Buffer.from(body.subarray(o3)) };
}

export function readText(body: Buffer): string {
  return readStr(Buffer.concat([body, Buffer.from([0, 0])]), 1, body[0])[0];
}

export function readTxxx(body: Buffer): { description: string; text: string } {
  const [description, o] = readStr(body, 1, body[0]);
  return { description, text: readStr(Buffer.concat([body, Buffer.from([0, 0])]), o, body[0])[0] };
}

export function readComm(body: Buffer): { description: string; text: string } {
  const [description, o] = readStr(body, 4, body[0]);
  return { description, text: readStr(Buffer.concat([body, Buffer.from([0, 0])]), o, body[0])[0] };
}

/**
 * Returns new file bytes with `replace`-matched frames removed and `add` frames
 * appended; all other frames and the audio data are kept unchanged. A file
 * without a tag gets a new ID3v2.3 tag.
 */
export function upsertFrames(file: Buffer, add: Id3Frame[], replace: (f: Id3Frame) => boolean): Buffer {
  const tag = parseId3(file);
  const major = tag?.major ?? 3;
  const kept = (tag?.frames ?? []).filter(f => !replace(f));
  const audio = file.subarray(tag ? tag.audioOffset : 0);
  return Buffer.concat([buildId3(major, [...kept, ...add]), audio]);
}
