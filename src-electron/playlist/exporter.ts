import * as path from 'path';

export interface ExportCue {
    slot: number;          // 0–7
    position_ms: number;
    label: string;
    color: string;         // #RRGGBB
}

export interface ExportTrack {
    file_path: string;
    title: string;
    artist: string;
    duration_ms: number;
    bpm?: number;
    key_camelot?: string;
    position: number;
    album?: string;
    genre?: string;
    sample_rate?: number;
    bitrate?: number;
    /** Hot cues (AI or user), exported as Rekordbox POSITION_MARKs. */
    cues?: ExportCue[];
    /** First downbeat (ms) of the beat grid, exported as the Rekordbox TEMPO anchor. */
    first_downbeat_ms?: number;
}

interface ExportPlaylist {
    name: string;
    playlist_id: string;
    tracks: ExportTrack[];
}

/**
 * Export playlist as M3U (standard extended M3U with #EXTINF metadata).
 * Compatible with VLC, Winamp, Traktor, Serato, and most DJ software.
 */
export function exportM3U(playlist: ExportPlaylist): string {
    const lines: string[] = ['#EXTM3U', `#PLAYLIST:${playlist.name}`, ''];

    for (const t of playlist.tracks) {
        const durationSec = Math.round((t.duration_ms ?? 0) / 1000);
        const info = `#EXTINF:${durationSec},${t.artist} - ${t.title}`;
        const meta = [
            t.bpm ? `#EXTTAG:BPM:${t.bpm.toFixed(1)}` : null,
            t.key_camelot ? `#EXTTAG:KEY:${t.key_camelot}` : null,
        ].filter(Boolean).join('\n');

        lines.push(info);
        if (meta) lines.push(meta);
        lines.push(t.file_path.replace(/\\/g, '/'));
        lines.push('');
    }

    return lines.join('\n');
}

const xmlAttr = (s: string) =>
    String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        // XML 1.0 forbids most control characters.
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

/**
 * Rekordbox Location URL: file://localhost/ + the path with forward slashes,
 * each segment percent-encoded (spaces, #, ?, %, non-ASCII), drive letter kept.
 */
export function rekordboxLocation(filePath: string): string {
    const parts = filePath.replace(/\\/g, '/').replace(/^\/+/, '').split('/');
    const enc = parts.map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)));
    return `file://localhost/${enc.join('/')}`;
}

const KIND: Record<string, string> = {
    '.mp3': 'MP3 File', '.wav': 'WAV File', '.aiff': 'AIFF File', '.aif': 'AIFF File',
    '.flac': 'FLAC File', '.m4a': 'M4A File', '.aac': 'AAC File', '.ogg': 'OGG File',
};

function rgb(hex: string): [number, number, number] {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex);
    const v = m ? parseInt(m[1], 16) : 0xffffff;
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/**
 * Export playlist as Rekordbox XML (Pioneer "rekordbox xml" import).
 * Tracks carry a TEMPO anchor (first downbeat, BPM, 4/4) and their hot cues as
 * POSITION_MARK Type="0" Num="0..7" with the pad colours.
 */
export function exportRekordboxXml(playlist: ExportPlaylist): string {
    const tracks = playlist.tracks.map(t => {
        const attrs = [
            `TrackID="${t.position}"`,
            `Name="${xmlAttr(t.title)}"`,
            `Artist="${xmlAttr(t.artist)}"`,
            t.album ? `Album="${xmlAttr(t.album)}"` : '',
            t.genre ? `Genre="${xmlAttr(t.genre)}"` : '',
            `Kind="${KIND[path.extname(t.file_path).toLowerCase()] ?? 'Audio File'}"`,
            `TotalTime="${Math.round((t.duration_ms ?? 0) / 1000)}"`,
            t.sample_rate ? `SampleRate="${t.sample_rate}"` : '',
            t.bitrate ? `BitRate="${Math.round(t.bitrate > 10000 ? t.bitrate / 1000 : t.bitrate)}"` : '',
            t.bpm ? `AverageBpm="${t.bpm.toFixed(2)}"` : '',
            t.key_camelot ? `Tonality="${xmlAttr(t.key_camelot)}"` : '',
            `Location="${xmlAttr(rekordboxLocation(t.file_path))}"`,
        ].filter(Boolean).join(' ');
        const inner: string[] = [];
        if (t.bpm && t.first_downbeat_ms != null) {
            inner.push(`      <TEMPO Inizio="${(Math.max(0, t.first_downbeat_ms) / 1000).toFixed(3)}" Bpm="${t.bpm.toFixed(2)}" Metro="4/4" Battito="1" />`);
        }
        for (const c of [...(t.cues ?? [])].sort((a, b) => a.slot - b.slot)) {
            if (c.slot < 0 || c.slot > 7) continue;
            const [r, g, b] = rgb(c.color);
            inner.push(`      <POSITION_MARK Name="${xmlAttr(c.label)}" Type="0" Start="${(Math.max(0, c.position_ms) / 1000).toFixed(3)}" Num="${c.slot}" Red="${r}" Green="${g}" Blue="${b}" />`);
        }
        return inner.length ? `    <TRACK ${attrs}>\n${inner.join('\n')}\n    </TRACK>` : `    <TRACK ${attrs} />`;
    }).join('\n');
    const entries = playlist.tracks.map(t => `        <TRACK Key="${t.position}" />`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<DJ_PLAYLISTS Version="1.0.0">
  <PRODUCT Name="AI DJ" Version="1.0.0" Company="AI DJ" />
  <COLLECTION Entries="${playlist.tracks.length}">
${tracks}
  </COLLECTION>
  <PLAYLISTS>
    <NODE Type="0" Name="ROOT" Count="1">
      <NODE Name="${xmlAttr(playlist.name)}" Type="1" KeyType="0" Entries="${playlist.tracks.length}">
${entries}
      </NODE>
    </NODE>
  </PLAYLISTS>
</DJ_PLAYLISTS>
`;
}

/** Same rule as the FFmpeg renderer: transitions under 1 s are cuts, longer ones are capped at 45 s. */
export function clampTransitionMs(ms: number): number {
    if (!(ms >= 1000)) return 0;
    return Math.min(ms, 45000);
}

export interface RenderTimelineTrack {
    title: string;
    artist: string;
    cue_in_ms: number;
    cue_out_ms: number;
    transition_duration_ms: number;
}

/**
 * Where each track is heard in the rendered mix, following the renderer's
 * layout: solo part, then a transition of clampTransitionMs(duration) into the
 * next track. `mixPointMs` is the middle of the transition into the track.
 */
export function renderTimeline(tracks: RenderTimelineTrack[]): { startMs: number; mixPointMs: number }[] {
    const out: { startMs: number; mixPointMs: number }[] = [];
    let t = 0;
    for (let i = 0; i < tracks.length; i++) {
        const tdPrev = i > 0 ? clampTransitionMs(tracks[i - 1].transition_duration_ms) : 0;
        const tdCurr = i < tracks.length - 1 ? clampTransitionMs(tracks[i].transition_duration_ms) : 0;
        const start = i === 0 ? 0 : t - tdPrev;              // enters during the previous transition
        out.push({ startMs: start, mixPointMs: i === 0 ? 0 : start + tdPrev / 2 });
        const solo = Math.max(0, tracks[i].cue_out_ms - tdCurr - (tracks[i].cue_in_ms + tdPrev));
        t += solo + tdCurr;
    }
    return out;
}

/** CD cue sheet (MM:SS:FF, 75 frames/s) for a rendered mix, indexed at the mix points. */
export function buildCueSheet(
    title: string, performer: string, audioFile: string,
    tracks: { title: string; artist: string }[] | RenderTimelineTrack[],
    /** Exact index positions (the renderer's report); otherwise computed with renderTimeline. */
    indexMs?: number[],
): string {
    const q = (s: string) => `"${String(s).replace(/"/g, "'")}"`;
    const ts = (ms: number) => {
        const frames = Math.round((Math.max(0, ms) / 1000) * 75);
        const mm = Math.floor(frames / 4500), ss = Math.floor((frames % 4500) / 75), ff = frames % 75;
        return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}:${String(ff).padStart(2, '0')}`;
    };
    const ext = path.extname(audioFile).slice(1).toUpperCase();
    const at = indexMs ?? renderTimeline(tracks as RenderTimelineTrack[]).map(t => t.mixPointMs);
    const lines = [`PERFORMER ${q(performer)}`, `TITLE ${q(title)}`, `FILE ${q(path.basename(audioFile))} ${ext === 'MP3' ? 'MP3' : 'WAVE'}`];
    tracks.forEach((t, i) => {
        lines.push(`  TRACK ${String(i + 1).padStart(2, '0')} AUDIO`, `    TITLE ${q(t.title)}`, `    PERFORMER ${q(t.artist)}`, `    INDEX 01 ${ts(at[i] ?? 0)}`);
    });
    return lines.join('\r\n') + '\r\n';
}

/**
 * Renders from the hot cues when a track has them: mix in from INTRO, and start
 * the transition out on the OUTRO downbeat (cue_out = OUTRO + transition).
 * Falls back to the sequencer's points for anything missing or inconsistent.
 */
const MIN_SOLO_MS = 16_000;

export function alignToHotCues(
    pt: { cue_in_ms: number; cue_out_ms: number; transition_duration_ms: number },
    cues: { slot: number; position_ms: number }[] | null,
    durationMs: number,
): { cue_in_ms: number; cue_out_ms: number } {
    const intro = cues?.find(c => c.slot === 0)?.position_ms;
    const outro = cues?.find(c => c.slot === 7)?.position_ms;
    const td = clampTransitionMs(pt.transition_duration_ms);
    const cueIn = intro != null && intro >= 0 && intro < durationMs ? intro : pt.cue_in_ms;
    let cueOut = outro != null ? Math.min(durationMs, outro + td) : pt.cue_out_ms;
    // Cues that leave less than 16 s of solo play are not a sensible mix-out: keep the sequencer's.
    if (!(cueOut - td - cueIn >= MIN_SOLO_MS)) cueOut = pt.cue_out_ms;
    return { cue_in_ms: cueIn, cue_out_ms: cueOut };
}

/**
 * Export playlist as Serato Library XML.
 * Compatible with Serato DJ Pro "Import from Serato" workflow.
 */
export function exportSeratoXml(playlist: ExportPlaylist): string {
    const escapeAttr = (s: string) =>
        s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const entries = playlist.tracks.map(t => {
        const duration = `${Math.floor((t.duration_ms ?? 0) / 60000)}:${String(Math.floor(((t.duration_ms ?? 0) % 60000) / 1000)).padStart(2, '0')}`;
        const bpmAttr = t.bpm ? ` bpm="${t.bpm.toFixed(2)}"` : '';
        const keyAttr = t.key_camelot ? ` key="${t.key_camelot}"` : '';
        return `    <entry title="${escapeAttr(t.title)}" artist="${escapeAttr(t.artist)}" duration="${duration}"${bpmAttr}${keyAttr}>
      <location>${escapeAttr(t.file_path)}</location>
    </entry>`;
    }).join('\n');

    return `<?xml version="1.0" encoding="UTF-8"?>
<serato_playlists>
  <name>${playlist.name.replace(/&/g, '&amp;')}</name>
  <playlist_entries>
${entries}
  </playlist_entries>
</serato_playlists>`;
}

/**
 * Export playlist as CSV (compatible with Excel, Serato history import, basic DJ set logs).
 */
export function exportCsv(playlist: ExportPlaylist): string {
    const header = '#,Title,Artist,Duration,BPM,Key,File\n';
    const rows = playlist.tracks.map(t => {
        const dur = `${Math.floor((t.duration_ms ?? 0) / 60000)}:${String(Math.floor(((t.duration_ms ?? 0) % 60000) / 1000)).padStart(2, '0')}`;
        const cols = [
            t.position,
            `"${t.title.replace(/"/g, '""')}"`,
            `"${t.artist.replace(/"/g, '""')}"`,
            dur,
            t.bpm?.toFixed(1) ?? '',
            t.key_camelot ?? '',
            `"${t.file_path.replace(/"/g, '""')}"`,
        ];
        return cols.join(',');
    });
    return header + rows.join('\n');
}
