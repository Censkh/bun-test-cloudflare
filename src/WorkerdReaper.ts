import childProcess from "node:child_process";
import crypto from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Stops this process's workerd runtimes, and removes its temporary directories, when the process ends
 * without doing so: Bun ends a `--parallel` test worker without running its exit hooks once its last file is done, an
 * interrupted run is killed, and a runtime kept for a later test file (files sharing one global)
 * is otherwise only stopped by an exit hook. Each workerd's pid is listed, until it exits, in a
 * file of this global's (an isolated test file has a global of its own), and each temporary
 * directory's name in another. One detached watchdog per process polls the process and, once it has
 * gone, stops every runtime still listed, then removes the directories.
 * Bun kills an isolated file's child processes when the file ends, the watchdog among them, so
 * each watchdog that starts first clears what a process that has gone left listed.
 */

const reaperDirectory = path.join(os.tmpdir(), "bun-test-cloudflare-reaper");
const watchdogFile = (pid: number) => path.join(reaperDirectory, `${pid}.watchdog`);
const pidFile = path.join(reaperDirectory, `${process.pid}.workerd-${crypto.randomUUID()}`);
const directoriesFile = path.join(reaperDirectory, `${process.pid}.directories-${crypto.randomUUID()}`);
const running = new Set<number>();

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A listed pid is only stopped while it is still a workerd, not a process that reused the pid. An
// orphaned workerd ignores SIGTERM, and has nothing left to shut down cleanly for.
const STOP_WORKERD = 'for p in $(cat "$f"); do ps -o comm= -p "$p" 2>/dev/null | grep -q workerd && kill -9 "$p"; done';

// Only names directly in the temporary directory, as the harness and Miniflare make them, are removed.
const TEMP_DIRECTORY_NAME = /^(?:bun-test-cloudflare|miniflare)-[\w-]+$/;
const REMOVE_DIRECTORIES =
  'while IFS= read -r d; do case "$d" in */*) ;; bun-test-cloudflare-*|miniflare-*) rm -rf -- "$t/$d";; esac; done < "$f"';

/** Clears what processes that have gone left listed, and forgets them: runtimes first, as they use the directories. */
const sweepGoneProcesses = () => {
  const names = readdirSync(reaperDirectory).sort(
    (a, b) => Number(a.includes(".directories-")) - Number(b.includes(".directories-")),
  );
  for (const name of names) {
    const owner = Number(name.split(".")[0]);
    if (!Number.isInteger(owner) || owner === process.pid || isRunning(owner)) continue;
    const file = path.join(reaperDirectory, name);
    if (name.includes(".workerd-")) {
      childProcess.spawnSync("/bin/sh", ["-c", STOP_WORKERD, "sh"], {
        env: { ...process.env, f: file },
        stdio: "ignore",
      });
    } else if (name.includes(".directories-")) {
      try {
        for (const directory of readFileSync(file, "utf8").split("\n")) {
          if (TEMP_DIRECTORY_NAME.test(directory)) {
            rmSync(path.join(os.tmpdir(), directory), { force: true, recursive: true });
          }
        }
      } catch {
        // Another process is sweeping the same list, or a directory is still in use: a later sweep retries it.
        continue;
      }
    }
    rmSync(file, { force: true });
  }
};

const ensureWatchdog = () => {
  try {
    if (isRunning(Number(readFileSync(watchdogFile(process.pid), "utf8")))) return;
  } catch {}
  mkdirSync(reaperDirectory, { recursive: true });
  sweepGoneProcesses();
  const script =
    'while kill -0 "$1" 2>/dev/null; do sleep 1; done; ' +
    `for f in "$2"/"$1".workerd-*; do [ -f "$f" ] && { ${STOP_WORKERD}; rm -f "$f"; }; done; t="$3"; ` +
    `for f in "$2"/"$1".directories-*; do [ -f "$f" ] && { ${REMOVE_DIRECTORIES}; rm -f "$f"; }; done; ` +
    'rm -f "$2/$1.watchdog"';
  const watchdog = childProcess.spawn(
    "/bin/sh",
    ["-c", script, "sh", String(process.pid), reaperDirectory, os.tmpdir()],
    {
      detached: true,
      stdio: "ignore",
    },
  );
  watchdog.unref();
  if (watchdog.pid !== undefined) writeFileSync(watchdogFile(process.pid), String(watchdog.pid));
};

/** Lists a workerd process until it exits, so it is stopped if this process ends first. */
export const reapWithThisProcess = (child: childProcess.ChildProcess) => {
  if (process.platform === "win32" || child.pid === undefined) return;
  ensureWatchdog();
  const pid = child.pid;
  running.add(pid);
  appendFileSync(pidFile, `${pid}\n`);
  child.once("exit", () => {
    running.delete(pid);
    if (running.size === 0) rmSync(pidFile, { force: true });
    else writeFileSync(pidFile, [...running].map((listed) => `${listed}\n`).join(""));
  });
};

/**
 * Lists a directory in the temporary directory, so it is removed if this process ends without removing
 * it. The watchdog starts with the first workerd, not here, where a test may have replaced `Bun.spawn`;
 * what a process that never starts one leaves is cleared by the next process's watchdog.
 */
export const removeWithThisProcess = (directory: string) => {
  if (process.platform === "win32") return;
  const name = path.basename(directory);
  if (path.dirname(directory) !== os.tmpdir() || !TEMP_DIRECTORY_NAME.test(name)) return;
  mkdirSync(reaperDirectory, { recursive: true });
  appendFileSync(directoriesFile, `${name}\n`);
};

/** Makes a `bun-test-cloudflare-<name>` temporary directory that doesn't outlive this process. */
export const makeTempDirectory = (name = "") => {
  const directory = mkdtempSync(path.join(os.tmpdir(), `bun-test-cloudflare-${name && `${name}-`}`));
  removeWithThisProcess(directory);
  return directory;
};
