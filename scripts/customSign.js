/* eslint-disable  @typescript-eslint/no-require-imports */

const fs = require('fs');
const path = require('path');

const ossign = require('@ossign/ossign');

const signedFilePaths = new Set();

/**
 * Which binaries we sign: **only our own**.
 *
 * OSSign signs projects' own code, not binaries built by other vendors, so everything a dependency
 * ships (node-pty, Electron's DLLs, uv) goes out exactly as its vendor published it. We match on
 * the file name, never the full path, so a third-party binary cannot qualify just by sitting under
 * a directory named after the product.
 *
 * What this matches, as seen in CI logs:
 * - NSIS installer: `Invoke Community Edition Setup 1.9.0.exe` (and `... 1.9.0-arm64.exe`)
 * - NSIS uninstaller: `__uninstaller-nsis-invoke-community-edition.exe`
 * - Main launcher executable: `win-unpacked\Invoke Community Edition.exe`
 *
 * Consequence: an unsigned vendor binary that we spawn can be blocked by Windows Smart App Control
 * (https://github.com/invoke-ai/launcher/issues/148 was node-pty's `winpty-agent.exe`). That is why
 * src/lib/pty-utils.ts leaves node-pty on ConPTY, which runs Microsoft-signed binaries.
 */
const OWN_EXE_REGEX = /invoke[\s-]community[\s-]edition.*\.exe$/i;

/**
 * Is this one of our own binaries, i.e. one we sign?
 *
 * @param {string} filePath
 * @returns {boolean}
 */
function isOwnBinary(filePath) {
  return OWN_EXE_REGEX.test(path.basename(filePath.replace(/\\/g, '/')));
}

/**
 * Custom signing script for OSSign integration with electron-builder.
 *
 * The @ossign/ossign package downloads the ossign CLI on first use and shells out to it.
 * The CLI reads its signing config from the OSSIGN_CONFIG or OSSIGN_CONFIG_BASE64
 * environment variable, which must be set in the calling environment.
 *
 * Set SIGNING_DRY_RUN to a file path to record which binaries electron-builder offers without
 * signing any of them. That record is what proves our own binaries are actually handed to this
 * hook, rather than assumed to be. See scripts/checkWindowsSigningCoverage.js.
 *
 * @param {import('app-builder-lib').CustomWindowsSignTaskConfiguration} configuration
 * @returns {void}
 */
function sign(configuration) {
  const { path: filePath } = configuration;

  if (signedFilePaths.has(filePath)) {
    console.log(`Skipping already signed binary: ${filePath}`);
    return;
  }

  const dryRunRecord = process.env.SIGNING_DRY_RUN;
  // Definedness, not truthiness: @ossign/ossign gates on `!== undefined`, and the CLI honours a
  // defined-but-empty OSSIGN_CONFIG. Using truthiness here would let `OSSIGN_CONFIG=""` slip past
  // the guard below and produce exactly the silent unsigned build it exists to prevent.
  const hasSigningConfig = process.env.OSSIGN_CONFIG !== undefined || process.env.OSSIGN_CONFIG_BASE64 !== undefined;

  // A dry run signs nothing. If a signing config is also present then somebody meant to produce a
  // real, signed build, and honouring the dry run would ship it unsigned with no error, no failing
  // exit code and no CI signal. Note that `npm run package` loads .env into the environment, so
  // this variable has a way of arriving without anyone intending it. Refuse the contradiction
  // rather than guessing which one wins.
  if (dryRunRecord && hasSigningConfig) {
    throw new Error(
      'SIGNING_DRY_RUN is set together with OSSIGN_CONFIG/OSSIGN_CONFIG_BASE64. A dry run does not ' +
        'sign anything, so continuing would silently produce an unsigned build. Unset SIGNING_DRY_RUN ' +
        'to sign for real, or unset the signing config to record what would be signed.'
    );
  }

  if (dryRunRecord) {
    // Append only. Several electron-builder processes can share one record, and truncating would
    // let whichever started last wipe the others' entries. Starting from a clean record is the
    // caller's job; build.yml deletes it first.
    fs.mkdirSync(path.dirname(dryRunRecord), { recursive: true });
    fs.appendFileSync(dryRunRecord, `${filePath}\n`);
    console.log(`[dry run] offered for signing: ${filePath}`);
    return;
  }

  if (!isOwnBinary(filePath)) {
    console.log(`Skipping ${filePath} — not one of our own binaries`);
    return;
  }

  if (!process.env.OSSIGN_CONFIG && !process.env.OSSIGN_CONFIG_BASE64) {
    throw new Error('OSSIGN_CONFIG or OSSIGN_CONFIG_BASE64 environment variable must be set to sign binaries.');
  }

  console.log(`Signing ${filePath} with OSSign...`);
  ossign.SignSync(filePath, filePath, 'pecoff');
  signedFilePaths.add(filePath);
  console.log(`Signed ${filePath}`);
}

module.exports = { sign, isOwnBinary };
