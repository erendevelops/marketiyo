import { describe, it, expect } from 'vitest';
import {
  AGY_INSTALL_HINT,
  AGY_LOGIN_HINT,
  agyAvailabilityFrom,
  classifyAgyFailure,
  createAgyProvider,
  type RunResult,
} from '@/lib/providers/agy';
import { getProvider } from '@/lib/providers';
import { defaultSettings } from '@/lib/schema';

const ok = (stdout: string): RunResult => ({
  code: 0,
  stdout,
  stderr: '',
  timedOut: false,
  spawnFailed: false,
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
    const report = agyAvailabilityFrom(ok('1.6.4'), ok('Not logged in. Please run agy login'));
    expect(report).toEqual({ available: false, detail: AGY_LOGIN_HINT });
  });

  it('treats a non-zero auth failure as a missing login', () => {
    const ping = { ...ok(''), code: 1, stderr: 'Failed to authenticate' };
    expect(agyAvailabilityFrom(ok('1.6.4'), ping).detail).toBe(AGY_LOGIN_HINT);
  });

  it('passes when the prompt answers', () => {
    const report = agyAvailabilityFrom(ok('1.6.4'), ok('OK'));
    expect(report.available).toBe(true);
    expect(report.detail).toContain('agy 1.6.4');
  });
});

describe('agy provider', () => {
  it('skips the prompt when the binary is missing', async () => {
    const calls: string[][] = [];
    const provider = createAgyProvider({
      binary: 'agy',
      runner: async (_binary, args) => {
        calls.push(args);
        return { ...ok(''), spawnFailed: true };
      },
    });
    expect((await provider.isAvailable()).available).toBe(false);
    expect(calls).toEqual([['--version']]);
  });

  it('passes --output-format, --model, and --effort before -p=<prompt>', async () => {
    const recorded: Array<{ binary: string; args: string[]; input: string }> = [];
    const provider = createAgyProvider({
      binary: '/usr/local/bin/agy',
      model: 'gemini-helium-high',
      effort: 'high',
      runner: async (binary, args, input) => {
        recorded.push({ binary, args, input });
        return ok('{"ok":true}');
      },
    });

    const result = await provider.complete({
      prompt: 'Generate ideas JSON',
      schemaName: 'ideaBatchResponse',
    });

    expect(result).toEqual({ ok: true, raw: '{"ok":true}' });
    expect(recorded).toHaveLength(1);
    expect(recorded[0].binary).toBe('/usr/local/bin/agy');
    const args = recorded[0].args;
    const pIndex = args.indexOf('-p=Generate ideas JSON');
    expect(pIndex).toBeGreaterThan(-1);
    expect(args.indexOf('--output-format')).toBeLessThan(pIndex);
    expect(args.indexOf('--model')).toBeLessThan(pIndex);
    expect(args[args.indexOf('--model') + 1]).toBe('gemini-helium-high');
    expect(args.indexOf('--effort')).toBeLessThan(pIndex);
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
    expect(args).toContain('--disable-slash-commands');
    expect(recorded[0].input).toBe('');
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
