/* eslint-disable  @typescript-eslint/no-require-imports */

const fs = require('fs');
const path = require('path');

const { isOwnBinary } = require('./customSign.js');

/**
 * Verifies that every one of our own Windows binaries will actually get signed.
 *
 * We sign only our own executables (see scripts/customSign.js); third-party binaries ship as their
 * vendors published them. Signing happens on OSSign's runner, where we never see the logs, so this
 * runs against the build .github/workflows/build.yml produces on every PR and checks:
 *
 * 1. **Reachability.** electron-builder only hands a file to scripts/customSign.js if
 *    `shouldSignFile` matches it *and* it sits under one of the roots `signApp` walks. Rather than
 *    reason about that, the PR build runs with SIGNING_DRY_RUN set, customSign.js records every
 *    path electron-builder actually offered it, and we require each of our own PEs to appear there.
 * 2. **The allowlist still matches.** If none of the shipped PEs counts as ours — say the product
 *    was renamed — customSign.js would sign nothing at all. We require at least one.
 * 3. **The installer and uninstaller are ours.** They live next to the unpacked directory, not in
 *    it, and their names come from `artifactName` and package.json `name`, not the product name. Every
 *    binary offered from that directory must match the allowlist, or it would ship unsigned.
 *
 * Usage: node scripts/checkWindowsSigningCoverage.js <win-unpacked-dir> <dry-run-record>
 */

/**
 * Is this a PE image? Smart App Control gates a file's contents, not its name, so decide by reading
 * the headers — a `.pyd`, `.cpl` or extensionless binary counts just as much as a `.dll`, and an
 * extension-based sweep would never see it.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
function isPortableExecutable(filePath) {
  let handle;
  try {
    handle = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(0x40);
    if (fs.readSync(handle, header, 0, 0x40, 0) < 0x40 || header.readUInt16LE(0) !== 0x5a4d /* MZ */) {
      return false;
    }
    const peOffset = header.readUInt32LE(0x3c);
    const signature = Buffer.alloc(4);
    return fs.readSync(handle, signature, 0, 4, peOffset) === 4 && signature.readUInt32LE(0) === 0x00004550;
  } catch {
    return false;
  } finally {
    if (handle !== undefined) {
      fs.closeSync(handle);
    }
  }
}

/**
 * Collect every file under `dir`.
 *
 * `Dirent.isFile()`/`isDirectory()` are false for symlinks and, on Windows, for the junctions
 * electron-builder's copy helper creates — so resolve those with `statSync` rather than skipping
 * them. `seen` breaks symlink cycles.
 *
 * @param {string} dir
 * @param {Set<string>} [seen]
 * @returns {string[]}
 */
function walk(dir, seen = new Set()) {
  const realDir = fs.realpathSync(dir);
  if (seen.has(realDir)) {
    return [];
  }
  seen.add(realDir);

  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    let stats;
    try {
      stats = fs.statSync(entryPath);
    } catch {
      // Broken symlink: nothing ships, nothing to check.
      continue;
    }
    if (stats.isDirectory()) {
      found.push(...walk(entryPath, seen));
    } else if (stats.isFile()) {
      found.push(entryPath);
    }
  }
  return found;
}

/**
 * Normalise a path for comparison between the two sides.
 *
 * The record is written from the paths electron-builder constructs; the walk builds its own from the
 * CLI argument. Both start from the same working directory today, so this is belt-and-braces rather
 * than a fix for an observed failure — but Windows filesystems are case-insensitive, so two spellings
 * of the same file are the same file, and a case-sensitive compare would report *every* binary as
 * never offered while pointing the reader at electron-builder's walk roots, which would not be the
 * problem.
 *
 * It does not normalise junctions, 8.3 short names or `\\?\` prefixes; nothing in the current build
 * produces those on either side.
 *
 * @param {string} filePath
 * @param {string} [platform] overridable so both branches are testable off Windows
 * @returns {string}
 */
function comparablePath(filePath, platform = process.platform) {
  const resolved = path.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * The set of paths customSign.js recorded, normalised for comparison.
 *
 * @param {string} recordPath
 * @param {string} [platform] overridable so the win32 normalisation is testable off Windows
 * @returns {Set<string>}
 */
function readOfferedPaths(recordPath, platform = process.platform) {
  if (!fs.existsSync(recordPath)) {
    throw new Error(
      `no dry-run record at ${recordPath}. The build must run with ENABLE_SIGNING=true and ` +
        'SIGNING_DRY_RUN set to this path, or nothing proves electron-builder ever offered these ' +
        'binaries to scripts/customSign.js.'
    );
  }
  const offered = fs
    .readFileSync(recordPath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    // Not `.map(comparablePath)` — map passes (element, index, array), so the index would land in
    // the platform parameter and silently disable the win32 normalisation on this side only.
    .map((line) => comparablePath(line, platform));

  if (offered.length === 0) {
    throw new Error(`the dry-run record at ${recordPath} is empty — the signing hook was never called.`);
  }
  return new Set(offered);
}

function main() {
  const [targetArg, recordArg] = process.argv.slice(2);
  const target = path.resolve(targetArg ?? path.join('dist', 'win-unpacked'));
  const recordPath = path.resolve(recordArg ?? path.join('dist', 'offered-for-signing.txt'));

  if (!fs.existsSync(target)) {
    console.error(`Directory not found: ${target}`);
    console.error('Run `npm run package` on Windows first.');
    process.exit(1);
  }

  let offered;
  try {
    offered = readOfferedPaths(recordPath);
  } catch (error) {
    console.error(`Windows signing coverage check FAILED: ${error.message}`);
    process.exit(1);
  }

  const binaries = walk(target).filter(isPortableExecutable);
  if (binaries.length === 0) {
    console.error(`No PE binaries found under ${target} — is this the right directory?`);
    process.exit(1);
  }

  const own = binaries.filter((binary) => isOwnBinary(binary));
  const failures = [];
  if (own.length === 0) {
    failures.push(
      'none of the shipped binaries matches OWN_EXE_REGEX in scripts/customSign.js, so nothing would ' +
        'be signed. Update the regex to match the product name.'
    );
  }
  for (const binary of own) {
    if (!offered.has(comparablePath(binary))) {
      failures.push(
        `${path.relative(target, binary)}: this is ours and should be signed, but electron-builder never ` +
          'offered it to the signing hook, so it would ship unsigned.'
      );
    }
  }

  // The installer and uninstaller are offered from the directory that holds the unpacked tree.
  const distDir = comparablePath(path.dirname(target));
  const installers = [...offered].filter((offeredPath) => path.dirname(offeredPath) === distDir);
  if (installers.length === 0) {
    failures.push(`nothing was offered from ${path.dirname(target)}, so the installer would not be signed.`);
  }
  for (const installer of installers) {
    if (!isOwnBinary(installer)) {
      failures.push(
        `${path.basename(installer)}: offered next to the unpacked tree (the installer or uninstaller), but ` +
          'its name does not match OWN_EXE_REGEX in scripts/customSign.js, so it would ship unsigned.'
      );
    }
  }

  console.log(`Ours, signed (${own.length + installers.length}):`);
  for (const installer of installers) {
    console.log(`  ${path.basename(installer)}`);
  }
  for (const binary of own) {
    console.log(`  ${path.relative(target, binary)}`);
  }
  console.log(`Third-party PEs, shipped as their vendors published them: ${binaries.length - own.length}`);

  if (failures.length > 0) {
    console.error(`Windows signing coverage check FAILED (${failures.length}):`);
    for (const failure of failures) {
      console.error(`  - ${failure}`);
    }
    process.exit(1);
  }

  console.log('Windows signing coverage OK: every one of our own binaries reaches the signing hook.');
}

if (require.main === module) {
  main();
}

module.exports = { readOfferedPaths, isPortableExecutable, walk, comparablePath };
