/* eslint-disable @typescript-eslint/no-require-imports */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';

const { sign, isOwnBinary } = require('./customSign.js') as {
  sign: (configuration: { path: string }) => void;
  isOwnBinary: (filePath: string) => boolean;
};

const UNPACKED = 'D:\\a\\launcher\\launcher\\dist\\win-unpacked';
const NODE_PTY = `${UNPACKED}\\resources\\app.asar.unpacked\\node_modules\\node-pty`;

const OURS = [
  'D:\\a\\launcher\\launcher\\dist\\Invoke Community Edition Setup 1.9.0.exe',
  'D:\\a\\launcher\\launcher\\dist\\Invoke Community Edition Setup 1.9.0-arm64.exe',
  'D:\\a\\launcher\\launcher\\dist\\__uninstaller-nsis-invoke-community-edition.exe',
  `${UNPACKED}\\Invoke Community Edition.exe`,
  '/home/runner/dist/win-unpacked/Invoke Community Edition.exe',
];

const THEIRS = [
  `${NODE_PTY}\\build\\Release\\winpty-agent.exe`,
  `${NODE_PTY}\\build\\Release\\winpty.dll`,
  `${NODE_PTY}\\build\\Release\\conpty.node`,
  `${UNPACKED}\\ffmpeg.dll`,
  `${UNPACKED}\\d3dcompiler_47.dll`,
  `${UNPACKED}\\resources\\bin\\uv.exe`,
  `${UNPACKED}\\resources\\elevate.exe`,
  // Matching the full path instead of the file name would sign this.
  'C:\\Invoke Community Edition\\dist\\win-unpacked\\resources\\bin\\uv.exe',
];

const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'customsign-'));
  tempDirs.push(dir);
  return dir;
};

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const restoreEnv = (values: Record<string, string | undefined>): void => {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
};

describe('isOwnBinary', () => {
  it.each(OURS)('treats %s as ours', (filePath) => {
    expect(isOwnBinary(filePath)).toBe(true);
  });

  it.each(THEIRS)('treats %s as third-party', (filePath) => {
    expect(isOwnBinary(filePath)).toBe(false);
  });
});

describe('sign', () => {
  /**
   * Signing shells out to the ossign CLI, so we never let it get that far: with no signing config,
   * reaching the signing step throws, so "did it throw?" answers "would it have signed this file?".
   */
  const attemptedToSign = (filePath: string): boolean => {
    const saved = {
      OSSIGN_CONFIG: process.env.OSSIGN_CONFIG,
      OSSIGN_CONFIG_BASE64: process.env.OSSIGN_CONFIG_BASE64,
      SIGNING_DRY_RUN: process.env.SIGNING_DRY_RUN,
    };
    restoreEnv({ OSSIGN_CONFIG: undefined, OSSIGN_CONFIG_BASE64: undefined, SIGNING_DRY_RUN: undefined });
    try {
      sign({ path: filePath });
      return false;
    } catch (error) {
      expect((error as Error).message).toMatch(/OSSIGN_CONFIG/);
      return true;
    } finally {
      restoreEnv(saved);
    }
  };

  it.each(OURS)('signs %s', (filePath) => {
    expect(attemptedToSign(filePath)).toBe(true);
  });

  it.each(THEIRS)('does not sign %s', (filePath) => {
    expect(attemptedToSign(filePath)).toBe(false);
  });

  it('records every offered path, ours or not, and appends instead of truncating', () => {
    // Several electron-builder processes can share one record; truncating would let the last one
    // wipe the others' entries. Freshness is the caller's job; build.yml deletes the record first.
    const record = path.join(makeTempDir(), 'nested', 'offered.txt');
    const previous = process.env.SIGNING_DRY_RUN;
    process.env.SIGNING_DRY_RUN = record;
    try {
      // No OSSIGN_CONFIG is set, so reaching the signing step would throw.
      sign({ path: OURS[3]! });
      sign({ path: THEIRS[0]! });
    } finally {
      restoreEnv({ SIGNING_DRY_RUN: previous });
    }
    expect(fs.readFileSync(record, 'utf8').trim().split('\n')).toEqual([OURS[3], THEIRS[0]]);
  });

  it.each([
    ['OSSIGN_CONFIG', '{"pretend":"real signing config"}'],
    ['OSSIGN_CONFIG_BASE64', 'e30='],
    // Defined-but-empty still reaches the ossign CLI, which gates on `!== undefined`, so
    // truthiness here would let the contradiction through.
    ['OSSIGN_CONFIG', ''],
  ])('refuses to run when a dry run is requested alongside %s', (key, value) => {
    const previous = { dry: process.env.SIGNING_DRY_RUN, config: process.env[key] };
    process.env.SIGNING_DRY_RUN = path.join(makeTempDir(), 'offered.txt');
    process.env[key] = value;
    try {
      expect(() =>
        sign({ path: `${UNPACKED}\\contested-${key}-${value.length}\\Invoke Community Edition.exe` })
      ).toThrow(/SIGNING_DRY_RUN is set together with/);
    } finally {
      restoreEnv({ SIGNING_DRY_RUN: previous.dry, [key]: previous.config });
    }
  });
});
