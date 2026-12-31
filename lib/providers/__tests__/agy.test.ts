import { describe, it, expect } from 'vitest';
import {
  AGY_INSTALL_HINT,
  AGY_LOGIN_HINT,
  agyAvailabilityFrom,
  classifyAgyFailure,
  createAgyProvider,
  type RunResult,
} from '@/lib/providers/agy';
import { resolveSpawnCommand, type RunCliOptions } from '@/lib/providers/cli-runner';
import { getProvider } from '@/lib/providers';
import { defaultSettings } from '@/lib/schema';

const ok = (stdout: string): RunResult => ({
  code: 0,
  stdout,
  stderr: '',
  timedOut: false,
  spawnFailed: false,
});

describe('resolveSpawnCommand', () => {
  it('uses a shell and quotes paths with spaces on Windows by default', () => {
    expect(resolveSpawnCommand('C:\\Program Files\\claude.cmd', undefined, 'win32')).toEqual({
      command: '"C:\\Program Files\\claude.cmd"',
      shell: true,
    });
  });

  it('skips the shell and leaves paths unquoted when shell is disabled on Windows', () => {
    expect(resolveSpawnCommand('C:\\Program Files\\agy.exe', { shell: false }, 'win32')).toEqual({
      command: 'C:\\Program Files\\agy.exe',
      shell: false,
    });
  });

  it('never enables a shell by default on macOS or Linux', () => {
    expect(resolveSpawnCommand('/opt/my tools/agy', undefined, 'darwin')).toEqual({
      command: '/opt/my tools/agy',
      shell: false,
    });
    expect(resolveSpawnCommand('/opt/my tools/agy', undefined, 'linux')).toEqual({
      command: '/opt/my tools/agy',
      shell: false,
    });
  });
});

describe('agyAvailabilityFrom', () => {
  it('points to installation when the binary does not run', () => {
    const missing = { ...ok(''), code: 1, stderr: "'agy' is not recognized" };
    expect(agyAvailabilityFrom(missing, null)).toEqual({
      available: false,
      detail: AGY_INSTALL_HINT,
    });
  });

  it('does not pass setup on a version check alone when logged out', () => {
    const report = agyAvailabilityFrom(ok('1.6.5'), ok('Not logged in. Please run agy login'));
    expect(report).toEqual({ available: false, detail: AGY_LOGIN_HINT });
  });

  it('treats a non-zero auth failure as a missing login', () => {
    const ping = { ...ok(''), code: 1, stderr: 'Failed to authenticate' };
    expect(agyAvailabilityFrom(ok('1.6.5'), ping).detail).toBe(AGY_LOGIN_HINT);
  });

  it('rejects an empty stdout response on zero exit', () => {
    const report = agyAvailabilityFrom(ok('1.6.5'), ok('   \n'));
    expect(report.available).toBe(false);
    expect(report.detail).toContain('agy 1.6.5');
  });

  it('treats empty stdout with an auth stderr message as a missing login', () => {
    const ping = { ...ok(''), stderr: 'Unauthenticated: please sign in' };
    expect(agyAvailabilityFrom(ok('1.6.5'), ping)).toEqual({
      available: false,
      detail: AGY_LOGIN_HINT,
    });
  });

  it('passes when the prompt answers', () => {
    const report = agyAvailabilityFrom(ok('1.6.5'), ok('OK'));
    expect(report.available).toBe(true);
    expect(report.detail).toContain('agy 1.6.5');
  });
});

describe('agy provider', () => {
  it('skips the prompt when the binary is missing', async () => {
    const calls: Array<{ args: string[]; options?: RunCliOptions }> = [];
    const provider = createAgyProvider({
      binary: 'agy',
      runner: async (_binary, args, _input, _timeoutMs, options) => {
        calls.push({ args, options });
        return { ...ok(''), spawnFailed: true };
      },
    });
    expect((await provider.isAvailable()).available).toBe(false);
    expect(calls).toEqual([{ args: ['--version'], options: { shell: false } }]);
  });

  it('pipes the availability ping via stdin without a shell', async () => {
    const calls: Array<{ args: string[]; input: string; options?: RunCliOptions }> = [];
    const provider = createAgyProvider({
      binary: 'agy',
      model: 'gemini-helium-high',
      effort: 'high',
      runner: async (_binary, args, input, _timeoutMs, options) => {
        calls.push({ args, input, options });
        return args[0] === '--version' ? ok('1.6.5') : ok('OK');
      },
    });

    const report = await provider.isAvailable();
    expect(report.available).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].input).toBe('Reply with OK.');
    expect(calls[1].options).toEqual({ shell: false });
    expect(calls[1].args.some((arg) => arg.startsWith('-p'))).toBe(false);
  });

  it('passes flags in args and sends the prompt via stdin without a shell', async () => {
    const recorded: Array<{
      binary: string;
      args: string[];
      input: string;
      options?: RunCliOptions;
    }> = [];
    const provider = createAgyProvider({
      binary: '/usr/local/bin/agy',
      model: 'gemini-helium-high',
      effort: 'high',
      runner: async (binary, args, input, _timeoutMs, options) => {
        recorded.push({ binary, args, input, options });
        return ok('{"ok":true}');
      },
    });

    const prompt = 'Generate ideas & headlines | CTA\nInclude "Sign in" copy & %PATH%';
    const result = await provider.complete({
      prompt,
      schemaName: 'ideaBatchResponse',
    });

    expect(result).toEqual({ ok: true, raw: '{"ok":true}' });
    expect(recorded).toHaveLength(1);
    expect(recorded[0].binary).toBe('/usr/local/bin/agy');
    expect(recorded[0].args).toEqual([
      '--output-format',
      'text',
      '--disable-slash-commands',
      '--model',
      'gemini-helium-high',
      '--effort',
      'high',
    ]);
    expect(recorded[0].input).toBe(prompt);
    expect(recorded[0].options).toEqual({ shell: false });
  });

  it('does not treat successful output containing auth phrases as a login failure', async () => {
    const provider = createAgyProvider({
      binary: 'agy',
      runner: async () =>
        ok('{"cta":"Sign in to claim your discount","note":"Even if not logged in"}'),
    });

    const result = await provider.complete({
      prompt: 'Write ad copy',
      schemaName: 'ideaBatchResponse',
    });

    expect(result).toEqual({
      ok: true,
      raw: '{"cta":"Sign in to claim your discount","note":"Even if not logged in"}',
    });
  });

  it('classifies auth errors when the command exits non-zero', async () => {
    const provider = createAgyProvider({
      binary: 'agy',
      runner: async () => ({ ...ok('Please sign in first'), code: 1 }),
    });

    const result = await provider.complete({
      prompt: 'Write ad copy',
      schemaName: 'ideaBatchResponse',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('auth');
  });

  it('treats empty stdout on zero exit as an error', async () => {
    const provider = createAgyProvider({
      binary: 'agy',
      runner: async () => ok('   \n\t  '),
    });

    const result = await provider.complete({
      prompt: 'Write ad copy',
      schemaName: 'ideaBatchResponse',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('transport');
  });

  it('surfaces stderr classification when stdout is empty on zero exit', async () => {
    const provider = createAgyProvider({
      binary: 'agy',
      runner: async () => ({ ...ok(''), stderr: 'Session expired. Please run agy login' }),
    });

    const result = await provider.complete({
      prompt: 'Write ad copy',
      schemaName: 'ideaBatchResponse',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('auth');
  });

  it('refuses an empty prompt without spawning agy', async () => {
    let called = false;
    const provider = createAgyProvider({
      binary: 'agy',
      runner: async () => {
        called = true;
        return ok('should not run');
      },
    });

    const result = await provider.complete({
      prompt: '   \n ',
      schemaName: 'ideaBatchResponse',
    });

    expect(called).toBe(false);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('transport');
  });

  it('returns timeout error when the process times out', async () => {
    const provider = createAgyProvider({
      binary: 'agy',
      runner: async () => ({ ...ok(''), timedOut: true }),
    });
    const result = await provider.complete({ prompt: 'hi', schemaName: 'ideaBatchResponse' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('timeout');
  });

  it('is selected by getProvider when providerId is agy', () => {
    const provider = getProvider({ ...defaultSettings, providerId: 'agy', agyBinary: 'agy' });
    expect(provider.id).toBe('agy');
  });
});

describe('classifyAgyFailure', () => {
  it('reads the message from stderr when present', () => {
    expect(classifyAgyFailure('boom on stderr', 'ignored stdout').message).toBe('boom on stderr');
  });

  it('classifies a sign in or login error as auth', () => {
    expect(classifyAgyFailure('Please run agy login first', '').code).toBe('auth');
    expect(classifyAgyFailure('', 'Unauthenticated: sign in required').code).toBe('auth');
  });

  it('treats anything else as transport', () => {
    expect(classifyAgyFailure('segfault', '').code).toBe('transport');
  });
});
