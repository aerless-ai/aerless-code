# Code-signing readiness (aerless-code)

Status as of 2026-12-01. This document describes what signing needs; it does not
sign anything and no certificate exists yet.

## Current state

- `.github/workflows/build.yml` builds all 12 standalone CLI binaries on
  `ubuntu-latest` with `bun build --compile` and uploads them to the draft release.
  There is **no** `codesign`, `notarize`, `signtool` or Authenticode step anywhere in
  `.github/workflows/` (checked with a grep for those terms; the only match is the
  word "signed" in a comment in `release.yml`).
- `.github/workflows/release.yml` only creates the empty draft release.
- `gh secret list --repo aerless-ai/aerless-code` returns **no secrets**, so no
  signing credential is configured. macOS binaries therefore run ad hoc-signed only,
  and Windows binaries are unsigned (SmartScreen warning on first run).
- macOS binaries built on Linux cannot be signed or notarized in place: `codesign`
  and `notarytool` need a macOS runner. Windows Authenticode needs Windows tooling
  (`signtool`) or `osslsigncode` on Linux.

## Required Apple credentials

| What | Exact value |
| --- | --- |
| Certificate type | **Developer ID Application** (not "Apple Development", not "Mac App Distribution"). Requires a paid Apple Developer Program membership. |
| Secret name (certificate) | `CSC_LINK` — base64 of the exported `.p12` |
| Secret name (password) | `CSC_KEY_PASSWORD` |
| Notarization | `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` (app-specific password from appleid.apple.com) |

Alternative notarization credential: an App Store Connect API key
(`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`). Pick one scheme and keep it.

## Required Windows credentials

| What | Exact value |
| --- | --- |
| Certificate type | **Authenticode code-signing certificate** (OV minimum, **EV** recommended: EV plus a warmed reputation avoids SmartScreen warnings fastest). Must be exportable as `.pfx` for CI use; hardware-token-only certs need a cloud signing service instead (Azure Trusted Signing or SignPath). |
| Secret name (certificate) | `WIN_CSC_LINK` — base64 of the `.pfx` |
| Secret name (password) | `WIN_CSC_KEY_PASSWORD` |
| Optional | `AERLESS_WINDOWS_PUBLISHER` — publisher name shown by `signtool` and the installer |

## Where to set them

GitHub → `aerless-ai/aerless-code` → Settings → Secrets and variables → Actions →
New repository secret. Use the same names as the desktop repo
(`aerless-ai/aerless-desktop`) so one set of credentials serves both. Never commit
the `.p12`/`.pfx` or its password.

## What has to change in the workflow once credentials exist

1. Split the build: keep `ubuntu-latest` for Linux, add a `macos-latest` job that
   `codesign --force --options runtime --timestamp` each darwin binary and notarizes
   the archive (`xcrun notarytool submit --wait` + `xcrun stapler staple`), and a
   `windows-latest` job that runs `signtool sign /fd sha256 /tr <timestamp-url> /td sha256`.
2. Gate each signing step on the secret being present, so builds stay green while
   the certificates are missing.

## Verification commands

macOS (on the downloaded artifact):

```sh
codesign --verify --strict --verbose=2 ./aerless-code-darwin-arm64
codesign -dv --verbose=4 ./aerless-code-darwin-arm64   # expect "Developer ID Application: ..."
spctl -a -vvv -t exec ./aerless-code-darwin-arm64      # expect "accepted, Notarized Developer ID"
xcrun stapler validate ./aerless-code-darwin-arm64     # only if the binary itself was stapled
```

Windows (PowerShell):

```powershell
signtool verify /pa /v .\aerless-code-windows-x64.exe
Get-AuthenticodeSignature .\aerless-code-windows-x64.exe | Format-List Status, SignerCertificate
```

## Owner actions

1. Buy/obtain a Developer ID Application certificate (Apple Developer Program).
2. Buy/obtain an Authenticode code-signing certificate (EV recommended).
3. Add the six secrets above to `aerless-ai/aerless-code`.
4. Ask for the workflow change described above; until then the CLI binaries ship unsigned.
