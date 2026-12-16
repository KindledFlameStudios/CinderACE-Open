# CinderACE — checks and packaging

Run `npm test` with Node.js 24 from the source root. Use a disposable profile
and synthetic content; never commit conversation exports, tokens or profiles.

- Load unpacked per README. On a supported page, open the popup. All formats
  should be available on Download, without login, payment UI or an access check.
- Try Markdown, plain text, HTML, cleaned JSON, both JSONL variants, and direct
  PDF. Check first and last turns. Open the All Formats ZIP and check its seven
  members. Pick an HTML/PDF theme and test a saved preset in side-panel mode.
- Select each cloud provider. PDF should revert to Markdown with an explanation;
  ZIP should be unavailable only at Notion. Switch back to Download to re-enable
  both. Cloud saves require separate provider authorization and a registered
  extension redirect. Verify them only with authorized disposable accounts.
- Compare permissions against release-baseline.json. Check the dated capability
  catalog (platform-catalog.json); do not infer universal coverage from fixtures.

## Build

From the repository root use Windows PowerShell `./scripts/package.ps1` or
`bash package.sh` with Node and zip. Verify the generated archive by running
`node scripts/verify-package.js "dist/<actual-filename>.zip" --write-evidence`.
Only files listed in scripts/package-files.txt belong in the extension ZIP.
Do not upload a source archive or metadata sidecars. Package verification does
not test a real Chrome update, cloud authentication, or Store approval.
