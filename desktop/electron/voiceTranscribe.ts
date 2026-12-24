import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  LocalVoiceDetection,
  VoiceEngineMode,
  VoiceSettingsPublic,
  VoiceSettingsUpdate,
  VoiceTranscribeRequest,
  VoiceTranscribeResult,
} from './types';

export const DEFAULT_VOICE_API_ENDPOINT =
  'https://api.openai.com/v1/audio/transcriptions';
export const DEFAULT_VOICE_API_MODEL = 'whisper-1';
export const DEFAULT_VOICE_LOCAL_MODEL = 'small';
const MAX_VOICE_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_VOICE_AUDIO_BASE64_CHARS = Math.ceil((MAX_VOICE_AUDIO_BYTES * 4) / 3) + 64;
const TRANSCRIBE_TIMEOUT_MS = 90_000;
const SAFE_VOICE_LANGUAGE_RE = /^(?:auto|[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?)$/;
const SAFE_VOICE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;

export interface StoredVoiceConfig {
  enabled: boolean;
  mode: VoiceEngineMode;
  language: string;
  localModel: string;
  localEndpoint: string;
  localCommand: string;
  apiEndpoint: string;
  apiModel: string;
  apiKey: string;
}

export function createDefaultVoiceConfig(): StoredVoiceConfig {
  return {
    enabled: false,
    mode: 'local',
    language: 'auto',
    localModel: DEFAULT_VOICE_LOCAL_MODEL,
    localEndpoint: '',
    localCommand: '',
    apiEndpoint: DEFAULT_VOICE_API_ENDPOINT,
    apiModel: DEFAULT_VOICE_API_MODEL,
    apiKey: '',
  };
}

export function maskSecretKey(rawKey: string): string {
  const clean = String(rawKey || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '••••';
  return `${clean.slice(0, 3)}••••${clean.slice(-4)}`;
}

function normalizeMode(raw: unknown): VoiceEngineMode {
  if (raw === 'api' || raw === 'cli' || raw === 'local') return raw;
  return 'local';
}

function sanitizeVoiceLanguage(raw: unknown, fallback = 'auto'): string {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  return SAFE_VOICE_LANGUAGE_RE.test(s) ? s : fallback;
}

function sanitizeLocalModel(raw: unknown, fallback = DEFAULT_VOICE_LOCAL_MODEL): string {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  if (s.startsWith('-') || /[\x00-\x1f\x7f]/.test(s)) return fallback;
  // Allow either a clean model identifier or an absolute/relative path to a local ggml weights file
  if (SAFE_VOICE_MODEL_RE.test(s) || path.isAbsolute(s) || s.startsWith('~/')) {
    return s;
  }
  return fallback;
}

function sanitizeHttpUrl(raw: unknown, fallback = ''): string {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // invalid URL -> fall back
  }
  return fallback;
}

function isLoopbackUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

export function toPublicVoiceSettings(cfg: StoredVoiceConfig): VoiceSettingsPublic {
  const cleanKey = String(cfg.apiKey || '').trim();
  return {
    enabled: Boolean(cfg.enabled),
    mode: normalizeMode(cfg.mode),
    language: String(cfg.language || 'auto').trim() || 'auto',
    localModel: String(cfg.localModel || DEFAULT_VOICE_LOCAL_MODEL).trim() || DEFAULT_VOICE_LOCAL_MODEL,
    localEndpoint: String(cfg.localEndpoint || '').trim(),
    localCommand: String(cfg.localCommand || '').trim(),
    apiEndpoint: String(cfg.apiEndpoint || DEFAULT_VOICE_API_ENDPOINT).trim() || DEFAULT_VOICE_API_ENDPOINT,
    apiModel: String(cfg.apiModel || DEFAULT_VOICE_API_MODEL).trim() || DEFAULT_VOICE_API_MODEL,
    hasApiKey: cleanKey.length > 0,
    apiKeyMask: maskSecretKey(cleanKey),
  };
}

/**
 * Secure file-backed store for desktop voice dictation settings (`~/.agentsec/desktop-voice.json`).
 * Persists API keys exclusively in the Electron main process with 0600 permissions.
 */
export class VoiceConfigStore {
  readonly filePath: string;

  constructor(filePath?: string) {
    if (filePath) {
      this.filePath = filePath;
    } else {
      const baseDir = process.env.AGENTSEC_HOME || path.join(os.homedir(), '.agentsec');
      this.filePath = path.join(baseDir, 'desktop-voice.json');
    }
  }

  loadRaw(): StoredVoiceConfig {
    const defaults = createDefaultVoiceConfig();
    try {
      if (!fs.existsSync(this.filePath)) return defaults;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredVoiceConfig>;
      if (!parsed || typeof parsed !== 'object') return defaults;
      return {
        enabled: Boolean(parsed.enabled),
        mode: normalizeMode(parsed.mode),
        language: sanitizeVoiceLanguage(parsed.language, defaults.language),
        localModel: sanitizeLocalModel(parsed.localModel, defaults.localModel),
        localEndpoint: sanitizeHttpUrl(parsed.localEndpoint, ''),
        localCommand: typeof parsed.localCommand === 'string' ? parsed.localCommand.trim() : '',
        apiEndpoint: sanitizeHttpUrl(parsed.apiEndpoint, defaults.apiEndpoint),
        apiModel: typeof parsed.apiModel === 'string' && parsed.apiModel.trim() ? parsed.apiModel.trim() : defaults.apiModel,
        apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '',
      };
    } catch {
      return defaults;
    }
  }

  getPublic(): VoiceSettingsPublic {
    return toPublicVoiceSettings(this.loadRaw());
  }

  save(update: VoiceSettingsUpdate): VoiceSettingsPublic {
    const current = this.loadRaw();
    const next: StoredVoiceConfig = {
      enabled: typeof update.enabled === 'boolean' ? update.enabled : current.enabled,
      mode: update.mode !== undefined ? normalizeMode(update.mode) : current.mode,
      language:
        typeof update.language === 'string'
          ? sanitizeVoiceLanguage(update.language, current.language)
          : current.language,
      localModel:
        typeof update.localModel === 'string'
          ? sanitizeLocalModel(update.localModel, current.localModel)
          : current.localModel,
      localEndpoint:
        typeof update.localEndpoint === 'string'
          ? sanitizeHttpUrl(update.localEndpoint, '')
          : current.localEndpoint,
      localCommand:
        typeof update.localCommand === 'string'
          ? update.localCommand.trim()
          : current.localCommand,
      apiEndpoint:
        typeof update.apiEndpoint === 'string'
          ? sanitizeHttpUrl(update.apiEndpoint, current.apiEndpoint)
          : current.apiEndpoint,
      apiModel:
        typeof update.apiModel === 'string' && update.apiModel.trim()
          ? update.apiModel.trim()
          : current.apiModel,
      apiKey:
        typeof update.apiKey === 'string' ? update.apiKey.trim() : current.apiKey,
    };

    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // ignore chmod errors on platforms without POSIX modes
      }
      fs.renameSync(tmpPath, this.filePath);
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        // ignore chmod errors on platforms without POSIX modes
      }
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
    return toPublicVoiceSettings(next);
  }
}

export interface VoiceTranscribeDeps {
  fetchImpl?: typeof fetch;
  execFileImpl?: (
    file: string,
    args: string[],
    opts: { timeout?: number; maxBuffer?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  whichImpl?: (bin: string) => string | null;
  existsSyncImpl?: (p: string) => boolean;
  readdirSyncImpl?: (p: string) => string[];
  homeDir?: string;
  tmpDir?: string;
}

function defaultExecFile(
  file: string,
  args: string[],
  opts: { timeout?: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: opts.timeout ?? TRANSCRIBE_TIMEOUT_MS,
        maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message || String(err)).trim();
          reject(new Error(detail));
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

export function findBinaryOnPath(bin: string): string | null {
  if (!bin) return null;
  if (path.isAbsolute(bin)) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }
  const envPath = process.env.PATH || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of envPath.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${bin}${ext}`);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

/**
 * Quote-aware command line tokenizer (no shell evaluation, safe against injection).
 */
export function splitCommandTemplate(commandLine: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) args.push(cur);
  return args;
}

function extensionForMime(mimeType: string): string {
  const low = String(mimeType || '').toLowerCase();
  if (low.includes('wav')) return '.wav';
  if (low.includes('ogg')) return '.ogg';
  if (low.includes('mp4') || low.includes('m4a') || low.includes('aac')) return '.m4a';
  if (low.includes('mpeg') || low.includes('mp3')) return '.mp3';
  if (low.includes('flac')) return '.flac';
  return '.webm';
}

function findCachedGgmlModel(
  modelName: string,
  homeDir: string,
  existsSyncImpl: (p: string) => boolean,
  readdirSyncImpl: (p: string) => string[],
): string | null {
  const clean = modelName.trim();
  if (clean && existsSyncImpl(clean)) return clean;
  const dirs = [
    path.join(homeDir, '.cache', 'whisper'),
    path.join(homeDir, '.local', 'share', 'whisper'),
    path.join(homeDir, '.cache', 'whisper.cpp'),
    '/usr/share/whisper',
  ];
  const needle = clean.toLowerCase();
  for (const dir of dirs) {
    if (!existsSyncImpl(dir)) continue;
    try {
      const files = readdirSyncImpl(dir);
      const hit =
        files.find((f) => f.toLowerCase() === `ggml-${needle}.bin`) ||
        files.find((f) => f.toLowerCase().endsWith('.bin') && f.toLowerCase().includes(needle)) ||
        files.find((f) => f.toLowerCase().startsWith('ggml-') && f.toLowerCase().endsWith('.bin'));
      if (hit) return path.join(dir, hit);
    } catch {
      // ignore unreadable dirs
    }
  }
  return null;
}

function hasCachedOpenAiWhisperModel(
  modelName: string,
  homeDir: string,
  existsSyncImpl: (p: string) => boolean,
  readdirSyncImpl: (p: string) => string[],
): boolean {
  const cacheDir = path.join(homeDir, '.cache', 'whisper');
  if (!existsSyncImpl(cacheDir)) return false;
  try {
    const files = readdirSyncImpl(cacheDir);
    const needle = modelName.trim().toLowerCase();
    return files.some(
      (f) => f.toLowerCase().endsWith('.pt') && (f.toLowerCase() === `${needle}.pt` || f.toLowerCase().includes(needle)),
    );
  } catch {
    return false;
  }
}

export function detectLocalVoiceBackends(
  cfg: StoredVoiceConfig,
  deps: VoiceTranscribeDeps = {},
): LocalVoiceDetection {
  const which = deps.whichImpl ?? findBinaryOnPath;
  const backends: LocalVoiceDetection['backends'] = [];

  const safeLocalEndpoint = sanitizeHttpUrl(cfg.localEndpoint, '');
  if (safeLocalEndpoint) {
    backends.push({
      id: 'local_endpoint',
      label: `Local HTTP (${safeLocalEndpoint})`,
      path: safeLocalEndpoint,
    });
  }
  if (cfg.localCommand.trim()) {
    const argv = splitCommandTemplate(cfg.localCommand.trim());
    if (argv[0]) {
      backends.push({
        id: 'custom_command',
        label: `Custom CLI (${argv[0]})`,
        path: argv[0],
      });
    }
  }
  const whisperCli = which('whisper-cli');
  if (whisperCli) {
    backends.push({ id: 'whisper-cli', label: 'whisper-cli (whisper.cpp)', path: whisperCli });
  }
  const whisperBin = which('whisper');
  if (whisperBin) {
    backends.push({ id: 'whisper', label: 'whisper (Python CLI)', path: whisperBin });
  }
  const py3 = which('python3');
  if (py3) {
    backends.push({ id: 'faster-whisper', label: 'python3 (faster-whisper)', path: py3 });
  }

  return {
    available: backends.length > 0,
    backends,
    hint:
      backends.length > 0
        ? undefined
        : 'No local speech-to-text tool detected. Start a local OpenAI-compatible server (e.g. http://127.0.0.1:8000/v1/audio/transcriptions) or install whisper-cli / faster-whisper.',
  };
}

async function postOpenAiCompatibleTranscription(params: {
  endpoint: string;
  apiKey?: string;
  model: string;
  language: string;
  audioBuffer: Buffer;
  mimeType: string;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const ext = extensionForMime(params.mimeType);
  const form = new FormData();
  const blob = new Blob([new Uint8Array(params.audioBuffer)], {
    type: params.mimeType || 'audio/webm',
  });
  form.append('file', blob, `recording${ext}`);
  form.append('model', params.model);
  if (params.language && params.language !== 'auto') {
    form.append('language', params.language);
  }

  const headers: Record<string, string> = {};
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
  try {
    const resp = await params.fetchImpl(params.endpoint, {
      method: 'POST',
      headers,
      body: form,
      signal: controller.signal,
    });
    const rawBody = await resp.text();
    if (!resp.ok) {
      const safeSnippet = rawBody.slice(0, 240).replace(/\s+/g, ' ').trim();
      throw new Error(`HTTP ${resp.status}${safeSnippet ? `: ${safeSnippet}` : ''}`);
    }
    try {
      const parsed = JSON.parse(rawBody) as { text?: unknown };
      if (typeof parsed?.text === 'string') {
        return parsed.text.trim();
      }
    } catch {
      // plain-text transcription response
    }
    return rawBody.trim();
  } finally {
    clearTimeout(timer);
  }
}

export async function transcribeVoiceAudio(
  cfg: StoredVoiceConfig,
  req: VoiceTranscribeRequest,
  deps: VoiceTranscribeDeps = {},
): Promise<VoiceTranscribeResult> {
  const mode = normalizeMode(req?.mode ?? cfg.mode);
  const language = sanitizeVoiceLanguage(req?.language || cfg.language, 'auto');
  const safeLocalModel = sanitizeLocalModel(cfg.localModel, DEFAULT_VOICE_LOCAL_MODEL);
  const b64 = String(req?.audioBase64 || '').trim();
  if (!b64) {
    return { ok: false, error: 'Empty audio recording.' };
  }
  if (b64.length > MAX_VOICE_AUDIO_BASE64_CHARS) {
    return { ok: false, error: 'Audio recording exceeds the 25 MB limit.' };
  }

  const audioBuffer = Buffer.from(b64, 'base64');
  if (audioBuffer.length === 0) {
    return { ok: false, error: 'Empty audio recording.' };
  }
  if (audioBuffer.length > MAX_VOICE_AUDIO_BYTES) {
    return { ok: false, error: 'Audio recording exceeds the 25 MB limit.' };
  }

  const mimeType = String(req.mimeType || 'audio/webm').trim() || 'audio/webm';
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const execFileImpl = deps.execFileImpl ?? defaultExecFile;
  const which = deps.whichImpl ?? findBinaryOnPath;
  const existsSyncImpl = deps.existsSyncImpl ?? fs.existsSync;
  const readdirSyncImpl =
    deps.readdirSyncImpl ?? ((p: string) => fs.readdirSync(p));
  const homeDir = deps.homeDir ?? os.homedir();
  const tmpDir = deps.tmpDir ?? os.tmpdir();

  if (mode === 'api') {
    const endpoint = sanitizeHttpUrl(cfg.apiEndpoint, '');
    if (!endpoint) {
      return {
        ok: false,
        error: 'Invalid Cloud API transcription endpoint URL.',
      };
    }
    const apiKey = String(cfg.apiKey || '').trim();
    if (!apiKey && !isLoopbackUrl(endpoint)) {
      return {
        ok: false,
        error: 'Cloud API Key is not configured.',
        hint: 'Open Settings → Voice Dictation and enter your API Key.',
      };
    }
    try {
      const text = await postOpenAiCompatibleTranscription({
        endpoint,
        apiKey: apiKey || undefined,
        model: cfg.apiModel || DEFAULT_VOICE_API_MODEL,
        language,
        audioBuffer,
        mimeType,
        fetchImpl,
      });
      return { ok: true, text, engine: 'api' };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = apiKey ? rawMsg.split(apiKey).join('[REDACTED]') : rawMsg;
      return { ok: false, error: `Cloud transcription failed: ${safeMsg}`, engine: 'api' };
    }
  }

  if (mode === 'cli') {
    return {
      ok: false,
      error: 'CLI /voice mode runs directly inside the local terminal session instead of audio upload.',
      engine: 'cli',
    };
  }

  // mode === 'local'
  // 1. User-configured local OpenAI-compatible HTTP endpoint
  const localEndpoint = sanitizeHttpUrl(cfg.localEndpoint, '');
  if (localEndpoint) {
    try {
      const text = await postOpenAiCompatibleTranscription({
        endpoint: localEndpoint,
        model: cfg.localModel || DEFAULT_VOICE_LOCAL_MODEL,
        language,
        audioBuffer,
        mimeType,
        fetchImpl,
      });
      return { ok: true, text, engine: 'local_endpoint' };
    } catch (err) {
      return {
        ok: false,
        error: `Local transcription server failed: ${err instanceof Error ? err.message : String(err)}`,
        engine: 'local_endpoint',
      };
    }
  }

  // Write audio to a private temp file (0600) for local CLI invocation
  const workDir = fs.mkdtempSync(path.join(tmpDir, 'agentsec-voice-'));
  const ext = extensionForMime(mimeType);
  const audioFile = path.join(workDir, `input${ext}`);

  try {
    try {
      fs.chmodSync(workDir, 0o700);
    } catch {
      // ignore chmod errors on platforms without POSIX modes
    }
    fs.writeFileSync(audioFile, audioBuffer, { mode: 0o600 });
    try {
      fs.chmodSync(audioFile, 0o600);
    } catch {
      // ignore chmod errors on platforms without POSIX modes
    }

    // 2. User-configured custom local command template
    if (cfg.localCommand.trim()) {
      if (/\0/.test(cfg.localCommand)) {
        return { ok: false, error: 'Custom local transcription command contains invalid null bytes.' };
      }
      const rawTokens = splitCommandTemplate(cfg.localCommand.trim());
      if (rawTokens.length === 0) {
        return { ok: false, error: 'Custom local transcription command is empty.' };
      }
      const hasFilePlaceholder = rawTokens.some((tok) => tok.includes('{file}'));
      const resolvedTokens = rawTokens.map((tok) =>
        tok
          .replace(/\{file\}/g, () => audioFile)
          .replace(/\{model\}/g, () => safeLocalModel)
          .replace(/\{language\}/g, () => (language === 'auto' ? '' : language)),
      );
      if (!hasFilePlaceholder) {
        resolvedTokens.push(audioFile);
      }
      const [bin, ...args] = resolvedTokens;
      const { stdout } = await execFileImpl(bin, args, { timeout: TRANSCRIBE_TIMEOUT_MS });
      return { ok: true, text: stdout.trim(), engine: 'custom_command' };
    }

    // 3. Auto-detected `whisper-cli` (whisper.cpp) with a locally cached ggml model (no silent download)
    const whisperCli = which('whisper-cli');
    if (whisperCli) {
      const ggmlModel = findCachedGgmlModel(
        safeLocalModel,
        homeDir,
        existsSyncImpl,
        readdirSyncImpl,
      );
      if (ggmlModel) {
        let inputForWhisper = audioFile;
        if (ext !== '.wav') {
          const ffmpeg = which('ffmpeg');
          if (ffmpeg) {
            const wavPath = path.join(workDir, 'input.wav');
            await execFileImpl(
              ffmpeg,
              ['-y', '-i', audioFile, '-ar', '16000', '-ac', '1', wavPath],
              { timeout: 30_000 },
            );
            inputForWhisper = wavPath;
          }
        }
        const args = ['-m', ggmlModel, '-f', inputForWhisper, '--no-timestamps'];
        if (language && language !== 'auto') {
          args.push('-l', language);
        }
        const { stdout } = await execFileImpl(whisperCli, args, {
          timeout: TRANSCRIBE_TIMEOUT_MS,
        });
        return { ok: true, text: stdout.trim(), engine: 'whisper-cli' };
      }
    }

    // 4. Auto-detected `whisper` CLI with locally cached .pt weights (never triggers silent download)
    const whisperBin = which('whisper');
    if (
      whisperBin &&
      hasCachedOpenAiWhisperModel(
        safeLocalModel,
        homeDir,
        existsSyncImpl,
        readdirSyncImpl,
      )
    ) {
      const args = [
        audioFile,
        '--model',
        safeLocalModel,
        '--output_format',
        'txt',
        '--output_dir',
        workDir,
      ];
      if (language && language !== 'auto') {
        args.push('--language', language);
      }
      await execFileImpl(whisperBin, args, { timeout: TRANSCRIBE_TIMEOUT_MS });
      const txtPath = path.join(workDir, 'input.txt');
      const text = existsSyncImpl(txtPath) ? fs.readFileSync(txtPath, 'utf8').trim() : '';
      return { ok: true, text, engine: 'whisper' };
    }

    // 5. Auto-detected `python3` with locally cached `faster_whisper` (`local_files_only=True`)
    const py3 = which('python3');
    if (py3) {
      const pyScript = [
        'import sys',
        'from faster_whisper import WhisperModel',
        'model = WhisperModel(sys.argv[1], device="auto", compute_type="int8", local_files_only=True)',
        'lang = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] and sys.argv[3] != "auto" else None',
        'segs, _ = model.transcribe(sys.argv[2], language=lang)',
        'print(" ".join(s.text.strip() for s in segs if s.text.strip()))',
      ].join('; ');
      try {
        const { stdout } = await execFileImpl(
          py3,
          ['-c', pyScript, safeLocalModel, audioFile, language],
          { timeout: TRANSCRIBE_TIMEOUT_MS },
        );
        return { ok: true, text: stdout.trim(), engine: 'faster-whisper' };
      } catch {
        // Fall through to actionable setup message (do not silently download models)
      }
    }

    return {
      ok: false,
      error: `No ready local speech model found for "${safeLocalModel}".`,
      hint: 'Install whisper-cli or faster-whisper with a local model, point Local Endpoint to a local Whisper server (e.g. http://127.0.0.1:8000/v1/audio/transcriptions), or switch to Cloud API Key / CLI /voice mode in Settings.',
      engine: 'local',
    };
  } catch (err) {
    return {
      ok: false,
      error: `Local transcription failed: ${err instanceof Error ? err.message : String(err)}`,
      engine: 'local',
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}
