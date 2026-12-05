## Local Development

On macOS, `electron-builder` will autodiscover a valid keychain entry to sign and notarize. You likely do not want this for local development.

To disable it, set the following environment variable to false in your local `.env` file:

```.env
# Disable codesigning in local development.
# This prevents electron-builder from checking keychain for a signing cert.
CSC_IDENTITY_AUTO_DISCOVERY=false
```

The `.env.sample` file already has this set; you can copy it to `.env` in your local repo.

## Production

For signed production builds in CI, some env vars must be set as secrets in the `code-signing` environment.

### macOS

We use this GH action to create the appropriate keychain entry in CI:

- https://github.com/Apple-Actions/import-codesign-certs

The repo contains helpful instructions to prepare the certificate env vars below.

- `APPLE_ID`: The Apple ID of the Apple Developer account to use for code signing.
- `APPLE_APP_SPECIFIC_PASSWORD`: The app-specific password for the Apple ID.
  - See https://support.apple.com/en-us/102654 for more information
- `APPLE_TEAM_ID`: The Team ID for the Apple Developer account.
- `APPLE_CERT_FILE_B64`: The Apple certificate encoded as b64.
- `APPLE_CERT_FILE_PASSWORD`: The password for the Apple certificate.

### Windows

Windows builds are code-signed by [OSSign](https://ossign.org)'s hosted infrastructure.
The signing certificate lives only at OSSign and is **never** exposed to this repository.

The `build-windows` job in `.github/workflows/build-and-sign.yml` does not build or sign
Windows locally. It fires a `dispatch_only` request via `ossign/actions/workflow/dispatch` to
trigger the "Build and Sign" workflow in our OSSign-hosted repo (`OSSign/invoke-ai-launcher`),
then hands the returned workflow id to `.github/workflows/wait-signature.yml`. Because OSSign's
signing waits on a manual reviewer approval that can take hours, that wait loop polls
asynchronously (using the `Signatures` environment's Wait timer) instead of holding a runner;
when signing completes it downloads the signed artifacts and attaches them to the tag's GitHub
Release. The hosted workflow checks out this repo at the release ref, runs `npm run package`
with `ENABLE_SIGNING=true`, and signs our own binaries via `scripts/customSign.js`, which delegates
to the [`@ossign/ossign`](https://www.npmjs.com/package/@ossign/ossign) CLI using the
certificate config (`OSSIGN_CONFIG`) that OSSign provisions in that repo.

See [`.github/ossign/README.md`](.github/ossign/README.md) for the full architecture (including
the `Signatures` environment setup). The OSSign-side workflow itself lives in the
[`OSSign/invoke-ai-launcher`](https://github.com/OSSign/invoke-ai-launcher) repo.

Two **repo-level** secrets must be set (OSSign provides the values). They are repo-level rather
than environment-scoped because both `build-windows` (no environment) and `wait-signature.yml`
(the `Signatures` environment) need them:

- `OSSIGN_USER`: the OSSign username used to authenticate the dispatch request.
- `OSSIGN_TOKEN`: the OSSign API token used to authenticate the dispatch request.

> The certificate config (`OSSIGN_CONFIG`) is **not** stored here — it lives in the `OSSign`
> environment of `OSSign/invoke-ai-launcher`.

To debug the signer locally, set `OSSIGN_CONFIG` (raw JSON/YAML) or `OSSIGN_CONFIG_BASE64`
(base64-encoded) in your environment and run with `ENABLE_SIGNING=true`. Signing is otherwise
a no-op, since `ENABLE_SIGNING` gates the custom signer in `electron-builder.config.ts`.

#### What gets signed

**Only our own binaries:** the NSIS installer, the NSIS uninstaller, and the main
`Invoke Community Edition.exe`. OSSign signs a project's own code, not binaries other vendors built,
so everything a dependency ships (node-pty, Electron's DLLs, `uv.exe`) goes out exactly as its vendor
published it. `scripts/customSign.js` matches the **file name** against `OWN_EXE_REGEX`, never the full
path, so a third-party binary cannot qualify by sitting under a directory named after the product.

From v1.8.3 to v1.9.x we signed every unsigned bundled binary (see
[#148](https://github.com/invoke-ai/launcher/issues/148)); that was withdrawn because OSSign does not
sign third-party code.

The trade-off: Windows Smart App Control refuses to `CreateProcess` an unsigned binary, and #148 was
exactly that — node-pty's unsigned `winpty-agent.exe`. So the launcher keeps node-pty on its default
ConPTY backend (`src/lib/pty-utils.ts`), which runs Microsoft-signed binaries; winpty is only a
fallback on Windows builds too old for ConPTY. Before spawning any other unsigned third-party
executable at runtime, check whether its vendor signs it.

#### The coverage check

Signing runs on OSSign's infrastructure, where we never see the logs — so a gap is invisible until a
user hits it. `scripts/checkWindowsSigningCoverage.js` runs in `.github/workflows/build.yml`'s
Windows jobs and checks two things:

**Reachability.** electron-builder only reaches the hook for files matching `shouldSignFile` _and_
sitting under one of the roots `signApp` walks. Rather than reason about that, the PR build runs with
`ENABLE_SIGNING=true` and `SIGNING_DRY_RUN` set, `customSign.js` records every path it was actually
offered and signs nothing, and the check requires each of our own binaries to appear in that record.
The artifacts stay byte-identical to a plain unsigned build.

**The allowlist still matches.** If no shipped binary matches `OWN_EXE_REGEX` — for instance after a
product rename — nothing would be signed, so the check fails. The installer and uninstaller get the
same check from the dry-run record: their names come from `artifactName` and package.json `name`
rather than the product name, so each binary offered from `dist/` must match too.

A dry run signs nothing, so `customSign.js` refuses to start when `SIGNING_DRY_RUN` and
`OSSIGN_CONFIG`/`OSSIGN_CONFIG_BASE64` are both set — honouring the dry run there would ship a
release unsigned with no error and no CI signal. Worth knowing because `npm run package` loads
`.env` into the environment, so the variable has a way of arriving unintended.

The check runs on pushes to `main`, on pull requests, and on `v*` tags — the last so that a coverage
regression is caught when a release is cut, not only when the PR landed. It cannot run inside the
release build itself: `build-and-sign.yml` hands the Windows build to OSSign's infrastructure and
never builds Windows here.

Two scope limits worth knowing. The walk covers `dist/win-unpacked` (`dist/win-arm64-unpacked` on ARM64), the tree that gets installed;
the NSIS installer lives in `dist/` and the uninstaller is deleted right after signing, so neither is
walked — though both do appear in the dry-run record. And the check proves our binaries are _reachable_, never that OSSign actually produced a
signature; that is structural, since real signing only happens on the release path.
