import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Needed for .cmd shims on Windows. */
  shell?: boolean;
}

export type ExecFn = (cmd: string, args: string[], opts: ExecOptions) => Promise<ExecResult>;

/** Absolute path to taskkill, so the kill never depends on a writable PATH entry (SonarQube typescript:S4036). */
export function taskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.windir ?? "C:\\Windows";
  return path.win32.join(root, "System32", "taskkill.exe");
}

/**
 * Kill a whole process tree. Windows: taskkill /T /F. Elsewhere the child leads its own process group
 * (spawned detached), so the group is killed; falls back to the pid alone.
 */
export function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync(taskkillPath(), ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 15_000 });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
      return;
    } catch {
      // no such group/process: try the next form, or it is already gone
    }
  }
}

/**
 * After a kill (or after the child exits), stop waiting for stdio to close: a grandchild that inherited
 * the pipes would otherwise keep `close` from ever firing (the 10-hour hang, 2026-12-22).
 */
export const STDIO_GRACE_MS = 2_000;

const abortScope = new AsyncLocalStorage<AbortSignal>();

/**
 * Run `fn` so that every `exec` it starts (directly or deep inside the engine) is tied to `signal`:
 * on abort, running process trees are killed and new ones are refused. Used for the shift deadline.
 */
export function runWithAbort<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return abortScope.run(signal, fn);
}

/**
 * Run a command to completion with a hard timeout. On expiry our own timer kills the whole process tree
 * and the promise resolves within STDIO_GRACE_MS, whatever the tree does. Never throws on a non-zero exit.
 */
export const exec: ExecFn = (cmd, args, opts) =>
  new Promise((resolve) => {
    const signal = abortScope.getStore();
    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "aborted: not started", timedOut: true });
      return;
    }
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      shell: opts.shell ?? false,
      windowsHide: true,
      // Own process group on POSIX, so the tree can be killed as one.
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const onAbort = () => hardKill();
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null, extra = "") => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ code, stdout, stderr: stderr + extra, timedOut });
    };
    const abandonStdio = (code: number | null) => {
      grace ??= setTimeout(() => {
        killTree(child.pid); // POSIX: leftover group members; Windows: no-op once the root is gone
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, STDIO_GRACE_MS);
    };
    function hardKill(): void {
      if (settled) return;
      timedOut = true;
      killTree(child.pid);
      abandonStdio(child.exitCode);
    }
    const timer = setTimeout(hardKill, opts.timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => finish(null, `spawn error: ${err.message}`));
    child.on("exit", (code) => abandonStdio(code));
    child.on("close", (code) => finish(timedOut ? null : code));
  });
