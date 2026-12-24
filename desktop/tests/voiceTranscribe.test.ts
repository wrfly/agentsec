import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultVoiceConfig,
  detectLocalVoiceBackends,
  maskSecretKey,
  splitCommandTemplate,
  transcribeVoiceAudio,
  VoiceConfigStore,
} from '../electron/voiceTranscribe';

describe('Electron VoiceConfigStore & transcribeVoiceAudio', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentsec-voice-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('defaults to enabled=false and stores API keys with 0600 permissions while exposing only masked keys', () => {
    const cfgPath = path.join(tmpDir, 'desktop-voice.json');
    const store = new VoiceConfigStore(cfgPath);

    const initial = store.getPublic();
    expect(initial.enabled).toBe(false);
    expect(initial.mode).toBe('local');
    expect(initial.hasApiKey).toBe(false);
    expect(initial.apiKeyMask).toBe('');

    const saved = store.save({
      enabled: true,
      mode: 'api',
      apiEndpoint: 'https://api.openai.com/v1/audio/transcriptions',
      apiModel: 'gpt-4o-mini-transcribe',
      apiKey: 'sk-proj-supersecret9876',
    });

    expect(saved.enabled).toBe(true);
    expect(saved.mode).toBe('api');
    expect(saved.hasApiKey).toBe(true);
    expect(saved.apiKeyMask).toBe('sk-••••9876');
    expect(JSON.stringify(saved)).not.toContain('supersecret');

    // Verify 0600 POSIX file mode on Linux/macOS
    if (process.platform !== 'win32') {
      const stat = fs.statSync(cfgPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    // Updating another field without apiKey preserves existing secret
    const updated = store.save({ language: 'zh' });
    expect(updated.language).toBe('zh');
    expect(updated.hasApiKey).toBe(true);
    expect(updated.apiKeyMask).toBe('sk-••••9876');

    // Clearing apiKey with empty string removes stored secret
    const cleared = store.save({ apiKey: '' });
    expect(cleared.hasApiKey).toBe(false);
    expect(cleared.apiKeyMask).toBe('');
    expect(maskSecretKey('short')).toBe('••••');
  });

  it('transcribes audio in Cloud API mode via multipart POST and redacts API key from errors', async () => {
    const cfg = {
      ...createDefaultVoiceConfig(),
      enabled: true,
      mode: 'api' as const,
      language: 'zh',
      apiEndpoint: 'https://api.example.com/v1/audio/transcriptions',
      apiModel: 'whisper-1',
      apiKey: 'sk-secret-value-1234',
    };

    let capturedUrl = '';
    let capturedAuth = '';
    let capturedModel = '';
    let capturedLang = '';

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAuth = headers.Authorization || '';
      const body = init?.body as FormData;
      capturedModel = String(body.get('model') || '');
      capturedLang = String(body.get('language') || '');
      return new Response(JSON.stringify({ text: '你好世界' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const okRes = await transcribeVoiceAudio(
      cfg,
      {
        audioBase64: Buffer.from('fake-webm-bytes').toString('base64'),
        mimeType: 'audio/webm',
      },
      { fetchImpl: mockFetch },
    );

    expect(okRes).toEqual({ ok: true, text: '你好世界', engine: 'api' });
    expect(capturedUrl).toBe('https://api.example.com/v1/audio/transcriptions');
    expect(capturedAuth).toBe('Bearer sk-secret-value-1234');
    expect(capturedModel).toBe('whisper-1');
    expect(capturedLang).toBe('zh');

    // Failure redacts API key if echoed in upstream error message
    const failFetch = vi.fn(async () => {
      return new Response('invalid key sk-secret-value-1234', { status: 401 });
    }) as unknown as typeof fetch;

    const failRes = await transcribeVoiceAudio(
      cfg,
      {
        audioBase64: Buffer.from('fake-webm-bytes').toString('base64'),
        mimeType: 'audio/webm',
      },
      { fetchImpl: failFetch },
    );

    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('[REDACTED]');
    expect(failRes.error).not.toContain('sk-secret-value-1234');
  });

  it('supports local HTTP endpoint, custom local command template, and returns actionable hint without downloading when absent', async () => {
    // 1. Local OpenAI-compatible HTTP endpoint
    const localHttpCfg = {
      ...createDefaultVoiceConfig(),
      enabled: true,
      mode: 'local' as const,
      localModel: 'small',
      localEndpoint: 'http://127.0.0.1:8000/v1/audio/transcriptions',
    };
    const localFetch = vi.fn(async () =>
      new Response(JSON.stringify({ text: 'local server transcript' }), { status: 200 }),
    ) as unknown as typeof fetch;

    const httpRes = await transcribeVoiceAudio(
      localHttpCfg,
      { audioBase64: Buffer.from('audio').toString('base64'), mimeType: 'audio/wav' },
      { fetchImpl: localFetch },
    );
    expect(httpRes).toEqual({
      ok: true,
      text: 'local server transcript',
      engine: 'local_endpoint',
    });

    // 2. Custom local CLI command with `{file}` and `{model}` substitution
    let invokedBin = '';
    let invokedArgs: string[] = [];
    let tempFileExistedDuringRun = false;
    const customCmdCfg = {
      ...createDefaultVoiceConfig(),
      enabled: true,
      mode: 'local' as const,
      localModel: 'base',
      localCommand: 'my-whisper --model {model} -f "{file}"',
    };

    const cmdRes = await transcribeVoiceAudio(
      customCmdCfg,
      { audioBase64: Buffer.from('wav-data').toString('base64'), mimeType: 'audio/wav' },
      {
        tmpDir,
        execFileImpl: async (file, args) => {
          invokedBin = file;
          invokedArgs = args;
          tempFileExistedDuringRun = fs.existsSync(args[args.length - 1]);
          return { stdout: 'custom cli transcript\n', stderr: '' };
        },
      },
    );
    expect(cmdRes).toEqual({
      ok: true,
      text: 'custom cli transcript',
      engine: 'custom_command',
    });
    expect(invokedBin).toBe('my-whisper');
    expect(invokedArgs.slice(0, 3)).toEqual(['--model', 'base', '-f']);
    expect(tempFileExistedDuringRun).toBe(true);
    // Temp file cleaned up after run
    expect(fs.existsSync(invokedArgs[invokedArgs.length - 1])).toBe(false);

    // 3. No local backend available -> actionable error & hint, never downloads anything
    const missingRes = await transcribeVoiceAudio(
      { ...createDefaultVoiceConfig(), enabled: true, mode: 'local' },
      { audioBase64: Buffer.from('audio').toString('base64'), mimeType: 'audio/webm' },
      {
        tmpDir,
        whichImpl: () => null,
      },
    );
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error).toMatch(/No ready local speech model/i);
    expect(missingRes.hint).toMatch(/whisper-cli|faster-whisper|Cloud API/i);

    // Detection helper reports configured endpoint & binaries
    const det = detectLocalVoiceBackends(localHttpCfg, {
      whichImpl: (bin) => (bin === 'whisper-cli' ? '/usr/local/bin/whisper-cli' : null),
    });
    expect(det.available).toBe(true);
    expect(det.backends.map((b) => b.id)).toEqual(['local_endpoint', 'whisper-cli']);
    expect(splitCommandTemplate('whisper-cli -m "/my path/ggml.bin" -f {file}')).toEqual([
      'whisper-cli',
      '-m',
      '/my path/ggml.bin',
      '-f',
      '{file}',
    ]);
  });
});
