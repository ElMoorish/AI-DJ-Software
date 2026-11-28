/**
 * Serato "Markers2" hot cues (the GEOB frame Serato DJ reads cues from).
 *
 * Layout (as reverse-engineered in Holzhaus/serato-tags, also used by Mixxx):
 *   GEOB object = 01 01 · base64(payload) with a line feed every 72 chars and
 *                 no '=' padding · NUL padding to ≥ 470 bytes
 *   payload     = 01 01 · entries · 00
 *   entry       = ASCII name · 00 · uint32 BE length · data
 *   COLOR       = 00 · RGB                       (track colour)
 *   CUE         = 00 · index · uint32 BE position (ms) · 00 · RGB · 00 00 · UTF-8 name · 00
 *   BPMLOCK     = 1 byte boolean
 */

export const MARKERS2_DESCRIPTION = 'Serato Markers2';
export const MARKERS2_MIN_SIZE = 470;

export interface SeratoCue {
  index: number;        // 0–7
  positionMs: number;
  color: string;        // #RRGGBB
  name: string;
}

export interface Markers2 {
  trackColor: string;   // #RRGGBB
  bpmLock: boolean;
  cues: SeratoCue[];
}

const rgb = (hex: string) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const v = m ? parseInt(m[1], 16) : 0xffffff;
  return Buffer.from([(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
};
const hex = (b: Buffer) => '#' + b.toString('hex').toUpperCase();

function entry(name: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([Buffer.from(name + '\0', 'latin1'), len, data]);
}

/** Inner payload (before base64). */
export function encodeMarkers2Payload(m: Markers2): Buffer {
  const parts: Buffer[] = [Buffer.from([1, 1])];
  parts.push(entry('COLOR', Buffer.concat([Buffer.from([0]), rgb(m.trackColor)])));
  for (const c of [...m.cues].sort((a, b) => a.index - b.index)) {
    if (c.index < 0 || c.index > 7) throw new Error(`Serato cue index ${c.index} out of range`);
    const pos = Buffer.alloc(4);
    pos.writeUInt32BE(Math.max(0, Math.round(c.positionMs)));
    parts.push(entry('CUE', Buffer.concat([
      Buffer.from([0, c.index]), pos, Buffer.from([0]), rgb(c.color), Buffer.from([0, 0]),
      Buffer.from(c.name, 'utf8'), Buffer.from([0]),
    ])));
  }
  parts.push(entry('BPMLOCK', Buffer.from([m.bpmLock ? 1 : 0])));
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/** Full GEOB object data. */
export function encodeMarkers2(m: Markers2): Buffer {
  const b64 = encodeMarkers2Payload(m).toString('base64').replace(/=+$/, '');
  const lines = b64.match(/.{1,72}/g) ?? [];
  const body = Buffer.concat([Buffer.from([1, 1]), Buffer.from(lines.join('\n'), 'latin1')]);
  return body.length >= MARKERS2_MIN_SIZE ? Buffer.concat([body, Buffer.from([0])])
    : Buffer.concat([body, Buffer.alloc(MARKERS2_MIN_SIZE - body.length)]);
}

/** Decodes GEOB object data (tolerates padding, line breaks and Serato's 4n+1 quirk). */
export function decodeMarkers2(data: Buffer): Markers2 {
  if (data[0] !== 1 || data[1] !== 1) throw new Error('Not Serato Markers2 data');
  let end = data.indexOf(0, 2);
  if (end < 0) end = data.length;
  let b64 = data.toString('latin1', 2, end).replace(/[\n\r]/g, '').replace(/=+$/, '');
  if (b64.length % 4 === 1) b64 += 'A';
  const payload = Buffer.from(b64, 'base64');
  if (payload[0] !== 1 || payload[1] !== 1) throw new Error('Bad Serato Markers2 payload header');
  const out: Markers2 = { trackColor: '#FFFFFF', bpmLock: false, cues: [] };
  let p = 2;
  while (p < payload.length) {
    const nameEnd = payload.indexOf(0, p);
    if (nameEnd < 0 || nameEnd === p) break;                 // terminator
    const name = payload.toString('latin1', p, nameEnd);
    const len = payload.readUInt32BE(nameEnd + 1);
    const d = payload.subarray(nameEnd + 5, nameEnd + 5 + len);
    p = nameEnd + 5 + len;
    if (name === 'COLOR') out.trackColor = hex(d.subarray(1, 4));
    else if (name === 'BPMLOCK') out.bpmLock = d[0] === 1;
    else if (name === 'CUE') {
      const zero = d.indexOf(0, 12);
      out.cues.push({ index: d[1], positionMs: d.readUInt32BE(2), color: hex(d.subarray(7, 10)), name: d.toString('utf8', 12, zero < 0 ? d.length : zero) });
    }
  }
  return out;
}
