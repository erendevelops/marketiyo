import { spawn } from 'node:child_process';

export type RunResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnFailed: boolean;
};

export type RunCliOptions = {
  shell?: boolean;
};

export type CliRunner = (
  binary: string,
  args: string[],
  input: string,
  timeoutMs: number,
  options?: RunCliOptions,
) => Promise<RunResult>;

export function resolveSpawnCommand(
  binary: string,
  options?: RunCliOptions,
  platform: NodeJS.Platform = process.platform,
): { command: string; shell: boolean } {
  const shell = options?.shell ?? platform === 'win32';
  // Windows needs the shell to find *.cmd shims, and the shell splits unquoted paths on spaces.
  const command =
    shell && platform === 'win32' && binary.includes(' ') && !binary.startsWith('"')
      ? `"${binary}"`
      : binary;
  return { command, shell };
}

/**
 * On Windows the child is cmd.exe, and killing it leaves the real CLI
 * process running. taskkill /T takes the whole tree down with it.
 */
export function killTree(
  pid: number | undefined,
  fallback: () => void,
  platform: NodeJS.Platform = process.platform,
  spawnFn: typeof spawn = spawn,
): void {
  if (platform !== 'win32' || pid === undefined) {
    fallback();
    return;
  }
  const killer = spawnFn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  killer.on('error', fallback);
}

export function runCli(
  binary: string,
  args: string[],
  input: string,
  timeoutMs: number,
  options?: RunCliOptions,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const { command, shell } = resolveSpawnCommand(binary, options);
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, () => child.kill());
      // The orphaned grandchild can hold the pipes open, so 'close' may never
      // come. Settle now instead of waiting for it.
      finish({ code: null, stdout, stderr, timedOut, spawnFailed: false });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    child.on('error', (error) => {
      finish({
        code: null,
        stdout,
        stderr: `${stderr}${error.message}`,
        timedOut,
        spawnFailed: true,
      });
    });
    child.on('close', (code) => {
      finish({ code, stdout, stderr, timedOut, spawnFailed: false });
    });

    child.stdin.on('error', () => undefined);
    if (input.length > 0) child.stdin.write(input);
    child.stdin.end();
  });
}
