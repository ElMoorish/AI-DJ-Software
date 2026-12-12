import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { DatabaseManager } from './database/index';
import { LibraryManager } from './database/library';
import { AnalysisManager } from './database/analysis';
import { TrackRepository } from './database/tracks';
import { PlaylistRepository } from './database/playlists';
import { VectorStore } from './database/vectors';
import { PlaylistSequencer } from './playlist/sequencer';
import { Mixer } from './audio/mixer';
import { DeviceManager } from './audio/devices';
import { generateWaveform } from './audio/waveform';
import { generateApiKey } from './security';
import { exportM3U, exportRekordboxXml, exportCsv, ExportCue, buildCueSheet, clampTransitionMs } from './playlist/exporter';
import { BatchItem, BatchKind, BatchRunner } from './database/batch';
import { LibraryQuery } from './database/libraryQuery';
import { renderMix, RenderFormat, RenderQuality, RenderTrack } from './audio/render';
import { backfillFolderGenres } from './database/folderGenre';
import { backfillMixability } from './audio/mixability';
import { writeTags } from './database/tagger';
import { ffmpegStatus } from './audio/ffmpeg';
import { SmartFolderRepository, SmartFolderRule } from './database/smartfolders';
import { enrichTrack } from './database/musicbrainz';
import { HotCueRepository } from './database/hotcues';
import { StructureAnalyzer } from './database/structureAnalysis';
import { VocalAnalyzer } from './database/vocalAnalysis';
import { VocalMode, VOCAL_MODES } from './audio/vocals';
import { generateHotCues } from '../src/audio/cues';
import * as fs from 'fs';
import * as crypto from 'crypto';

let db: DatabaseManager;
let library: LibraryManager;
let analysis: AnalysisManager;
let trackRepo: TrackRepository;
let playlistRepo: PlaylistRepository;
let vectors: VectorStore;
/** Main-process transport state. Playback itself runs in the renderer's Web Audio engine. */
let mixer: Mixer;
/** Upper bound for `audio:read-track` (1 GiB, a ~100 min 24-bit/96 kHz WAV). */
const AUDIO_READ_MAX_BYTES = 1024 * 1024 * 1024;
let sequencer: PlaylistSequencer;
let hotCues: HotCueRepository;
let structureAnalyzer: StructureAnalyzer;
let vocalAnalyzer: VocalAnalyzer;
const batches = new BatchRunner();
/** Parallel /analyze requests: the models are heavy (GPU + CPU); more just queues and times out. */
const ANALYSIS_CONCURRENCY = 2;
let devices: DeviceManager;
let mlApiKey: string;
let sidecarProcess: ChildProcess | null = null;
let mainWindow: BrowserWindow | null = null;

/**
 * Save dialog. For automated end-to-end tests only: when the app is started with
 * AIDJ_AUTOMATION_EXPORT_DIR set, exports go straight to that folder (no dialog).
 */
async function saveDialog(win: BrowserWindow, opts: Electron.SaveDialogOptions): Promise<{ canceled: boolean; filePath?: string }> {
  const dir = process.env.AIDJ_AUTOMATION_EXPORT_DIR;
  if (dir && path.isAbsolute(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    return { canceled: false, filePath: path.join(dir, path.basename(opts.defaultPath ?? 'export')) };
  }
  return dialog.showSaveDialog(win, opts);
}

async function initBackend() {
  console.log('[AI DJ] Initializing backend...');
  db = new DatabaseManager();
  await db.init();
  console.log('[AI DJ] Database ready.');

  vectors = new VectorStore();
  await vectors.init();
  console.log('[AI DJ] Vector store ready.');

  mlApiKey = generateApiKey();

  // Spawn ML sidecar — bundled binary in production, Python script in dev
  let sidecarCmd: string;
  let sidecarArgs: string[];

  if (app.isPackaged) {
    // Production: use the PyInstaller-bundled mlsidecar executable
    // electron-builder copies ml-sidecar/dist/mlsidecar → resources/mlsidecar/
    const exeName = process.platform === 'win32' ? 'mlsidecar.exe' : 'mlsidecar';
    const sidecarDir = path.join(process.resourcesPath, 'mlsidecar');
    sidecarCmd = path.join(sidecarDir, exeName);
    sidecarArgs = [];
    console.log(`[AI DJ] Starting ML sidecar (bundled): ${sidecarCmd}`);
  } else {
    // Development: explicitly target Python 3.11 where the huge ML packages (Torch/ONNX) are installed.
    // relying on 'python' in spawn causes it to hit Python 3.13 or WindowsApps proxies.
    // AIDJ_PYTHON overrides it (any machine); otherwise the original dev path, then python on PATH.
    // macOS/Linux: the venv from the README (ml-sidecar/venv) when it exists, else python3 on PATH.
    const devPython = 'C:\\Users\\aitsi\\AppData\\Local\\Programs\\Python\\Python311\\python.exe';
    const venvPython = path.join(app.getAppPath(), 'ml-sidecar', 'venv', 'bin', 'python');
    sidecarCmd = process.env.AIDJ_PYTHON
      || (process.platform === 'win32'
        ? (fs.existsSync(devPython) ? devPython : 'python')
        : (fs.existsSync(venvPython) ? venvPython : 'python3'));
    sidecarArgs = [path.join(app.getAppPath(), 'ml-sidecar', 'main.py')];
    console.log(`[AI DJ] Starting ML sidecar (dev): ${sidecarCmd} ${sidecarArgs[0]}`);
  }

  sidecarProcess = spawn(sidecarCmd, sidecarArgs, {
    env: { ...process.env, AIDJ_ML_KEY: mlApiKey },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  sidecarProcess.stdout?.on('data', (d) => console.log('[ML]', d.toString().trim()));
  sidecarProcess.stderr?.on('data', (d) => console.error('[ML ERR]', d.toString().trim()));
  sidecarProcess.on('error', (err) => console.error('[AI DJ] Sidecar failed to start:', err));
  sidecarProcess.on('exit', (code) => console.log(`[AI DJ] Sidecar exited (code ${code})`));

  trackRepo = new TrackRepository(db);
  playlistRepo = new PlaylistRepository(db);
  analysis = new AnalysisManager(db, vectors, mlApiKey);
  library = new LibraryManager(db);
  mixer = new Mixer();
  sequencer = new PlaylistSequencer(db, vectors);
  devices = new DeviceManager();
  hotCues = new HotCueRepository(db);
  structureAnalyzer = new StructureAnalyzer(db, hotCues, mlApiKey);
  vocalAnalyzer = new VocalAnalyzer(db, mlApiKey, path.join(app.getPath('userData'), 'stems', 'instrumental'));
  // The genre classifier's models are not shipped: take the genre from the folder layout.
  try {
    const n = await backfillFolderGenres(db as any);
    if (n) console.log(`[AI DJ] Genre from folder names for ${n} tracks.`);
  } catch (e) { console.warn('[AI DJ] Folder genre backfill failed:', e); }
  try { await hotCues.syncGridTempos(); } catch (e) { console.warn('[AI DJ] Grid tempo sync failed:', e); }
  // Mixability (dropouts, bass) for tracks analysed before it existed: ~0.3 s each, in the background.
  // Each measured track gets its AI cues placed again with the measured bass-in bar (user cues are kept).
  void backfillMixability(db as any, async (trackId, m) => {
    const s = await hotCues.getStructure(trackId);
    if (s && s.sections?.length) await hotCues.saveAiCues(trackId, generateHotCues(s as any, { bassInMs: m.bassInMs }));
  }).then(n => { if (n) console.log(`[AI DJ] Mixability measured for ${n} tracks.`); })
    .catch(e => console.warn('[AI DJ] Mixability backfill failed:', e));
  console.log('[AI DJ] All systems initialized.');

  // Actively poll the ML sidecar until models are fully loaded into VRAM
  Promise.resolve().then(async () => {
    try {
      console.log('[AI DJ] Waiting for ML sidecar to become ready...');
      await analysis.waitForSidecar(60); // Wait up to 60 seconds
      console.log('[AI DJ] ML sidecar is online. Resetting previously failed tracks...');
      await (db as any).run('UPDATE tracks SET is_analyzed = 0 WHERE is_analyzed = -1');
      console.log('[AI DJ] Resuming pending background analysis...');
      await analysis.runAnalysisQueue(ANALYSIS_CONCURRENCY);
      console.log('[AI DJ] Beat/structure analysis for tracks that need it...');
      await structureAnalyzer.runQueue();
    } catch (e) {
      console.error('[AI DJ] Startup analysis queue error:', e);
    }
  });
}

function registerIpcHandlers(win: BrowserWindow) {
  // ────────────── LIBRARY ──────────────

  ipcMain.handle('library:scan', async (_event, folderPath: string) => {
    // 1. Start the scan (returns the tracking object immediately)
    const { job, scanPromise } = await library.scanLibrary(folderPath, (progress) => {
      win.webContents.send('library:scan-progress', progress);
    });

    // 2. Wait for the actual scan to finish in the background
    scanPromise.then(() => {
      // 3. Notify the UI that the entire batch scan is done
      win.webContents.send('library:analysis-complete');

      // 4. Queue deep audio analysis for the newly added tracks
      setTimeout(() => {
        analysis.runAnalysisQueue(ANALYSIS_CONCURRENCY)
          .then(() => structureAnalyzer.runQueue())
          .catch((e: Error) => console.error('[AI DJ] Analysis queue error:', e.message));
      }, 2000);
    }).catch((err) => {
      console.error('[AI DJ] Scan failed:', err);
      win.webContents.send('library:analysis-complete');
    });

    return job;
  });

  ipcMain.handle('library:get-tracks', async (_event, opts?: { limit?: number; offset?: number }) => {
    return trackRepo.getAllTracks(opts?.limit ?? 500, opts?.offset ?? 0);
  });

  ipcMain.handle('library:search', async (_event, query: string) => {
    return trackRepo.searchTracks(query, 300);
  });

  ipcMain.handle('library:filter', async (_event, filters: any) => {
    return trackRepo.filterTracks(filters);
  });

  ipcMain.handle('library:get-stats', async () => {
    return trackRepo.getLibraryStats();
  });

  ipcMain.handle('library:get-scan-status', (_event, jobId: string) => {
    // Job state is tracked in LibraryManager in-memory; this is a stub
    return { job_id: jobId, status: 'running' };
  });

  ipcMain.handle('library:analyze-track', async (_event, trackId: string) => {
    await analysis.analyzeTrack(trackId);
    win.webContents.send('library:analysis-complete', { trackId });
    void structureAnalyzer.analyze(trackId);
    return { success: true };
  });

  // ────────────── HOT CUES / STRUCTURE ──────────────

  structureAnalyzer.onProgress = (p) => {
    if (win.isDestroyed()) return;
    win.webContents.send('cues:progress', p);
    if (p.status === 'done') win.webContents.send('cues:updated', { trackId: p.trackId });
  };

  const cueSnapshot = async (trackId: string) => ({
    cues: await hotCues.getCues(trackId),
    structure: await hotCues.getStructure(trackId),
    progress: structureAnalyzer.isRunning(trackId) ? structureAnalyzer.progressOf(trackId) : null,
  });

  ipcMain.handle('cues:get', async (_event, trackId: string) => cueSnapshot(String(trackId)));

  ipcMain.handle('cues:set', async (_event, { trackId, slot, positionMs, label }: { trackId: string; slot: number; positionMs: number; label?: string }) => {
    await hotCues.setCue(String(trackId), Number(slot), Number(positionMs), typeof label === 'string' ? label.slice(0, 32) : undefined);
    return cueSnapshot(String(trackId));
  });

  ipcMain.handle('cues:delete', async (_event, { trackId, slot }: { trackId: string; slot: number }) => {
    await hotCues.deleteCue(String(trackId), Number(slot));
    return cueSnapshot(String(trackId));
  });

  /** Starts beat/section analysis; progress arrives on 'cues:progress'. */
  ipcMain.handle('cues:analyze', async (_event, { trackId, resetUserCues }: { trackId: string; resetUserCues?: boolean }) => {
    const id = String(trackId);
    if (!(await trackRepo.getTrack(id))) throw new Error(`Track not found: ${id}`);
    if (resetUserCues) await hotCues.resetToAi(id);
    void structureAnalyzer.analyze(id);
    return { started: true };
  });

  ipcMain.handle('models:structure-status', async () => structureAnalyzer.modelStatus());

  // ────────────── WAVEFORM ──────────────

  ipcMain.handle('waveform:get', async (_event, trackId: string) => {
    const cached = await trackRepo.getWaveform(trackId);
    if (cached) {
      return {
        pixels: JSON.parse(cached.pixels_json),
        duration_ms: cached.duration_ms,
        cue_points: JSON.parse(cached.cue_points_json ?? '[]'),
      };
    }
    // Generate on demand
    const track = await trackRepo.getTrack(trackId);
    if (!track) throw new Error('Track not found');
    const { pixels, duration_ms } = await generateWaveform(track.file_path, 800);
    await trackRepo.storeWaveform(trackId, JSON.stringify(pixels), duration_ms);
    return { pixels, duration_ms, cue_points: [] };
  });

  // ────────────── PLAYLISTS ──────────────

  ipcMain.handle('playlist:list', async () => {
    return playlistRepo.listPlaylists();
  });

  ipcMain.handle('playlist:generate', async (_event, params) => {
    const playlist = await sequencer.generatePlaylist(params);
    await db.audit('PLAYLIST_GENERATE', playlist.playlist_id, 'SUCCESS', params.name);
    return playlist;
  });

  ipcMain.handle('playlist:create', async (_event, params) => {
    const id = await playlistRepo.createPlaylist(params);
    return { playlist_id: id };
  });

  ipcMain.handle('playlist:delete', async (_event, playlistId: string) => {
    await db.run('DELETE FROM playlists WHERE playlist_id = ?', [playlistId]);
    await db.audit('PLAYLIST_DELETE', playlistId, 'SUCCESS', null);
    return { success: true };
  });

  ipcMain.handle('playlist:get', async (_event, playlistId: string) => {
    return sequencer.loadPlaylist(playlistId);
  });

  ipcMain.handle('playlist:export', async (
    _event,
    { playlistId, format }: { playlistId: string; format: 'm3u' | 'rekordbox_xml' | 'csv' }
  ) => {
    const playlist = await sequencer.loadPlaylist(playlistId);
    if (!playlist) throw new Error('Playlist not found');

    const exportTracks = await Promise.all(playlist.tracks.map(async pt => {
      const id = (pt.track as any).track_id as string;
      const cues = (await hotCues.getCues(id)).filter(Boolean) as ExportCue[];
      const structure = await hotCues.getStructure(id);
      return {
        position: pt.position,
        file_path: (pt.track as any).file_path ?? '',
        title: pt.track.title,
        artist: pt.track.artist,
        album: (pt.track as any).album,
        genre: (pt.track as any).genre_primary,
        duration_ms: pt.track.duration_ms,
        sample_rate: (pt.track as any).sample_rate,
        bitrate: (pt.track as any).bitrate,
        bpm: structure?.bpm || (pt.track as any).bpm,
        key_camelot: (pt.track as any).key_camelot,
        cues: cues.map(c => ({ slot: c.slot, position_ms: c.position_ms, label: c.label, color: c.color })),
        first_downbeat_ms: structure?.downbeats_ms?.find(d => d >= 0),
      };
    }));

    const exportData = { name: playlist.name, playlist_id: playlist.playlist_id, tracks: exportTracks };
    if (!['m3u', 'rekordbox_xml', 'csv'].includes(format)) throw new Error(`Unknown export format: ${format}`);

    const EXT: Record<string, string> = {
      m3u: 'm3u',
      rekordbox_xml: 'xml',
      csv: 'csv',
    };

    const { canceled, filePath } = await saveDialog(win, {
      title: 'Export Playlist',
      defaultPath: `${playlist.name.replace(/[^\w\s-]/g, '_')}.${EXT[format]}`,
      filters: [
        { name: format.toUpperCase(), extensions: [EXT[format]] },
        { name: 'All Files', extensions: ['*'] },
      ]
    });

    if (canceled || !filePath) return { canceled: true };

    let content = '';
    if (format === 'm3u') content = exportM3U(exportData);
    else if (format === 'rekordbox_xml') content = exportRekordboxXml(exportData);
    else if (format === 'csv') content = exportCsv(exportData);

    fs.writeFileSync(filePath, content, 'utf-8');
    await db.audit('PLAYLIST_EXPORT', playlistId, 'SUCCESS', `${format}:${filePath}`);
    return { filePath, tracks: exportTracks.length };
  });

  // ────────────── TRACKS: SIMILARITY ──────────────

  ipcMain.handle('tracks:find-similar', async (
    _event,
    { trackId, limit, bpmTolerance, energyTolerance }: {
      trackId: string;
      limit?: number;
      bpmTolerance?: number;
      energyTolerance?: number;
    }
  ) => {
    const track = await trackRepo.getTrack(trackId);
    if (!track) throw new Error('Track not found');

    // Get the stored embedding from analysis or re-request from sidecar
    const row = await db.get<{ embedding_json: string; bpm: number; energy: number }>(
      'SELECT af.bpm, af.energy, e.embedding_json FROM audio_features af LEFT JOIN embeddings e ON e.track_id = af.track_id WHERE af.track_id = ?',
      [trackId]
    );

    // If we have an embedding, use vector search
    if (row?.embedding_json) {
      const embedding: number[] = JSON.parse(row.embedding_json);
      const bpmMin = row.bpm ? row.bpm * (1 - (bpmTolerance ?? 0.06)) : undefined;
      const bpmMax = row.bpm ? row.bpm * (1 + (bpmTolerance ?? 0.06)) : undefined;
      const energyMin = row.energy ? row.energy - (energyTolerance ?? 0.15) : undefined;
      const energyMax = row.energy ? row.energy + (energyTolerance ?? 0.15) : undefined;

      const results = await vectors.searchByVector(embedding, limit ?? 10, {
        bpm_min: bpmMin, bpm_max: bpmMax,
        energy_min: energyMin, energy_max: energyMax,
      });

      const ids = results.map(r => String(r.id));
      const tracks = await Promise.all(ids.map(id => trackRepo.getTrack(id)));
      return tracks.filter(Boolean);
    }

    // Fallback: DB-only BPM+key filter
    const bpm = row?.bpm ?? 128;
    return db.all(
      `SELECT t.*, f.bpm, f.key_camelot, f.energy, c.genre_primary
       FROM tracks t
       JOIN audio_features f ON t.track_id = f.track_id
       JOIN classifications c ON t.track_id = c.track_id
       WHERE t.is_analyzed = 1
         AND f.bpm BETWEEN ? AND ?
         AND t.track_id != ?
       LIMIT ?`,
      [bpm * 0.94, bpm * 1.06, trackId, limit ?? 10]
    );
  });


  // ────────────── MIXER ──────────────

  ipcMain.handle('mixer:get-state', () => mixer.getState());

  ipcMain.handle('mixer:play', (_event, deck: 'A' | 'B') => {
    mixer.play(deck);
    return { success: true };
  });

  ipcMain.handle('mixer:pause', (_event, deck: 'A' | 'B') => {
    mixer.pause(deck);
    return { success: true };
  });

  ipcMain.handle('mixer:seek', (_event, deck: 'A' | 'B', ms: number) => {
    mixer.seek(deck, ms);
    return { success: true };
  });

  ipcMain.handle('mixer:cue', (_event, deck: 'A' | 'B') => {
    mixer.cue(deck);
    return { success: true };
  });

  ipcMain.handle('mixer:set-cue', (_event, deck: 'A' | 'B', ms: number) => {
    mixer.setCuePoint(deck, ms);
    return { success: true };
  });

  ipcMain.handle('mixer:set-eq', (_event, deck: 'A' | 'B', band: 'low' | 'mid' | 'high', db: number) => {
    mixer.setEQ(deck, band, db);
    return { success: true };
  });

  ipcMain.handle('mixer:set-volume', (_event, deck: 'A' | 'B', value: number) => {
    mixer.setVolume(deck, value);
    return { success: true };
  });

  ipcMain.handle('mixer:nudge-bpm', (_event, deck: 'A' | 'B', factor: number) => {
    mixer.nudgeBpm(deck, factor);
    return { success: true };
  });

  ipcMain.handle('mixer:set-loop', (_event, deck: 'A' | 'B', startMs: number, endMs: number) => {
    mixer.setLoop(deck, startMs, endMs);
    return { success: true };
  });

  ipcMain.handle('mixer:toggle-loop', (_event, deck: 'A' | 'B') => {
    mixer.toggleLoop(deck);
    return { success: true };
  });

  ipcMain.handle('mixer:load-playlist', async (_event, playlistId: string) => {
    const playlist = await sequencer.loadPlaylist(playlistId);
    if (!playlist || playlist.tracks.length === 0) throw new Error('Playlist not found or empty');

    const trackA = await trackRepo.getTrack(playlist.tracks[0].track.track_id);
    if (trackA) await mixer.deckA.loadTrack(trackA);

    if (playlist.tracks.length > 1) {
      const trackB = await trackRepo.getTrack(playlist.tracks[1].track.track_id);
      if (trackB) await mixer.deckB.loadTrack(trackB);
    }

    return { success: true, loaded: Math.min(2, playlist.tracks.length) };
  });

  /** Which FFmpeg is used and whether it can render (Rubber Band, MP3); the UI warns when not. */
  ipcMain.handle('system:ffmpeg-status', async (_event, refresh?: boolean) => ffmpegStatus(!!refresh));

  ipcMain.handle('mixer:render', async (
    _event,
    { playlistId, format, quality, vocalMode: vm }: { playlistId: string; format: RenderFormat; quality: RenderQuality; vocalMode?: VocalMode }
  ) => {
    const vocalMode: VocalMode = vm && VOCAL_MODES.includes(vm) ? vm : 'auto';
    const playlist = await sequencer.loadPlaylist(playlistId);
    if (!playlist) throw new Error('Playlist not found');

    const EXT: Record<RenderFormat, string> = { wav: 'wav', mp3: 'mp3', flac: 'flac' };
    const { canceled, filePath } = await saveDialog(win, {
      title: 'Export Mix',
      defaultPath: `${playlist.name.replace(/[^\w\s-]/g, '_')}.${EXT[format]}`,
      filters: [{ name: format.toUpperCase(), extensions: [EXT[format]] }],
    });

    if (canceled || !filePath) return { canceled: true };

    // Beat-matched render: grid from the structure analysis, mix points from the hot cues
    // (INTRO in, BEAT = end of the intro, OUTRO = transition start), sequencer points as fallback.
    const renderTracks: RenderTrack[] = await Promise.all(playlist.tracks.map(async pt => {
      const id = (pt.track as any).track_id as string;
      const cues = (await hotCues.getCues(id)).filter(Boolean) as { slot: number; position_ms: number }[];
      const structure = await hotCues.getStructure(id);
      const at = (slot: number) => cues.find(c => c.slot === slot)?.position_ms;
      const duration = structure?.duration_ms || pt.track.duration_ms;
      const fallbackOut = pt.cue_out_ms - clampTransitionMs(pt.transition_duration_ms);
      return {
        file_path: (pt.track as any).file_path ?? '',
        title: pt.track.title,
        artist: pt.track.artist,
        duration_ms: duration,
        bpm: structure?.bpm || (pt.track as any).bpm || 0,
        first_downbeat_ms: structure?.downbeats_ms?.find(d => d >= 0),
        mix_in_ms: at(0) ?? pt.cue_in_ms,
        mix_out_ms: at(7) ?? (fallbackOut > 0 ? fallbackOut : duration * 0.8),
        beat_in_ms: at(1),
        transition_ms: pt.transition_duration_ms,
        grid_locked: !!(structure?.backend as any)?.grid?.lock,
        audible_end_ms: (await db.get<{ audible_end_ms: number | null }>('SELECT audible_end_ms FROM track_mixability WHERE track_id = ?', [id]))?.audible_end_ms ?? undefined,
      };
    }));

    // Vocal maps + instrumental stems (Demucs, once per track, cached): where each track sings,
    // so no transition lays two lead vocals on top of each other. Without the sidecar or Demucs
    // the render still goes ahead with the EQ hand-over.
    const vocalNotes: string[] = [];
    if (vocalMode !== 'off') {
      for (let i = 0; i < playlist.tracks.length; i++) {
        const id = (playlist.tracks[i].track as any).track_id as string;
        const title = renderTracks[i].title;
        const v = await vocalAnalyzer.ensure(id, (pct, stage) => win.webContents.send('mixer:render-progress', {
          percent: 0, track: `Finding the vocals (${i + 1}/${playlist.tracks.length}, ${stage} ${Math.round(pct)}%): ${title}`,
        }));
        if (v) {
          renderTracks[i].vocals = v.map;
          renderTracks[i].instrumental_path = vocalMode === 'eq' ? null : v.instrumentalPath;
        }
      }
      const missing = renderTracks.filter(t => !t.vocals).length;
      if (missing) vocalNotes.push(`${missing} track(s) without a vocal map${vocalAnalyzer.unavailableReason() ? ` (${vocalAnalyzer.unavailableReason()})` : ''}: their transitions use the EQ hand-over.`);
    }

    const report = await renderMix({
      tracks: renderTracks,
      output_path: filePath,
      format,
      quality,
      vocalMode,
      onProgress: (pct, currentTrack) => {
        win.webContents.send('mixer:render-progress', { percent: pct, track: currentTrack });
      },
      onError: (msg) => {
        win.webContents.send('mixer:render-progress', { percent: -1, error: msg });
      },
    });

    // Cue sheet next to the mix: one INDEX per track where it takes over (its bass swap).
    const cuePath = filePath.replace(/\.[^.\\/]+$/, '') + '.cue';
    try { fs.writeFileSync(cuePath, buildCueSheet(playlist.name, 'AI DJ', filePath, renderTracks, report.tracks.map(t => t.takeoverMs)), 'utf-8'); } catch (e) { console.warn('[Render] cue sheet not written:', e); }
    await db.audit('MIX_RENDER', playlistId, 'SUCCESS', `${format}:${filePath}`);
    return { filePath, format, tracks: renderTracks.length, cueSheet: cuePath, report, vocalNotes };
  });

  // ────────────── AUDIO SYSTEM ──────────────

  ipcMain.handle('system:list-devices', async () => devices.listAudioDevices());

  // ────────────── DIALOG ──────────────

  ipcMain.handle('dialog:open-directory', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
      title: 'Select Music Library Folder',
    });
    if (canceled) return null;
    return filePaths[0];
  });

  // ────────────── AUDIT ──────────────

  ipcMain.handle('audit:export', async () => {
    const rows = await db.all('SELECT * FROM audit_log ORDER BY timestamp DESC LIMIT 1000', []);
    return JSON.stringify(rows, null, 2);
  });

  // ────────────── SETTINGS ──────────────

  ipcMain.handle('settings:get', async (_event, key: string) => {
    const row = await db.get<{ value: string }>(
      'SELECT value FROM user_settings WHERE key = ?', [key]
    );
    if (!row) return null;
    try { return JSON.parse(row.value); } catch { return row.value; }
  });

  ipcMain.handle('settings:set', async (_event, key: string, value: unknown) => {
    const serialized = JSON.stringify(value);
    await db.run(
      `INSERT INTO user_settings (key, value, updated_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      [key, serialized]
    );
    return { success: true };
  });

  ipcMain.handle('settings:get-all', async () => {
    const rows = await db.all<{ key: string; value: string }>(
      'SELECT key, value FROM user_settings', []
    );
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      try { out[row.key] = JSON.parse(row.value); } catch { out[row.key] = row.value; }
    }
    return out;
  });

  // ───────────────── SMART FOLDERS ─────────────────
  const smartFolders = new SmartFolderRepository(db);
  smartFolders.createTable().catch((e: Error) => console.error('[SF]', e.message));

  ipcMain.handle('smartfolder:create', async (_event, payload: { name: string; rules: SmartFolderRule[]; matchAll: boolean }) =>
    smartFolders.create({ id: crypto.randomUUID(), name: payload.name, rules: payload.rules ?? [], match_all: payload.matchAll ?? true }));

  ipcMain.handle('smartfolder:list', async () => smartFolders.list());
  ipcMain.handle('smartfolder:get', async (_event, id: string) => smartFolders.get(id));
  ipcMain.handle('smartfolder:resolve', async (_event, id: string) => smartFolders.resolve(id));
  ipcMain.handle('smartfolder:delete', async (_event, id: string) => { await smartFolders.delete(id); return { success: true }; });
  ipcMain.handle('smartfolder:update', async (_event, id: string, patch: any) => smartFolders.update(id, patch));
  ipcMain.handle('smartfolder:preview-count', async (_event, rules: SmartFolderRule[], matchAll: boolean) =>
    smartFolders.resolveCount(rules, matchAll));

  // ───────────────── TAG WRITE-BACK ─────────────────
  /** BPM, key, genre, mood, energy and the 8 hot cues (Serato Markers2, MP3) into the file. */
  const writeTrackTags = async (trackId: string) => {
    const track = await trackRepo.getTrack(trackId);
    if (!track) throw new Error(`Track not found: ${trackId}`);
    const a = await (db as any).get(
      'SELECT f.bpm, f.key_camelot, f.energy, c.genre_primary, c.mood_primary FROM audio_features f LEFT JOIN classifications c ON f.track_id = c.track_id WHERE f.track_id = ?', [trackId]);
    const structure = await hotCues.getStructure(trackId);
    const cues = (await hotCues.getCues(trackId)).filter(Boolean).map(c => ({ index: c!.slot, positionMs: c!.position_ms, color: c!.color, name: c!.label }));
    const genre = a?.genre_primary && a.genre_primary !== 'Unknown' ? a.genre_primary : undefined;
    const result = await writeTags(track.file_path, { bpm: structure?.bpm || a?.bpm, key: a?.key_camelot, genre, mood: a?.mood_primary, energy: a?.energy, cues });
    await db.audit('TAG_WRITE', trackId, 'SUCCESS', `${track.file_path} cues=${result.cuesWritten}`);
    return { result, cueCount: cues.length };
  };

  ipcMain.handle('tracks:write-tags', async (_event, trackId: string) => {
    const { result } = await writeTrackTags(String(trackId));
    return { success: true, ...result };
  });

  // ────────────── LIBRARY QUERY / FACETS / BATCHES ──────────────

  ipcMain.handle('library:query', async (_event, q: LibraryQuery) => trackRepo.queryTracks(q ?? {}));
  ipcMain.handle('library:facets', async (_event, q: LibraryQuery) => trackRepo.getFacets(q ?? {}));

  batches.onProgress = (p) => { if (!win.isDestroyed()) win.webContents.send('batch:progress', p); };

  /** Batch Write Tags / Analyze over the selected tracks; progress on 'batch:progress'. */
  ipcMain.handle('batch:start', async (_event, { kind, trackIds }: { kind: BatchKind; trackIds: string[] }) => {
    if (kind !== 'write-tags' && kind !== 'analyze') throw new Error(`Unknown batch kind: ${kind}`);
    const ids = Array.from(new Set((trackIds ?? []).map(String))).slice(0, 10000);
    const items: BatchItem[] = [];
    for (const id of ids) {
      const t = await trackRepo.getTrack(id);
      if (t) items.push({ trackId: id, title: `${t.artist} – ${t.title}` });
    }
    const work = kind === 'write-tags'
      ? async (item: BatchItem) => {
        const { result, cueCount } = await writeTrackTags(item.trackId);
        if (cueCount > 0 && result.cuesWritten === 0) return `${result.format.toUpperCase()}: tags written, hot cues not embedded (Serato Markers2 is MP3-only here)`;
      }
      : async (item: BatchItem) => {
        await analysis.analyzeTrack(item.trackId);
        const row = await (db as any).get('SELECT is_analyzed FROM tracks WHERE track_id = ?', [item.trackId]);
        if (row?.is_analyzed === -1) throw new Error('Feature analysis failed (see the audit log)');
        const structure = await structureAnalyzer.analyze(item.trackId);
        if (!structure) throw new Error(structureAnalyzer.progressOf(item.trackId)?.error ?? 'Beat/structure analysis failed');
        win.webContents.send('library:analysis-complete', { trackId: item.trackId });
      };
    return batches.start(kind, items, work);
  });

  ipcMain.handle('batch:cancel', async (_event, jobId: string) => batches.cancel(String(jobId)));

  // ───────────────── MUSICBRAINZ ENRICHMENT ─────────────────
  const artCacheDir = path.join(app.getPath('userData'), 'cover-art');

  ipcMain.handle('tracks:enrich', async (_event, trackId: string) => {
    const track = await trackRepo.getTrack(trackId);
    if (!track) throw new Error(`Track not found: ${trackId}`);
    const a = await (db as any).get('SELECT fingerprint FROM tracks WHERE track_id = ?', [trackId]);
    const result = await enrichTrack(trackId, track.title, track.artist, a?.fingerprint, track.duration_ms, artCacheDir);
    if (result.found) {
      await (db as any).run(
        `UPDATE tracks SET mbid=?, label=?, isrc=?, cover_art_url=?, year=COALESCE(year,?) WHERE track_id=?`,
        [result.mbid, result.label, result.isrc, result.cover_art_url, result.year, trackId]);
      await db.audit('MUSICBRAINZ_ENRICH', trackId, 'SUCCESS', result.mbid ?? '');
    }
    return result;
  });

  ipcMain.handle('library:enrich-all', async () => {
    const tracks = await trackRepo.getAllTracks(500, 0);
    (async () => {
      let done = 0;
      for (const t of tracks) {
        try {
          const a = await (db as any).get('SELECT fingerprint FROM analysis WHERE track_id = ?', [t.track_id]);
          const result = await enrichTrack(t.track_id, t.title, t.artist, a?.fingerprint, t.duration_ms, artCacheDir);
          if (result.found) {
            await (db as any).run(
              `UPDATE tracks SET mbid=?,label=?,isrc=?,cover_art_url=?,year=COALESCE(year,?) WHERE track_id=?`,
              [result.mbid, result.label, result.isrc, result.cover_art_url, result.year, t.track_id]);
          }
        } catch { }
        done++;
        win.webContents.send('library:enrich-progress', { done, total: tracks.length });
      }
      win.webContents.send('library:enrich-complete', { done });
    })();
    return { started: true, total: tracks.length };
  });

  // ─────────────────── MODEL BOOTSTRAP ───────────────────
  // Hardened path resolution for dev vs production
  const findMlSidecarDir = () => {
    const paths = [
      path.join(app.getAppPath(), 'ml-sidecar'),
      path.join(process.cwd(), 'ml-sidecar'),
      path.join(path.dirname(app.getPath('exe')), 'resources', 'ml-sidecar'),
    ];
    for (const p of paths) {
      if (fs.existsSync(p)) {
        console.log(`[IPC] Found ml-sidecar at: ${p}`);
        return p;
      }
    }
    return paths[0]; // fallback
  };

  const mlSidecarDir = findMlSidecarDir();
  const pyExe = process.platform === 'win32' ? 'python' : (process.env.AIDJ_PYTHON || 'python3');

  // bootstrap.py is a development tool and is not part of a packaged app (which ships the sidecar
  // as a binary, without Python). There the classifier models are simply not included: report that
  // rather than a failed check that the UI would show as four missing models.
  const bootstrapAvailable = () => fs.existsSync(path.join(mlSidecarDir, 'bootstrap.py'));

  ipcMain.handle('models:check-status', async () => {
    if (!bootstrapAvailable()) return null;
    console.log(`[IPC] Checking model status in: ${mlSidecarDir}`);
    return new Promise<Record<string, string>>((resolve) => {
      const proc = spawn(pyExe, ['bootstrap.py', '--check'], {
        cwd: mlSidecarDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      proc.stdout?.on('data', (d: Buffer) => (out += d.toString()));
      proc.stderr?.on('data', (d: Buffer) => (err += d.toString()));
      proc.on('close', (code) => {
        if (code !== 0) console.error(`[IPC] bootstrap.py --check exited with code ${code}. Error: ${err}`);
        try {
          const json = JSON.parse(out.trim());
          console.log('[IPC] Model status:', json);
          resolve(json);
        }
        catch (e) {
          console.error(`[IPC] Failed to parse bootstrap.py output: "${out}". Error: ${e}`);
          resolve({});
        }
      });
      proc.on('error', (e) => {
        console.error(`[IPC] Failed to spawn Python: ${e}`);
        resolve({});
      });
      setTimeout(() => { proc.kill(); resolve({}); }, 10_000);
    });
  });

  ipcMain.handle('models:bootstrap', async () => {
    if (!bootstrapAvailable()) throw new Error('Model setup is a development tool and is not part of this build.');
    console.log(`[IPC] Starting model bootstrap in: ${mlSidecarDir}`);
    const proc = spawn(pyExe, ['bootstrap.py'], {
      cwd: mlSidecarDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HF_TOKEN: process.env.HF_TOKEN ?? '' }
    });
    proc.stdout?.on('data', (d: Buffer) => {
      for (const line of d.toString().split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('PROGRESS:')) {
          try { win.webContents.send('models:download-progress', JSON.parse(trimmed.slice(9))); } catch { }
        } else if (trimmed.startsWith('DONE:')) {
          try { win.webContents.send('models:download-progress', { done: true, statuses: JSON.parse(trimmed.slice(5)) }); } catch { }
        }
      }
    });
    proc.stderr?.on('data', (d: Buffer) => console.error(`[IPC] bootstrap.py stderr: ${d.toString()}`));
    proc.on('close', (code) => {
      console.log(`[IPC] bootstrap.py closed with code ${code}`);
      win.webContents.send('models:download-progress', { done: true, success: code === 0 });
    });
    proc.on('error', (e) => {
      console.error(`[IPC] bootstrap.py error: ${e}`);
      win.webContents.send('models:download-progress', { done: true, success: false, error: 'Python failure' });
    });
    return { started: true };
  });

  // ───────────────── MISC ─────────────────
  ipcMain.handle('analysis:analyze-track', async (_event, trackId: string) => {
    await analysis.analyzeTrack(trackId);
    win.webContents.send('library:analysis-complete', { trackId });
    return { success: true };
  });

  ipcMain.handle('dialog:show-item-in-folder', async (_event, filePath: string) => {
    const { shell } = await import('electron');
    shell.showItemInFolder(filePath);
    return { success: true };
  });

  ipcMain.handle('mixer:load-track', async (_event, { deck, trackId }: { deck: 'A' | 'B'; trackId: string }) => {
    const track = await trackRepo.getTrack(trackId);
    if (!track) throw new Error(`Track not found: ${trackId}`);
    await mixer.loadTrack(deck === 'A' ? 0 : 1, track);
    // The renderer's Web Audio engine owns playback; it needs the metadata.
    return { success: true, track };
  });

  /**
   * Raw bytes of a library track for the renderer's in-memory PCM engine.
   * The renderer only passes a track id: the path always comes from the DB,
   * so this cannot be used to read arbitrary files.
   */
  ipcMain.handle('audio:read-track', async (_event, trackId: string) => {
    if (typeof trackId !== 'string' || trackId.length === 0) throw new Error('Invalid track id');
    const track = await trackRepo.getTrack(trackId);
    if (!track) throw new Error(`Track not found: ${trackId}`);
    const filePath = path.resolve(String(track.file_path));
    if (filePath.includes('\0')) throw new Error('Invalid track path');
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error('Track path is not a file');
    if (stat.size > AUDIO_READ_MAX_BYTES) throw new Error('Track file is too large to load into memory');
    return fs.promises.readFile(filePath);
  });

  ipcMain.handle('playlist:update-track-automation', async (_event, { playlistId, trackId, automationJson }: any) => {
    await (db as any).run(
      `UPDATE playlist_tracks SET automation_json = ? WHERE playlist_id = ? AND track_id = ?`,
      [JSON.stringify(automationJson), playlistId, trackId]);
    return { success: true };
  });

  // ───────────────── STEMS ─────────────────
  ipcMain.handle('stems:separate', async (_event, trackId: string) => {
    const track = await trackRepo.getTrack(trackId);
    if (!track) throw new Error(`Track not found: ${trackId}`);

    const outputDir = path.join(app.getPath('userData'), 'stems', trackId);
    const baseUrl = 'http://127.0.0.1:7433';

    // POST to sidecar /stems
    const startRes = await fetch(`${baseUrl}/stems`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': mlApiKey },
      body: JSON.stringify({ file_path: track.file_path, output_dir: outputDir }),
    });
    if (!startRes.ok) throw new Error(`Sidecar /stems error: ${startRes.status}`);
    const { job_id } = await startRes.json() as { job_id: string };

    // Poll for completion
    const poll = async (): Promise<void> => {
      const res = await fetch(`${baseUrl}/stems/${job_id}`, {
        headers: { 'X-API-Key': mlApiKey },
      });
      if (!res.ok) return;
      const job = await res.json() as any;
      const percent = Math.round((job.progress ?? 0) * 100);
      win.webContents.send('stems:progress', { percent, done: job.status === 'done', stems: job.stems });
      if (job.status !== 'done' && job.status !== 'error') {
        setTimeout(poll, 1500);
      }
    };

    win.webContents.send('stems:progress', { percent: 0 });
    setTimeout(poll, 1000);
    return { job_id };
  });
}



function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    backgroundColor: '#0A0A0F',
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
  });

  const url = app.isPackaged
    ? `file://${path.join(__dirname, '../../dist/index.html')}`
    : 'http://localhost:1420';

  mainWindow.loadURL(url);

  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[AI DJ] Window loaded.');
  });

  mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error(`[AI DJ] Window load failed: ${code} - ${desc}`);
  });

  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[FRONTEND CONSOLE] ${message} (line ${line} in ${sourceId})`);
  });

  // Developer tools: in development, or in a packaged app started with AIDJ_DEVTOOLS=1.
  if (!app.isPackaged || process.env.AIDJ_DEVTOOLS === '1') mainWindow.webContents.openDevTools();

  registerIpcHandlers(mainWindow);
}

// Silence annoying CSP 'unsafe-eval' warnings in dev mode (Vite HMR requires it temporarily).
if (!app.isPackaged) {
  process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';
}

app.whenReady().then(async () => {
  await initBackend();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Quit on every platform, macOS included: the IPC handlers are registered once for the one
// window (registerIpcHandlers), so the app cannot reopen a window from the Dock, and the
// sidecar must not keep running (and holding its models) with no window.
app.on('window-all-closed', () => {
  if (sidecarProcess) sidecarProcess.kill('SIGTERM');
  app.quit();
});

app.on('quit', () => {
  if (sidecarProcess) sidecarProcess.kill('SIGTERM');
});
