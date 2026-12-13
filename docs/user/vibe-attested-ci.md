# Attested CI for Vibe reviews

Attested CI is off by default. Use it for a suite that needs a licensed host or GPU. The CI host can run Windows independently of the Solla server. Vibe never runs the suite, opens a checkout artifact or contacts a key service. Reviewers can inspect signed results through their existing restricted MCP connection.

## Owner setup

Only an administrator acting for the project owner should edit the trust file. Keep the signing key on the independent attester, inaccessible to the build and test process. The attester must independently check out the full commit, control the suite, validate the result files, compute their SHA-256 hashes and confirm which criterion the suite proves. Never sign builder-provided results or let repository code select the key, criterion or suite.

Use a dedicated system directory on the Solla server outside all repositories. The directory is `/private/etc/solla-vibe-ci` on macOS, `/etc/solla-vibe-ci` on other Unix systems and `C:\Windows\System32\solla-vibe-ci` on Windows. Keep the directory and files read-only to Solla and all agents. On Unix the system directory, its parent and files must belong to root with no group or other write permission. On Windows use the protected system directory with administrator-only write ACLs. Run agents without administrative privileges. Use regular files with no links and publish each complete file by atomic rename. Never give the receipt producer write access to trust settings.

Use the lowercase SHA-256 hex digest of the UTF-8 Solla project ID as the filename prefix. For example, compute the prefix with `printf %s studio | shasum -a 256` for the fictional project ID `studio`. The owner manually adds a single vetted attester in `<prefix>.json` (maximum 1 KiB). Replace the placeholder with standard padded base64 of the 32 raw Ed25519 public key bytes verified out of band. No command, receipt or agent can enroll a key.

```text
{"enabled":true,"project":"studio","attester":"lab","publicKey":"REPLACE_WITH_OWNER_VERIFIED_PUBLIC_KEY"}
```

Remove the file or change `enabled` to false to disable CI. Replace the public key manually to rotate it. Missing or invalid trust yields **unsupported**. Pending approvals and releases recheck current trust and receipts. Keep the bundle available and unchanged through release. Previously recorded evidence stays in review history.

## Publishing a round

Use the active review prompt's 24-character revision token and numbered criteria, and the review's full Git commit from item detail. A new round or changed brief needs new evidence. Projects without a reviewed commit cannot use this source.

The administrator publishes `<prefix>-<revision>.json` as an array of 1 to 32 envelopes, at most 48 KiB total and 8 KiB per envelope. Both files require compact UTF-8 JSON without BOM, escapes, extra whitespace or trailing newline. Use the field order shown. Each envelope is `{"payload":<object>,"signature":"<base64>"}`. Here is a fictional payload.

```text
{"attester":"lab","project":"studio","revision":"0123456789abcdef01234567","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","criterion":"C1","suite":"smoke","host":"gpu-1","tools":[{"name":"Unity","version":"6000.1"}],"started":"2026-12-13T11:00:00.000Z","ended":"2026-12-13T11:10:00.000Z","exit":0,"passed":6,"failed":0,"skipped":0,"artifacts":[{"name":"results.xml","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}
```

Sign the UTF-8 bytes of `"solla-vibe-ci-v1\n" + JSON.stringify(payload)` using Ed25519. The prefix ends in one LF byte. Encode the 64 signature bytes as standard padded base64. Serialize the array with `JSON.stringify`. Use lowercase hex for full Git IDs (40 or 64 digits) and artifact hashes (64 digits). The signature protects the hashes. Vibe does not fetch or hash the underlying artifacts.

Use public aliases for the host and tool names. Identifiers and versions use 1 to 96 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit. Include 1 to 16 uniquely named tools and 1 to 32 uniquely named artifacts. Report integer test counts from 0 through 10 million. Times must be ordered UTC timestamps with milliseconds. Future results, results over 24 hours old, nonzero exit codes, failures, skips or no passing tests block the check. Invalid signatures, unknown fields and duplicate criteria invalidate the bundle.

## Reviewing

Call `vibe_ci_receipts` without arguments to list verified receipts and blockers. Pass `{"criterion":"C1"}` to inspect the envelope, digest and key fingerprint. Confirm the suite covers the criterion. In `vibe_submit_review`, use `source` of `attested-ci`, `status` of `passed`, and the exact returned envelope digest as `artifact`. Describe the suite in `steps` and the observed counts in `result`. The 64 KiB review limit includes the attached envelopes. Use independent reviewer evidence for other criteria and all graphics captures.

The review card shows **Attested CI**, the criterion and the first 12 hex digits of the public key's SHA-256 fingerprint. Full envelopes and fingerprints are saved with the review and available through item detail.
