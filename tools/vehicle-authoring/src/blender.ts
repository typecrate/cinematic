// Blender invocation wrapper.
//
// The pipeline uses a portable Blender build unpacked into `Temp/t43/blender/` (an
// isolated install, never a global one — see the task constraints). Blender ships its own
// Python interpreter, so authoring scripts under `packages/typecrate/cinematic/tools/vehicle-authoring/blender/` are
// plain Python executed by Blender itself; no Python is assumed on the host.
//
// Environment isolation: HOME/XDG_*/TMPDIR are pointed inside `Temp/t43/env` so Blender
// cannot read or write the user's real Blender preferences, add-on cache, or system temp.

import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDir } from './io';

/** Information required to run an authoring script. */
export type BlenderRun = {
    /** Path to the `blender` executable. */
    blenderPath: string;
    /** Python script to execute with `-P`. */
    scriptPath: string;
    /** Arguments appended after `--`, readable in Python as `sys.argv`. */
    args: string[];
    /** Directory used for HOME/XDG/TMP isolation. */
    envRoot: string;
    /** Working directory (authoring scripts resolve relative paths against it). */
    workingDirectory: string;
    /** Hard timeout; Blender can hang on a bad import, so this is never unlimited. */
    timeoutMs?: number;
    /** Stream Blender stdout/stderr instead of capturing (useful for long exports). */
    inherit?: boolean;
};

/** Result of a Blender run. */
export type BlenderResult = {
    status: number;
    stdout: string;
    stderr: string;
    /** Wall-clock duration in seconds. */
    seconds: number;
};

/** Check that a path exists and is executable. */
function assertExecutable(path: string): void {
    try {
        accessSync(path, constants.X_OK);
    } catch {
        throw new Error(
            `Blender executable not found or not executable at "${path}". ` +
                'Set VEHICLE_BLENDER or unpack the portable build into Temp/t43/blender (the T36 install is reused read-only when present).',
        );
    }
}

/**
 * Run a Blender authoring script headlessly.
 *
 * Flags: `-b` background (no UI), `--factory-startup` (ignore user prefs/add-ons so runs
 * are reproducible), `-noaudio` (no audio device in a headless box), `--python-exit-code 1`
 * so a Python exception fails the process instead of exiting 0.
 */
export function runBlender(run: BlenderRun): BlenderResult {
    assertExecutable(run.blenderPath);
    const started = Date.now();

    const args = [
        '-b',
        '--factory-startup',
        '-noaudio',
        '--python-exit-code',
        '1',
        '-P',
        run.scriptPath,
        '--',
        ...run.args,
    ];

    const result = spawnSync(run.blenderPath, args, {
        cwd: run.workingDirectory,
        timeout: run.timeoutMs ?? 20 * 60 * 1000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: 'utf8',
        stdio: run.inherit ? 'inherit' : 'pipe',
        env: {
            ...process.env,
            // Isolated home so Blender never touches the real user profile.
            HOME: join(run.envRoot, 'home'),
            XDG_CONFIG_HOME: join(run.envRoot, 'config'),
            XDG_CACHE_HOME: join(run.envRoot, 'cache'),
            XDG_DATA_HOME: join(run.envRoot, 'data'),
            // Child-process temp per root AGENTS.md scratch policy.
            TMPDIR: join(run.envRoot, 'tmp'),
            TEMP: join(run.envRoot, 'tmp'),
            TMP: join(run.envRoot, 'tmp'),
            // Deterministic locale/number formatting inside the Blender Python session.
            LC_ALL: 'C',
            LANG: 'C',
            PYTHONHASHSEED: '0',
            PYTHONDONTWRITEBYTECODE: '1',
        },
    });

    const seconds = (Date.now() - started) / 1000;
    if (result.error) {
        throw new Error(`Blender failed to start: ${result.error.message}`);
    }
    return {
        status: result.status ?? -1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        seconds,
    };
}

/** Prepare the isolated environment directories expected by `runBlender`. */
export async function prepareBlenderEnvironment(envRoot: string): Promise<void> {
    for (const directory of ['home', 'config', 'cache', 'data', 'tmp']) {
        await ensureDir(join(envRoot, directory));
    }
}

/** Read the JSON result file an authoring script writes, with a clear error when absent. */
export async function readBlenderResult<T>(path: string): Promise<T> {
    try {
        return JSON.parse(await readFile(path, 'utf8')) as T;
    } catch (cause) {
        throw new Error(`Blender script did not produce a result file at ${path}: ${(cause as Error).message}`);
    }
}

/** Print the tail of captured Blender output for failure diagnosis. */
export function blenderLogTail(result: BlenderResult, lines = 40): string {
    const combined = `${result.stdout}\n${result.stderr}`.trimEnd().split('\n');
    return combined.slice(-lines).join('\n');
}
