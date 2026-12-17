/**
 * Offline IBL authoring pipeline for the Cinematic Engine runtime assets.
 *
 * Scope (deliberately NOT part of the default build/test/CI):
 *   Input  : public/assets/ibl/studio_small_08_1k.hdr (CC0 Poly Haven HDR)
 *   Step 1 : Khronos glTF-IBL-Sampler (pinned commit) prefilters the HDR on
 *            Vulkan to two RGBA16F KTX2 cubemaps:
 *              diffuse  = Lambertian, 32x32, 1 level, 1024 samples
 *              specular = GGX, 256x256, 8 levels (256..2), 1024 samples, lodBias 0
 *   Step 2 : Khronos KTX-Software v4.4.2 `ktx extract --all` exports each face
 *            as linear EXR; `ktx create --format E5B9G9R9_UFLOAT_PACK32 --cubemap
 *            [--levels 8] --zstd 3` re-encodes the faces (+X,-X,+Y,-Y,+Z,-Z,
 *            level-major) as RGB9E5 + Zstandard runtime KTX2 cubemaps.
 *   Step 3 : `ktx validate` + the independent header parser in ./validate.ts
 *            assert format/geometry/compression and compare bytes/SHA-256 with
 *            ./lock.json.
 *
 * Invocation (repo policy: run TypeScript through vite-node, never raw node):
 *   cd packages/typecrate/cinematic
 *   yarn vite-node tools/ibl-authoring/build.ts
 *   yarn vite-node tools/ibl-authoring/build.ts --validate-only --work-dir Temp/t8
 *   yarn vite-node tools/ibl-authoring/build.ts --rebuild --work-dir Temp/t8
 *
 * Flags:
 *   --work-dir <path>     Temp scratch/build dir (default: <package>/Temp/ibl-authoring;
 *                         relative paths resolve against the package root)
 *   --output-dir <path>   Where the two runtime KTX2 files are written
 *                         (default: <package>/public/assets/ibl)
 *   --rebuild             Force a clean sampler CMake configure/build even when
 *                         <work-dir>/build/sampler/cli already exists
 *   --validate-only       Skip downloads/build/sampling; validate existing files
 *                         (independent header parser + lock hashes; also runs
 *                         `ktx validate` when the KTX-Software v4.4.2 tool exists
 *                         under <work-dir>/ktx)
 *
 * All downloads, sources, builds, EXRs, intermediates and logs stay under
 * <work-dir> (inside the package's git-ignored Temp/ when using the default);
 * child process TMP/TEMP/TMPDIR are redirected there as well. Nothing here
 * installs system packages or touches global environment variables.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync
} from 'node:fs';
import { cpus } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeHeader, sha256Hex, validateIblKtx2 } from './validate';

// tools/ibl-authoring/build.ts -> tools/ibl-authoring -> tools -> package root.
const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const packageRoot = dirname(dirname(scriptDirectory));
const lockPath = join(scriptDirectory, 'lock.json');

interface LockArchiveTool {
    version: string;
    url: string;
    archiveName: string;
    archiveBytes: number;
    sha256: string;
    archiveSha1?: string;
}

interface LockSampler {
    repository: string;
    commit: string;
    submodules: Record<string, string>;
}

interface LockSource {
    file: string;
    bytes: number;
    sha256: string;
}

interface LockConversion {
    samplerArgs: string[];
    ktxCreateFormat: string;
    ktxCreateZstdLevel: number;
    ktxCreateLevels: number;
    output: string;
    bytes: number;
    sha256: string;
    baseWidth: number;
    baseHeight: number;
    levelCount: number;
}

interface IblAuthoringLock {
    schema: string;
    source: LockSource;
    tools: {
        sampler: LockSampler;
        ktxSoftware: LockArchiveTool;
        cmake: LockArchiveTool;
        vulkanHeaders: LockArchiveTool;
    };
    conversions: {
        diffuse: LockConversion;
        specular: LockConversion;
    };
}

interface CliOptions {
    workDir: string;
    outputDir: string;
    rebuild: boolean;
    validateOnly: boolean;
    help: boolean;
}

interface CapturedCommand {
    status: number;
    stdout: string;
    stderr: string;
}

interface AssetReport {
    id: 'diffuse' | 'specular';
    file: string;
    bytes: number;
    sha256: string;
    expectedBytes: number;
    expectedSha256: string;
    ktxValidate: 'ok' | 'skipped' | 'failed';
    header: ReturnType<typeof describeHeader> | null;
    errors: string[];
}

// Parse `--flag value` and `--flag=value` styles; keep the surface intentionally
// small so the authoring script stays easy to audit.
function parseArguments(argv: string[]): CliOptions {
    const options: CliOptions = {
        workDir: join(packageRoot, 'Temp', 'ibl-authoring'),
        outputDir: join(packageRoot, 'public', 'assets', 'ibl'),
        rebuild: false,
        validateOnly: false,
        help: false
    };
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index];
        const equalsIndex = argument.indexOf('=');
        const name = equalsIndex === -1 ? argument : argument.slice(0, equalsIndex);
        const inlineValue = equalsIndex === -1 ? null : argument.slice(equalsIndex + 1);
        const takeValue = (): string => {
            if (inlineValue !== null) return inlineValue;
            const next = argv[index + 1];
            if (next === undefined) throw new Error(`${name} requires a path value`);
            index += 1;
            return next;
        };
        if (name === '--work-dir') {
            options.workDir = resolve(packageRoot, takeValue());
        } else if (name === '--output-dir') {
            options.outputDir = resolve(packageRoot, takeValue());
        } else if (name === '--rebuild') {
            options.rebuild = true;
        } else if (name === '--validate-only') {
            options.validateOnly = true;
        } else if (name === '--help' || name === '-h') {
            options.help = true;
        } else {
            throw new Error(`Unknown argument: ${argument}`);
        }
    }
    return options;
}

function usage(): string {
    return [
        'Usage: yarn vite-node tools/ibl-authoring/build.ts [options]',
        '  --work-dir <path>    Temp scratch/build directory (default packages/typecrate/cinematic/Temp/ibl-authoring)',
        '  --output-dir <path>  Output directory for the two runtime KTX2 files (default public/assets/ibl)',
        '  --rebuild            Force sampler CMake configure/build',
        '  --validate-only      Validate existing files without fetching/building/sampling',
        '  --help               Show this message'
    ].join('\n');
}

function loadLock(): IblAuthoringLock {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, 'utf8'));
    const lock = parsed as IblAuthoringLock;
    if (lock.schema !== 'typecrate.cinematic.ibl.authoring-lock/v1') {
        throw new Error(`Unexpected lock schema: ${String(lock.schema)}`);
    }
    return lock;
}

// Capture a short command's output. Used for version probes, git rev-parse and
// `ktx validate`; long build logs go through runLogged instead.
function runCaptureResult(
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv
): CapturedCommand {
    const result = spawnSync(command, args, {
        cwd,
        env,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024
    });
    if (result.error) {
        throw new Error(`Could not start ${command}: ${result.error.message}`);
    }
    return {
        status: result.status === null ? -1 : result.status,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? ''
    };
}

function runCapture(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
    const result = runCaptureResult(command, args, cwd, env);
    if (result.status !== 0) {
        throw new Error(
            `Command failed (exit ${result.status}): ${command} ${args.join(' ')}\n` +
                `${result.stderr.trim()}\n${result.stdout.trim()}`.trim()
        );
    }
    return result.stdout;
}

// Run a potentially long/noisy command with stdout+stderr redirected to a log
// file under <work-dir>/logs. The log begins with the exact argv for evidence.
function runLogged(
    label: string,
    command: string,
    args: string[],
    cwd: string,
    logFile: string,
    env: NodeJS.ProcessEnv
): void {
    mkdirSync(dirname(logFile), { recursive: true });
    writeFileSync(logFile, `$ ${command} ${args.join(' ')}\n\n`);
    const descriptor = openSync(logFile, 'a');
    try {
        const result = spawnSync(command, args, { cwd, env, stdio: ['ignore', descriptor, descriptor] });
        if (result.error) {
            throw new Error(`Could not start ${command}: ${result.error.message} (log: ${logFile})`);
        }
        if (result.status !== 0) {
            throw new Error(`${label} failed (exit ${result.status}); log: ${logFile}`);
        }
    } finally {
        closeSync(descriptor);
    }
}

// Verify exact file size and one or more digests before reusing a download or
// declaring a runtime asset valid.
function verifyFile(path: string, expectedBytes: number, hashes: Record<string, string>): void {
    if (!existsSync(path)) throw new Error(`Missing file: ${path}`);
    const actualBytes = statSync(path).size;
    if (actualBytes !== expectedBytes) {
        throw new Error(`${path}: expected ${expectedBytes} bytes, got ${actualBytes}`);
    }
    const buffer = readFileSync(path);
    for (const [algorithm, expected] of Object.entries(hashes)) {
        const actual = createHash(algorithm).update(buffer).digest('hex');
        if (actual !== expected) {
            throw new Error(`${path}: ${algorithm} mismatch: expected ${expected}, got ${actual}`);
        }
    }
}

// Download a pinned archive unless an identical file is already in downloads/.
// Verification happens on the .part file before the atomic rename.
function ensureDownload(
    workDir: string,
    tool: LockArchiveTool,
    env: NodeJS.ProcessEnv
): string {
    const downloadDir = join(workDir, 'downloads');
    const destination = join(downloadDir, tool.archiveName);
    const hashes: Record<string, string> = { sha256: tool.sha256 };
    if (tool.archiveSha1 !== undefined) hashes.sha1 = tool.archiveSha1;
    if (existsSync(destination)) {
        verifyFile(destination, tool.archiveBytes, hashes);
        console.log(`[ibl-authoring] verified existing download ${tool.archiveName}`);
        return destination;
    }
    mkdirSync(downloadDir, { recursive: true });
    const partial = `${destination}.part`;
    rmSync(partial, { force: true });
    console.log(`[ibl-authoring] downloading ${tool.url}`);
    runCapture('curl', ['-fsSL', '--retry', '3', '-o', partial, tool.url], workDir, env);
    verifyFile(partial, tool.archiveBytes, hashes);
    renameSync(partial, destination);
    return destination;
}

// CMake FindVulkan wants an unversioned libvulkan.so; Linux runtime packages
// usually ship only libvulkan.so.1. Create a symlink inside <work-dir>/lib
// instead of installing headers/libs system-wide.
function findVulkanLoader(workDir: string, env: NodeJS.ProcessEnv): string {
    const override = process.env.VULKAN_LIBRARY;
    if (override !== undefined && override.length > 0) {
        if (!existsSync(override)) {
            throw new Error(`VULKAN_LIBRARY points at missing file: ${override}`);
        }
        return override;
    }
    const candidates = [
        '/usr/lib/x86_64-linux-gnu/libvulkan.so.1',
        '/usr/lib64/libvulkan.so.1',
        '/usr/lib/libvulkan.so.1',
        '/usr/lib/aarch64-linux-gnu/libvulkan.so.1'
    ];
    for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
    }
    // Fallback to ldconfig for non-Debian/Ubuntu layouts.
    const ldconfig = runCaptureResult('ldconfig', ['-p'], workDir, env);
    if (ldconfig.status === 0) {
        for (const line of ldconfig.stdout.split('\n')) {
            if (!line.includes('libvulkan.so.1') || !line.includes('=>')) continue;
            const candidate = line.slice(line.indexOf('=>') + 2).trim();
            if (existsSync(candidate)) return candidate;
        }
    }
    throw new Error(
        'Could not locate the Vulkan loader (libvulkan.so.1). Install a Vulkan runtime or set VULKAN_LIBRARY=/path/to/libvulkan.so.1.'
    );
}

// Extract the pinned CMake archive and verify its version string.
function ensureCmake(workDir: string, lock: IblAuthoringLock, env: NodeJS.ProcessEnv): string {
    const tool = lock.tools.cmake;
    const archive = ensureDownload(workDir, tool, env);
    const extractRoot = join(workDir, `cmake-${tool.version}-linux-x86_64`);
    const cmakePath = join(extractRoot, 'bin', 'cmake');
    if (!existsSync(cmakePath)) {
        const logFile = join(workDir, 'logs', 'extract-cmake.log');
        console.log(`[ibl-authoring] extracting ${tool.archiveName}`);
        runLogged('extract cmake', 'tar', ['-xzf', archive, '-C', workDir], workDir, logFile, env);
    }
    if (!existsSync(cmakePath)) throw new Error(`CMake binary missing after extract: ${cmakePath}`);
    const version = runCapture(cmakePath, ['--version'], workDir, env);
    if (!version.includes(`cmake version ${tool.version}`)) {
        throw new Error(`Unexpected CMake version: ${version.split('\n')[0]}`);
    }
    return cmakePath;
}

// Extract the pinned KTX-Software release and verify its `ktx --version`.
function ensureKtxTool(workDir: string, lock: IblAuthoringLock, env: NodeJS.ProcessEnv): string {
    const tool = lock.tools.ktxSoftware;
    const archive = ensureDownload(workDir, tool, env);
    const ktxExtractDir = join(workDir, 'ktx');
    const ktxRoot = join(ktxExtractDir, `KTX-Software-${tool.version}-Linux-x86_64`);
    const ktxPath = join(ktxRoot, 'bin', 'ktx');
    if (!existsSync(ktxPath)) {
        mkdirSync(ktxExtractDir, { recursive: true });
        const logFile = join(workDir, 'logs', 'extract-ktx.log');
        console.log(`[ibl-authoring] extracting ${tool.archiveName}`);
        runLogged('extract ktx', 'tar', ['-xjf', archive, '-C', ktxExtractDir], workDir, logFile, env);
    }
    if (!existsSync(ktxPath)) throw new Error(`ktx tool missing after extract: ${ktxPath}`);
    const version = runCapture(ktxPath, ['--version'], workDir, env);
    if (!version.includes(`v${tool.version}`)) {
        throw new Error(`Unexpected KTX-Software version: ${version.trim()}`);
    }
    return ktxPath;
}

// Extract Vulkan-Headers (headers only) into Temp; the system only needs the
// loader runtime for FindVulkan.
function ensureVulkanHeaders(
    workDir: string,
    lock: IblAuthoringLock,
    env: NodeJS.ProcessEnv
): string {
    const tool = lock.tools.vulkanHeaders;
    const archive = ensureDownload(workDir, tool, env);
    const extractRoot = join(workDir, `Vulkan-Headers-${tool.version}`);
    const includeDir = join(extractRoot, 'include');
    if (!existsSync(join(includeDir, 'vulkan', 'vulkan.h'))) {
        const logFile = join(workDir, 'logs', 'extract-vulkan-headers.log');
        console.log(`[ibl-authoring] extracting ${tool.archiveName}`);
        runLogged('extract vulkan headers', 'tar', ['-xzf', archive, '-C', workDir], workDir, logFile, env);
    }
    if (!existsSync(join(includeDir, 'vulkan', 'vulkan.h'))) {
        throw new Error(`Vulkan headers missing after extract: ${includeDir}`);
    }
    return includeDir;
}

// Clone the sampler at its pinned commit (shallow fetch of that exact SHA) and
// assert every submodule gitlink matches lock.json. Existing checkouts are
// verified, never silently repointed.
function ensureSamplerCheckout(
    workDir: string,
    lock: IblAuthoringLock,
    env: NodeJS.ProcessEnv
): string {
    const sampler = lock.tools.sampler;
    const samplerDir = join(workDir, 'src', 'sampler');
    if (!existsSync(join(samplerDir, '.git'))) {
        // Clean a partial/non-git directory inside Temp before cloning.
        if (existsSync(samplerDir)) rmSync(samplerDir, { recursive: true, force: true });
        mkdirSync(dirname(samplerDir), { recursive: true });
        console.log(`[ibl-authoring] cloning glTF-IBL-Sampler @ ${sampler.commit}`);
        runLogged(
            'git clone sampler',
            'git',
            ['clone', '--no-checkout', sampler.repository, samplerDir],
            workDir,
            join(workDir, 'logs', 'git-clone-sampler.log'),
            env
        );
        runLogged(
            'git fetch sampler commit',
            'git',
            ['-C', samplerDir, 'fetch', '--depth', '1', 'origin', sampler.commit],
            workDir,
            join(workDir, 'logs', 'git-fetch-sampler.log'),
            env
        );
        runLogged(
            'git checkout sampler commit',
            'git',
            ['-C', samplerDir, 'checkout', '--detach', 'FETCH_HEAD'],
            workDir,
            join(workDir, 'logs', 'git-checkout-sampler.log'),
            env
        );
    }
    const head = runCapture('git', ['-C', samplerDir, 'rev-parse', 'HEAD'], workDir, env).trim();
    if (head !== sampler.commit) {
        throw new Error(
            `${samplerDir} is at ${head}, expected pinned ${sampler.commit}; remove the directory to re-checkout`
        );
    }
    console.log('[ibl-authoring] updating pinned sampler submodules');
    runLogged(
        'git submodule update',
        'git',
        ['-C', samplerDir, 'submodule', 'update', '--init', '--recursive'],
        workDir,
        join(workDir, 'logs', 'git-sampler-submodules.log'),
        env
    );
    for (const [submodulePath, expectedCommit] of Object.entries(sampler.submodules)) {
        const submoduleDir = join(samplerDir, submodulePath);
        const actualCommit = runCapture(
            'git',
            ['-C', submoduleDir, 'rev-parse', 'HEAD'],
            workDir,
            env
        ).trim();
        if (actualCommit !== expectedCommit) {
            throw new Error(
                `Submodule ${submodulePath} is at ${actualCommit}, expected ${expectedCommit}`
            );
        }
    }
    return samplerDir;
}

// Configure and build the sampler CLI under Temp. Reuses an existing build
// unless --rebuild is passed; ExternalProject builds the submodule KTX-Software
// v4.0.0 library that the sampler links against.
function ensureSamplerCli(
    workDir: string,
    samplerDir: string,
    cmakePath: string,
    vulkanInclude: string,
    vulkanLibrary: string,
    rebuild: boolean,
    env: NodeJS.ProcessEnv
): string {
    const buildDir = join(workDir, 'build', 'sampler');
    const cliPath = join(buildDir, 'cli');
    if (existsSync(cliPath) && !rebuild) {
        console.log(`[ibl-authoring] reusing built sampler CLI ${cliPath}`);
        return cliPath;
    }
    mkdirSync(buildDir, { recursive: true });
    console.log('[ibl-authoring] configuring glTF-IBL-Sampler with CMake');
    runLogged(
        'CMake configure',
        cmakePath,
        [
            samplerDir,
            '-DCMAKE_BUILD_TYPE=Release',
            `-DVulkan_INCLUDE_DIR=${vulkanInclude}`,
            `-DVulkan_LIBRARY=${vulkanLibrary}`
        ],
        buildDir,
        join(workDir, 'logs', 'cmake-configure.log'),
        env
    );
    console.log('[ibl-authoring] building glTF-IBL-Sampler (glslang + KTX-Software + CLI)');
    runLogged(
        'CMake build',
        cmakePath,
        ['--build', buildDir, '-j', String(Math.max(1, cpus().length))],
        buildDir,
        join(workDir, 'logs', 'cmake-build.log'),
        env
    );
    if (!existsSync(cliPath)) throw new Error(`Sampler CLI missing after build: ${cliPath}`);
    return cliPath;
}

// Verify the untouched CC0 HDR source before any conversion.
function verifySourceHdr(lock: IblAuthoringLock): { file: string; bytes: number; sha256: string } {
    const sourcePath = join(packageRoot, lock.source.file);
    verifyFile(sourcePath, lock.source.bytes, { sha256: lock.source.sha256 });
    return { file: lock.source.file, bytes: lock.source.bytes, sha256: lock.source.sha256 };
}

// Run glTF-IBL-Sampler for one conversion and return its intermediate RGBA16F
// KTX2 path. The BRDF LUT PNG is an unavoidable sampler side output; keep it in
// Temp and never promote it.
function runSampler(
    id: 'diffuse' | 'specular',
    conversion: LockConversion,
    workDir: string,
    cliPath: string,
    hdrPath: string,
    env: NodeJS.ProcessEnv
): string {
    const samplerWorkDir = join(workDir, 'work');
    mkdirSync(samplerWorkDir, { recursive: true });
    const intermediate = join(samplerWorkDir, `studio_small_08_${id}_rgba16f.ktx2`);
    const lut = join(samplerWorkDir, `studio_small_08_${id}_brdf_lut.png`);
    const logFile = join(workDir, 'logs', `sampler-${id}.log`);
    const args = [
        '-inputPath',
        hdrPath,
        '-outCubeMap',
        intermediate,
        '-outLUT',
        lut,
        ...conversion.samplerArgs
    ];
    console.log(`[ibl-authoring] running glTF-IBL-Sampler (${id})`);
    runLogged(`glTF-IBL-Sampler ${id}`, cliPath, args, samplerWorkDir, logFile, env);
    if (!existsSync(intermediate)) {
        throw new Error(`Sampler did not write intermediate ${intermediate}; log: ${logFile}`);
    }
    const log = readFileSync(logFile, 'utf8');
    const deviceLine = log.split('\n').find((line) => line.startsWith('Physical Device created:'));
    console.log(`[ibl-authoring] sampler device: ${deviceLine ?? '(not reported in log)'}`);
    return intermediate;
}

// ktx extract --all faces to EXR, then ktx create RGB9E5+Zstd with face order
// +X,-X,+Y,-Y,+Z,-Z and level-major input ordering.
function encodeRuntimeKtx2(
    id: 'diffuse' | 'specular',
    conversion: LockConversion,
    workDir: string,
    ktxPath: string,
    intermediate: string,
    outputPath: string,
    env: NodeJS.ProcessEnv
): void {
    const extractDir = join(workDir, 'work', `extract-${id}`);
    rmSync(extractDir, { recursive: true, force: true });
    mkdirSync(extractDir, { recursive: true });
    console.log(`[ibl-authoring] ktx extract --all (${id})`);
    runLogged(
        `ktx extract ${id}`,
        ktxPath,
        ['extract', '--all', intermediate, '.'],
        extractDir,
        join(workDir, 'logs', `ktx-extract-${id}.log`),
        env
    );

    if (conversion.ktxCreateLevels !== conversion.levelCount) {
        throw new Error(
            `${id}: lock ktxCreateLevels=${conversion.ktxCreateLevels} differs from levelCount=${conversion.levelCount}`
        );
    }
    const args = ['create', '--format', conversion.ktxCreateFormat, '--cubemap'];
    if (conversion.ktxCreateLevels > 1) {
        args.push('--levels', String(conversion.ktxCreateLevels));
    }
    args.push('--zstd', String(conversion.ktxCreateZstdLevel));

    // KTX-Software v4.4.2 `ktx extract --all` names single-level face images
    // output_faceN.exr and multi-level images output_levelL_faceN.exr. Inputs
    // are appended level-major: level 0 faces +X..-Z, level 1 faces +X..-Z, ...
    for (let level = 0; level < conversion.levelCount; level += 1) {
        for (let face = 0; face < 6; face += 1) {
            const fileName =
                conversion.levelCount === 1
                    ? `output_face${face}.exr`
                    : `output_level${level}_face${face}.exr`;
            const filePath = join(extractDir, fileName);
            if (!existsSync(filePath)) {
                throw new Error(`ktx extract did not produce expected face image ${filePath}`);
            }
            args.push(filePath);
        }
    }
    mkdirSync(dirname(outputPath), { recursive: true });
    args.push(outputPath);
    console.log(`[ibl-authoring] ktx create RGB9E5+Zstd (${id})`);
    runLogged(
        `ktx create ${id}`,
        ktxPath,
        args,
        extractDir,
        join(workDir, 'logs', `ktx-create-${id}.log`),
        env
    );
    if (!existsSync(outputPath)) throw new Error(`ktx create did not write ${outputPath}`);
}

// Validate one runtime file: independent header parser + lock byte/SHA-256
// check, plus `ktx validate` when the pinned tool is available.
function checkRuntimeAsset(
    id: 'diffuse' | 'specular',
    conversion: LockConversion,
    outputDir: string,
    workDir: string,
    ktxPath: string | null,
    env: NodeJS.ProcessEnv
): AssetReport {
    const outputPath = join(outputDir, basename(conversion.output));
    const report: AssetReport = {
        id,
        file: outputPath,
        bytes: 0,
        sha256: '',
        expectedBytes: conversion.bytes,
        expectedSha256: conversion.sha256,
        ktxValidate: 'skipped',
        header: null,
        errors: []
    };
    let buffer: Buffer;
    try {
        buffer = readFileSync(outputPath);
    } catch (cause) {
        report.errors.push(`cannot read output: ${cause instanceof Error ? cause.message : String(cause)}`);
        return report;
    }
    report.bytes = buffer.length;
    report.sha256 = sha256Hex(buffer);

    // Independent header/geometry validation (no libktx).
    const validation = validateIblKtx2(buffer, {
        width: conversion.baseWidth,
        height: conversion.baseHeight,
        levelCount: conversion.levelCount
    });
    report.errors.push(...validation.errors);
    report.header = validation.header === null ? null : describeHeader(validation.header);

    // Locked artifact identity: byte size and SHA-256 must match provenance.
    if (buffer.length !== conversion.bytes) {
        report.errors.push(`file bytes: expected ${conversion.bytes}, got ${buffer.length}`);
    }
    if (report.sha256 !== conversion.sha256) {
        report.errors.push(`sha256: expected ${conversion.sha256}, got ${report.sha256}`);
    }

    // Authoritative KTX-Software check when available.
    if (ktxPath !== null && existsSync(ktxPath)) {
        const logFile = join(workDir, 'logs', `ktx-validate-${id}.log`);
        const result = runCaptureResult(ktxPath, ['validate', outputPath], workDir, env);
        // KTX-Software v4.4.2 `ktx validate` prints errors/warnings only; a
        // clean file exits 0 with no output (unlike `ktx info`, which prints
        // "Validation successful").
        writeFileSync(
            logFile,
            `$ ${ktxPath} validate ${outputPath}\n\n${result.stdout}${result.stderr}`
        );
        if (result.status === 0) {
            report.ktxValidate = 'ok';
        } else {
            report.ktxValidate = 'failed';
            report.errors.push(
                `ktx validate failed (exit ${result.status}): ${result.stdout.trim()} ${result.stderr.trim()}`.trim()
            );
        }
    }
    return report;
}

// Print a compact human summary plus the machine-readable JSON report used as
// evidence. Returns whether all checks passed.
function reportAndStatus(checks: AssetReport[], source: { file: string; bytes: number; sha256: string }): boolean {
    for (const check of checks) {
        console.log(`[ibl-authoring] ${check.id}: ${check.file}`);
        console.log(
            `[ibl-authoring]   bytes=${check.bytes} sha256=${check.sha256} ktxValidate=${check.ktxValidate}`
        );
        if (check.header !== null) {
            console.log(
                `[ibl-authoring]   header vkFormat=${check.header.vkFormat} typeSize=${check.header.typeSize} ` +
                    `faceCount=${check.header.faceCount} ${check.header.pixelWidth}x${check.header.pixelHeight} ` +
                    `levels=${check.header.levelCount} scheme=${check.header.supercompressionScheme} ` +
                    `dfd=${check.header.dfdByteLength} levelUncompressed=[${check.header.levels
                        .map((level) => level.uncompressedByteLength)
                        .join(',')}]`
            );
        }
        for (const error of check.errors) console.error(`[ibl-authoring]   ERROR ${error}`);
    }
    const ok = checks.every((check) => check.errors.length === 0);
    console.log(JSON.stringify({ ok, source, assets: checks }, null, 2));
    return ok;
}

function main(): void {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
        console.log(usage());
        return;
    }
    mkdirSync(options.workDir, { recursive: true });
    // Route every child process temp file into the package's Temp workspace.
    const tempDir = join(options.workDir, 'tmp');
    mkdirSync(tempDir, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir };
    const lock = loadLock();
    const source = verifySourceHdr(lock);
    console.log(
        `[ibl-authoring] source HDR verified: ${source.file} (${source.bytes} bytes, sha256 ${source.sha256})`
    );

    const expectedKtxPath = join(
        options.workDir,
        'ktx',
        `KTX-Software-${lock.tools.ktxSoftware.version}-Linux-x86_64`,
        'bin',
        'ktx'
    );

    let ktxPath: string | null = existsSync(expectedKtxPath) ? expectedKtxPath : null;
    if (!options.validateOnly) {
        // Full authoring pass: verify/download/extract pinned tools, build the
        // sampler, then prefilter + encode both maps.
        const cmakePath = ensureCmake(options.workDir, lock, env);
        const ktxToolPath = ensureKtxTool(options.workDir, lock, env);
        ktxPath = ktxToolPath;
        const vulkanInclude = ensureVulkanHeaders(options.workDir, lock, env);
        const loaderSource = findVulkanLoader(options.workDir, env);
        const vulkanLinkDir = join(options.workDir, 'lib');
        mkdirSync(vulkanLinkDir, { recursive: true });
        const vulkanLibrary = join(vulkanLinkDir, 'libvulkan.so');
        rmSync(vulkanLibrary, { force: true });
        symlinkSync(loaderSource, vulkanLibrary);
        console.log(`[ibl-authoring] Vulkan loader: ${loaderSource} -> ${vulkanLibrary}`);

        const samplerDir = ensureSamplerCheckout(options.workDir, lock, env);
        const cliPath = ensureSamplerCli(
            options.workDir,
            samplerDir,
            cmakePath,
            vulkanInclude,
            vulkanLibrary,
            options.rebuild,
            env
        );
        const hdrPath = join(packageRoot, lock.source.file);
        const conversions: Array<['diffuse' | 'specular', LockConversion]> = [
            ['diffuse', lock.conversions.diffuse],
            ['specular', lock.conversions.specular]
        ];
        for (const [id, conversion] of conversions) {
            const intermediate = runSampler(id, conversion, options.workDir, cliPath, hdrPath, env);
            const outputPath = join(options.outputDir, basename(conversion.output));
            encodeRuntimeKtx2(id, conversion, options.workDir, ktxToolPath, intermediate, outputPath, env);
        }
    } else {
        console.log('[ibl-authoring] --validate-only: skipping fetch/build/prefilter');
        if (ktxPath === null) {
            console.log(
                `[ibl-authoring] ktx validate skipped (tool not found at ${expectedKtxPath}); ` +
                    'pass --work-dir with an extracted KTX-Software v4.4.2 tree to include it'
            );
        }
    }

    const conversions: Array<['diffuse' | 'specular', LockConversion]> = [
        ['diffuse', lock.conversions.diffuse],
        ['specular', lock.conversions.specular]
    ];
    const checks = conversions.map(([id, conversion]) =>
        checkRuntimeAsset(id, conversion, options.outputDir, options.workDir, ktxPath, env)
    );
    const ok = reportAndStatus(checks, source);
    if (!ok) {
        console.error('[ibl-authoring] validation failed; runtime KTX2 assets do not meet the locked contract');
        process.exitCode = 1;
    }
}

try {
    main();
} catch (cause) {
    console.error(`[ibl-authoring] failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    process.exitCode = 1;
}
