import { runCli, type CliRunner, type RunResult } from './cli-runner';
import type {
  AvailabilityReport,
  CompletionResult,
  GenerateRequest,
  Provider,
  ProviderError,
} from './types';

export { killTree, type RunResult } from './cli-runner';

type Options = {
  binary: string;
  model?: string;
  effort?: string;
};

const LOGGED_OUT_PATTERN =
  /failed to authenticate|session expired|please run .*login|not logged in|unauthenticated|sign in|invalid api key/i;

/**
 * The CLI prints some failures to stdout rather than stderr, so both streams
 * are considered before deciding what went wrong.
 */
export function classifyAgyFailure(stderr: string, stdout: string): ProviderError {
  const message =
    stderr.trim() || stdout.trim() || 'Antigravity CLI (agy) beklenmeyen bir hata döndürdü.';
  const isAuth =
    /login|log in|sign in|authenticate|auth|unauthori|unauthenticated|oauth|session expired/i.test(
      message,
    );
  return { code: isAuth ? 'auth' : 'transport', message };
}

export const AGY_INSTALL_HINT =
  'Antigravity CLI (agy) kurulu değil veya bu uygulamayı başlatan terminal onu göremiyor. Kurduktan sonra yeni bir terminal açıp uygulamayı yeniden başlat ya da aşağıya agy dosyasının tam yolunu yaz.';

export const AGY_LOGIN_HINT =
  'Antigravity CLI (agy) kurulu ama giriş yapılmamış. Bir terminalde "agy login" komutunu çalıştırıp hesabınla giriş yap, sonra tekrar sına.';

/**
 * `--version` succeeds without a login, so it only proves the binary exists.
 * The login is only proven by a real, tiny prompt.
 */
export function agyAvailabilityFrom(
  version: RunResult,
  ping: RunResult | null,
): AvailabilityReport {
  if (version.spawnFailed || version.code !== 0) {
    return { available: false, detail: AGY_INSTALL_HINT };
  }
  const versionText = version.stdout.trim();
  const label = versionText ? `agy ${versionText}` : 'agy';
  if (!ping) return { available: false, detail: AGY_INSTALL_HINT };
  if (ping.timedOut) {
    return {
      available: false,
      detail: `${label} bulundu ama yanıt vermedi. Terminalde "agy" komutunu bir kez çalıştırıp açılış adımlarını tamamla.`,
    };
  }

  if (ping.code !== 0 || LOGGED_OUT_PATTERN.test(ping.stdout)) {
    const failure = classifyAgyFailure(ping.stderr, ping.stdout);
    if (failure.code === 'auth' || LOGGED_OUT_PATTERN.test(ping.stdout)) {
      return { available: false, detail: AGY_LOGIN_HINT };
    }
    return { available: false, detail: `${label}: ${failure.message}` };
  }
  if (ping.stdout.trim().length === 0) {
    const stderrText = ping.stderr.trim();
    if (stderrText) {
      const failure = classifyAgyFailure(stderrText, '');
      if (failure.code === 'auth') {
        return { available: false, detail: AGY_LOGIN_HINT };
      }
      return { available: false, detail: `${label}: ${failure.message}` };
    }
    return {
      available: false,
      detail: `${label} yanıt vermedi (boş çıktı). agy sürümünü güncelle (1.1.1+) veya terminalde "agy" çalıştırıp oturumunu kontrol et.`,
    };
  }
  return { available: true, detail: `${label}, giriş yapılmış` };
}

/**
 * Drives the locally installed Antigravity CLI (`agy`) in headless print mode
 * by piping the prompt over stdin without a shell. Uses the user's existing
 * Antigravity login, so no API key is involved.
 */
export function createAgyProvider({
  binary,
  model,
  effort,
  runner = runCli,
}: Options & { runner?: CliRunner }): Provider {
  function buildPrintArgs(): string[] {
    const args = ['--output-format', 'text', '--disable-slash-commands'];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    return args;
  }

  return {
    id: 'agy',

    async isAvailable() {
      const version = await runner(binary, ['--version'], '', 15_000, { shell: false });
      if (version.spawnFailed || version.code !== 0) return agyAvailabilityFrom(version, null);
      const ping = await runner(binary, buildPrintArgs(), 'Reply with OK.', 90_000, {
        shell: false,
      });
      return agyAvailabilityFrom(version, ping);
    },

    async complete(req: GenerateRequest): Promise<CompletionResult> {
      // Piping an empty stdin without `-p` drops agy into its interactive TUI.
      if (req.prompt.trim().length === 0) {
        return {
          ok: false,
          error: {
            code: 'transport',
            message: 'Antigravity CLI (agy) için boş istem gönderilemez.',
          },
        };
      }

      const result = await runner(binary, buildPrintArgs(), req.prompt, req.timeoutMs ?? 180_000, {
        shell: false,
      });

      if (result.timedOut) {
        return {
          ok: false,
          error: { code: 'timeout', message: 'Antigravity CLI (agy) zaman aşımına uğradı.' },
        };
      }
      if (result.spawnFailed) {
        return {
          ok: false,
          error: {
            code: 'not-available',
            message: `Antigravity CLI (agy) başlatılamadı: ${result.stderr}`,
          },
        };
      }
      if (result.code !== 0) {
        return { ok: false, error: classifyAgyFailure(result.stderr, result.stdout) };
      }

      if (result.stdout.trim().length === 0) {
        if (result.stderr.trim().length > 0) {
          return { ok: false, error: classifyAgyFailure(result.stderr, '') };
        }
        return {
          ok: false,
          error: {
            code: 'transport',
            message:
              'Antigravity CLI (agy) boş yanıt döndürdü. agy sürümünü güncelle (1.1.1+) veya terminalde oturumunu ve kotanı kontrol et.',
          },
        };
      }

      return { ok: true, raw: result.stdout };
    },
  };
}
