# Attested CI for Vibe reviews

Attested CI is off by default. A licensed Windows GPU runner can sign results for a Unix Solla server. Windows servers return **unsupported** before file access because Vibe cannot verify Windows ACLs.

## Owner setup

Keep signing keys isolated from builds and tests. The attester must check out the exact commit, control the suite, verify criterion coverage and hash actual results independently. Never sign builder reports.

On the server use `/private/etc/solla-vibe-ci` (macOS) or `/etc/solla-vibe-ci` (other Unix), outside all repositories. Require root ownership and no group or other write access on the directory, parent and files. Run Solla and agents unprivileged. Publish regular files by atomic rename without links. Keep receipt producers out of trust settings.

Only the owner enrolls an attester. Manually create `<prefix>.json` (≤1 KiB) using the lowercase SHA-256 hex of the UTF-8 project ID as prefix. Replace the placeholder with padded base64 of the 32 raw Ed25519 public key bytes verified out of band.

```text
{"enabled":true,"project":"studio","attester":"lab","publicKey":"REPLACE_WITH_OWNER_VERIFIED_PUBLIC_KEY"}
```

Delete the file or set `enabled` to false to revoke trust. Rotate keys manually. Approval and release recheck trust and receipts, so retain unchanged bundles through release. Revocation preserves history.

## Publishing a round

Use the review prompt’s 24-digit hex revision and criterion ID with the full Git commit from item detail. New rounds or brief edits require fresh evidence.

Publish `<prefix>-<revision>.json` as an array of 1–32 envelopes (≤48 KiB total, ≤8 KiB each). Both files use compact UTF-8 JSON in the order shown without BOM, escapes, whitespace or trailing newline. Each envelope is `{"payload":<object>,"signature":"<base64>"}`. Example payload

```text
{"attester":"lab","project":"studio","revision":"0123456789abcdef01234567","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","criterion":"C1","suite":"smoke","host":"gpu-1","tools":[{"name":"Unity","version":"6000.1"}],"started":"2026-12-13T11:00:00.000Z","ended":"2026-12-13T11:10:00.000Z","exit":0,"passed":6,"failed":0,"skipped":0,"artifacts":[{"name":"results.xml","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}
```

Sign the UTF-8 bytes of `"solla-vibe-ci-v1\n" + JSON.stringify(payload)` using Ed25519. The prefix ends in one LF byte. Encode the 64 signature bytes as standard padded base64. Serialize the array with `JSON.stringify`. Use lowercase hex for full Git IDs (40 or 64 digits) and artifact hashes (64 digits). The signature protects the hashes. Vibe does not fetch or hash the underlying artifacts.

Use public aliases for the host and tool names. Identifiers and versions use 1 to 96 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit. Include 1 to 16 uniquely named tools and 1 to 32 uniquely named artifacts. Report integer test counts from 0 through 10 million. Times must be ordered UTC timestamps with milliseconds. Future results, results over 24 hours old, nonzero exit codes, failures, skips or no passing tests block the check. Invalid signatures, unknown fields and duplicate criteria invalidate the bundle.

## Reviewing

List signed receipts and blockers with `vibe_ci_receipts`. Pass `{"criterion":"C1"}` to inspect. Confirm suite coverage. Submit `source` of `attested-ci`, `status` of `passed`, the envelope digest as `artifact`, suite in `steps` and counts in `result`. The 64 KiB review limit includes envelopes. Other criteria and graphics captures require reviewer evidence.

The review card shows **Attested CI**, the criterion and the first 12 hex digits of the public key's SHA-256 fingerprint. Full envelopes and fingerprints are saved with the review and available through item detail.
