#!/usr/bin/env node
/**
 * Launches the desktop app from source with the bundled binaries wired up.
 *
 * Electron resolves ffmpeg and fpcalc from resourcesPath and PATH, never from
 * the repository bin/ directory, so a dev run quietly loses format conversion
 * and quality scanning even after scripts/bundle-binaries.cjs has filled bin/.
 * This hands the paths over through the QBZ_FFMPEG_PATH and QBZ_FPCALC_PATH
 * overrides that src/utils/binaries.ts checks first.
 *
 * A value already present in the environment wins, so pointing the app at a
 * system ffmpeg stays possible.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const binDir = path.join(root, 'bin', `${process.platform}-${process.arch}`);
const ext = process.platform === 'win32' ? '.exe' : '';
const entry = path.join(root, 'dist', 'index.js');

function log(message) {
    console.log(`[desktop-run] ${message}`);
}

function fail(message) {
    console.error(`[desktop-run] ${message}`);
    process.exit(1);
}

function ffmpegStaticPath() {
    try {
        const resolved = require('ffmpeg-static');
        return typeof resolved === 'string' ? resolved : null;
    } catch {
        return null;
    }
}

function electronVersion() {
    try {
        return require('electron/package.json').version;
    } catch {
        return 'unknown';
    }
}

function resolveBinary(envVar, name) {
    if (process.env[envVar]) {
        log(`${name}: ${process.env[envVar]} (from ${envVar})`);
        return process.env[envVar];
    }

    const candidates = [path.join(binDir, `${name}${ext}`)];
    if (name === 'ffmpeg') candidates.push(ffmpegStaticPath());

    const found = candidates.find((candidate) => candidate && fs.existsSync(candidate));
    if (!found) {
        log(`${name}: not found, falling back to PATH`);
        return null;
    }

    log(`${name}: ${found}`);
    return found;
}

if (!fs.existsSync(entry)) {
    fail('dist/index.js is missing. Run `npm run build:full` first.');
}

const env = { ...process.env };
const ffmpeg = resolveBinary('QBZ_FFMPEG_PATH', 'ffmpeg');
const fpcalc = resolveBinary('QBZ_FPCALC_PATH', 'fpcalc');

if (ffmpeg) env.QBZ_FFMPEG_PATH = ffmpeg;
if (fpcalc) env.QBZ_FPCALC_PATH = fpcalc;
if (!ffmpeg) {
    log('format conversion and quality scanning stay disabled until ffmpeg is available');
}

let electronPath;
try {
    electronPath = require('electron');
} catch {
    fail('The electron package is not installed. Run `npm ci` first.');
}

log(`electron ${electronVersion()}`);

const child = spawnSync(electronPath, [path.join('electron', 'main.cjs')], {
    cwd: root,
    env,
    stdio: 'inherit'
});

process.exit(child.status === null ? 1 : child.status);
