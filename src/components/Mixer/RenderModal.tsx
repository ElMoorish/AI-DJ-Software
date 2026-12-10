import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';

const ipc = (window as any).electron;

type RenderFormat = 'wav' | 'mp3' | 'flac';
type RenderQuality = 'high' | 'standard' | 'compressed';
type VocalMode = 'auto' | 'swap' | 'eq' | 'echo' | 'off';

interface Props {
    playlistId?: string;
    onClose: () => void;
}

interface FormatOption {
    id: RenderFormat;
    label: string;
    description: string;
    size: string;
}

interface QualityOption {
    id: RenderQuality;
    label: string;
    description: string;
}

const FORMATS: FormatOption[] = [
    { id: 'wav', label: 'WAV', description: 'Lossless, maximum quality', size: '~600 MB/hr' },
    { id: 'flac', label: 'FLAC', description: 'Lossless compressed', size: '~200 MB/hr' },
    { id: 'mp3', label: 'MP3', description: 'Lossy, universal compatibility', size: '~80 MB/hr' },
];

const QUALITIES: QualityOption[] = [
    { id: 'high', label: 'Studio', description: 'WAV 24-bit / FLAC 8 / MP3 320k' },
    { id: 'standard', label: 'Standard', description: 'WAV 16-bit / FLAC 5 / MP3 192k' },
    { id: 'compressed', label: 'Compact', description: 'WAV 16-bit / FLAC 3 / MP3 128k' },
];

/** How transitions keep two lead vocals apart (src-electron/audio/vocals.ts). */
const VOCAL_OPTIONS: { id: VocalMode; label: string; description: string }[] = [
    { id: 'auto', label: 'Auto (recommended)', description: 'Overlaps moved onto instrumental bars; the rest handed over with stems, EQ or an echo-out' },
    { id: 'swap', label: 'Vocal swap', description: 'Always hand the vocal over on the swap: stems when available, else the mid EQ' },
    { id: 'eq', label: 'EQ only', description: 'Mid-band swap (160 Hz–3.5 kHz), no stem separation' },
    { id: 'echo', label: 'Echo out', description: 'The outgoing track echoes out wherever the vocals would clash' },
    { id: 'off', label: 'Off', description: 'Previous behaviour: bass swap only' },
];

interface TransitionVocal { technique: string; clashBarsBefore: number; clashBars: number; movedBars: number }

const RenderModal: React.FC<Props> = ({ playlistId, onClose }) => {
    const [format, setFormat] = useState<RenderFormat>('wav');
    const [quality, setQuality] = useState<RenderQuality>('high');
    const [vocalMode, setVocalMode] = useState<VocalMode>('auto');
    const [vocalSummary, setVocalSummary] = useState<string[]>([]);
    const [rendering, setRendering] = useState(false);
    const [progress, setProgress] = useState(0);
    const [currentTrack, setCurrentTrack] = useState('');
    const [error, setError] = useState('');
    const [done, setDone] = useState<{ filePath: string; tracks: number } | null>(null);
    const [ffmpeg, setFfmpeg] = useState<{ canRender: boolean; mp3: boolean; problems: string[]; path: string } | null>(null);

    // Rendering runs on FFmpeg with Rubber Band: say so before the user starts, not after it fails.
    useEffect(() => {
        ipc.invoke('system:ffmpeg-status').then(setFfmpeg).catch(() => setFfmpeg(null));
    }, []);
    const blocked = !!ffmpeg && (!ffmpeg.canRender || (format === 'mp3' && !ffmpeg.mp3));

    // Listen for render progress events from main process
    useEffect(() => {
        const handler = (data: { percent: number; track?: string; error?: string }) => {
            if (data.error) {
                setError(data.error);
                setRendering(false);
                return;
            }
            setProgress(data.percent);
            if (data.track) setCurrentTrack(data.track);
        };
        ipc.on?.('mixer:render-progress', handler);
        return () => ipc.off?.('mixer:render-progress', handler);
    }, []);

    const handleRender = async () => {
        if (!playlistId) {
            setError('No playlist selected. Load a playlist onto the decks first.');
            return;
        }
        setRendering(true);
        setProgress(0);
        setError('');
        setCurrentTrack('');

        try {
            const result = await ipc.invoke('mixer:render', { playlistId, format, quality, vocalMode });
            if (result.canceled) {
                setRendering(false);
                return;
            }
            setDone({ filePath: result.filePath, tracks: result.tracks });
            const tr: TransitionVocal[] = (result.report?.transitions ?? []).map((t: any) => t.vocal).filter(Boolean);
            const count = (k: string) => tr.filter(v => v.technique === k).length;
            const moved = tr.filter(v => v.movedBars !== 0 && v.clashBars < v.clashBarsBefore).length;
            const lines: string[] = [];
            if (moved) lines.push(`${moved} transition(s) moved onto instrumental bars`);
            if (count('stem-swap')) lines.push(`${count('stem-swap')} vocal swap(s) with stems`);
            if (count('mid-swap')) lines.push(`${count('mid-swap')} EQ vocal swap(s)`);
            if (count('echo-out')) lines.push(`${count('echo-out')} echo-out(s)`);
            setVocalSummary([...lines, ...((result.vocalNotes as string[]) ?? [])]);
            setProgress(100);
        } catch (e: any) {
            setError(e.message ?? 'Render failed.');
        } finally {
            setRendering(false);
        }
    };

    const openFolder = () => {
        if (done?.filePath) {
            ipc.invoke('dialog:show-item-in-folder', done.filePath).catch(() => { });
        }
    };

    return createPortal(
        <div
            className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center z-50"
            onClick={!rendering ? onClose : undefined}
        >
            <div
                className="bg-bg-surface-2 border border-white/10 rounded-2xl p-8 w-[480px] shadow-2xl"
                onClick={e => e.stopPropagation()}
            >
                <div className="flex justify-between items-center mb-6">
                    <h2 className="text-xl font-bold">Render Mix to File</h2>
                    {!rendering && (
                        <button onClick={onClose} className="text-text-muted hover:text-white transition text-xl">×</button>
                    )}
                </div>

                {!done ? (
                    <>
                        {/* Format selector */}
                        <div className="mb-5">
                            <label className="text-xs font-bold text-text-muted uppercase tracking-widest mb-3 block">Output Format</label>
                            <div className="grid grid-cols-3 gap-2">
                                {FORMATS.map(f => (
                                    <button
                                        key={f.id}
                                        id={`render-format-${f.id}`}
                                        disabled={rendering}
                                        onClick={() => setFormat(f.id)}
                                        className={`rounded-xl p-3 text-left border transition ${format === f.id
                                            ? 'border-accent bg-accent/10'
                                            : 'border-white/5 bg-white/3 hover:border-white/15'
                                            }`}
                                    >
                                        <div className="text-sm font-bold mb-0.5">{f.label}</div>
                                        <div className="text-[10px] text-text-muted leading-tight">{f.description}</div>
                                        <div className="text-[10px] text-text-muted/60 mt-1">{f.size}</div>
                                    </button>
                                ))}
                            </div>
                        </div>

                        {/* Quality selector */}
                        <div className="mb-6">
                            <label className="text-xs font-bold text-text-muted uppercase tracking-widest mb-3 block">Quality</label>
                            <div className="space-y-2">
                                {QUALITIES.map(q => (
                                    <button
                                        key={q.id}
                                        id={`render-quality-${q.id}`}
                                        disabled={rendering}
                                        onClick={() => setQuality(q.id)}
                                        className={`w-full flex items-center gap-3 p-3 rounded-xl border text-left transition ${quality === q.id
                                            ? 'border-accent bg-accent/10'
                                            : 'border-white/5 bg-white/3 hover:border-white/15'
                                            }`}
                                    >
                                        <div
                                            className="w-3.5 h-3.5 rounded-full border-2 shrink-0 transition"
                                            style={{
                                                borderColor: quality === q.id ? '#6C63FF' : 'rgba(255,255,255,0.2)',
                                                background: quality === q.id ? '#6C63FF' : 'transparent'
                                            }}
                                        />
                                        <div>
                                            <div className="text-sm font-semibold">{q.label}</div>
                                            <div className="text-xs text-text-muted">{q.description}</div>
                                        </div>
                                    </button>
                                ))}
                            </div>
                        </div>

                        {/* Vocal handling */}
                        <div className="mb-6">
                            <label htmlFor="render-vocal-mode" className="text-xs font-bold text-text-muted uppercase tracking-widest mb-3 block">Vocals in transitions</label>
                            <select
                                id="render-vocal-mode"
                                disabled={rendering}
                                value={vocalMode}
                                onChange={e => setVocalMode(e.target.value as VocalMode)}
                                className="w-full p-3 rounded-xl border border-white/10 bg-white/5 text-sm"
                            >
                                {VOCAL_OPTIONS.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                            </select>
                            <div className="text-xs text-text-muted mt-2">{VOCAL_OPTIONS.find(o => o.id === vocalMode)!.description}</div>
                        </div>

                        {/* Progress */}
                        {rendering && (
                            <div className="mb-5 space-y-2">
                                <div className="flex justify-between text-xs text-text-muted">
                                    <span className="truncate max-w-[260px]">{currentTrack || 'Preparing…'}</span>
                                    <span className="font-bold font-mono">{progress}%</span>
                                </div>
                                <div className="h-1.5 bg-white/10 rounded-full overflow-hidden">
                                    <div
                                        className="h-full rounded-full transition-all"
                                        style={{ width: `${progress}%`, background: 'linear-gradient(to right, #6C63FF, #22d3ee)' }}
                                    />
                                </div>
                            </div>
                        )}

                        {blocked && !error && (
                            <div id="render-ffmpeg-warning" className="mb-4 px-4 py-3 bg-amber-500/10 border border-amber-500/30 rounded-xl text-xs text-amber-300 space-y-1">
                                {ffmpeg!.problems.map(p => <div key={p}>{p}</div>)}
                                <div className="text-amber-300/70">Install a full FFmpeg build (with Rubber Band and LAME), or set AIDJ_FFMPEG to one.</div>
                            </div>
                        )}

                        {error && (
                            <div className="mb-4 px-4 py-3 bg-red-500/10 border border-red-500/30 rounded-xl text-sm text-red-400">
                                ⚠️ {error}
                            </div>
                        )}

                        <button
                            id="render-start-btn"
                            onClick={handleRender}
                            disabled={rendering || blocked}
                            className="w-full py-3 rounded-xl font-bold text-sm transition disabled:opacity-50"
                            style={{ background: rendering ? 'rgba(108,99,255,0.3)' : '#6C63FF' }}
                        >
                            {rendering ? `Rendering… ${progress}%` : '⬇ Start Render'}
                        </button>
                    </>
                ) : (
                    /* Done state */
                    <div className="text-center space-y-5 py-4">
                        <div className="w-16 h-16 rounded-full bg-green-500/20 flex items-center justify-center text-2xl mx-auto">✓</div>
                        <div>
                            <h3 className="text-lg font-bold mb-1">Render Complete!</h3>
                            <p className="text-sm text-text-muted">Successfully mixed {done.tracks} tracks to a continuous {format.toUpperCase()} file.</p>
                            {vocalSummary.length > 0 && (
                                <ul id="render-vocal-summary" className="text-xs text-text-muted mt-3 space-y-1">
                                    {vocalSummary.map(l => <li key={l}>{l}</li>)}
                                </ul>
                            )}
                        </div>
                        <div className="flex gap-3">
                            <button onClick={onClose} className="btn bg-white/5 border-white/10 flex-1 justify-center py-2.5">Close</button>
                            <button onClick={openFolder} className="btn flex-1 justify-center py-2.5" style={{ background: '#6C63FF' }}>Show File</button>
                        </div>
                    </div>
                )}
            </div>
        </div>,
        document.body
    );
};

export default RenderModal;
