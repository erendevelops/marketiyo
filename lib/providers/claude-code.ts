import { runCli, type CliRunner, type RunResult } from './cli-runner';
import type {
  AvailabilityReport,
  CompletionResult,
  GenerateRequest,
  Provider,
  ProviderError,
} from './types';

export { killTree, type RunResult } from './cli-runner';

type Options = { binary: string };


/**
 * The CLI prints some failures to stdout rather than stderr, so both streams
 * are considered before deciding what went wrong.
 */
export function classifyCliFailure(stderr: string, stdout: string): ProviderError {
  const message =
    stderr.trim() || stdout.trim() || 'Claude Code beklenmeyen bir hata döndürdü.';
  const isAuth = /login|log in|authenticate|auth|unauthori|oauth|session expired/i.test(message);
  return { code: isAuth ? 'auth' : 'transport', message };
}

export const CLAUDE_INSTALL_HINT =
  'Claude Code kurulu değil veya bu uygulamayı başlatan terminal onu göremiyor. Kurduktan sonra yeni bir terminal açıp uygulamayı yeniden başlat ya da aşağıya claude dosyasının tam yolunu yaz.';

export const CLAUDE_LOGIN_HINT =
  'Claude Code kurulu ama giriş yapılmamış. Bir terminalde "claude" komutunu çalıştırıp Pro veya Max hesabınla giriş yap, sonra tekrar sına.';

/**
 * `--version` succeeds without a login, so it only proves the binary exists.
 * The login is only proven by a real, tiny prompt.
 */
export function availabilityFrom(version: RunResult, ping: RunResult | null): AvailabilityReport {
  if (version.spawnFailed || version.code !== 0) {
    return { available: false, detail: CLAUDE_INSTALL_HINT };
  }
  const versionText = version.stdout.trim();
  if (!ping) return { available: false, detail: CLAUDE_INSTALL_HINT };
  if (ping.timedOut) {
    return {
      available: false,
      detail: `${versionText} bulundu ama yanıt vermedi. Terminalde "claude" komutunu bir kez çalıştırıp açılış sorularını tamamla.`,
    };
  }

  const loggedOut = /failed to authenticate|session expired|please run .login|not logged in|invalid api key/i;
  if (ping.code !== 0 || loggedOut.test(ping.stdout)) {
    const failure = classifyCliFailure(ping.stderr, ping.stdout);
    if (failure.code === 'auth' || loggedOut.test(ping.stdout)) {
      return { available: false, detail: CLAUDE_LOGIN_HINT };
    }
    return { available: false, detail: `${versionText}: ${failure.message}` };
  }
  return { available: true, detail: `${versionText}, giriş yapılmış` };
}

export function createClaudeCodeProvider({
  binary,
  runner = runCli,
}: Options & { runner?: CliRunner }): Provider {
  return {
    id: 'claude-code',

    async isAvailable() {
      const version = await runner(binary, ['--version'], '', 15_000);
      if (version.spawnFailed || version.code !== 0) return availabilityFrom(version, null);
      // Costs a few tokens of the user's plan, but catches a missing login at setup
      // instead of on the first generation.
      const ping = await runner(binary, ['-p', '--output-format', 'text'], 'Reply with OK.', 90_000);
      return availabilityFrom(version, ping);
    },

    async complete(req: GenerateRequest): Promise<CompletionResult> {
      const result = await runner(
        binary,
        ['-p', '--output-format', 'text'],
        req.prompt,
        req.timeoutMs ?? 180_000,
      );

      if (result.timedOut) {
        return { ok: false, error: { code: 'timeout', message: 'Claude Code zaman aşımına uğradı.' } };
      }
      if (result.spawnFailed) {
        return {
          ok: false,
          error: { code: 'not-available', message: `Claude Code başlatılamadı: ${result.stderr}` },
        };
      }
      if (result.code !== 0) {
        return { ok: false, error: classifyCliFailure(result.stderr, result.stdout) };
      }

      // A zero exit with an authentication notice and no usable output is still a failure.
      if (/failed to authenticate|session expired|please run .login/i.test(result.stdout)) {
        return { ok: false, error: classifyCliFailure('', result.stdout) };
      }

      return { ok: true, raw: result.stdout };
    },
  };
}
