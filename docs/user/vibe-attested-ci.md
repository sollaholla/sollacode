# Attested CI for Vibe reviews

Off by default. Runners may use any OS. Verification requires Linux. macOS and Windows servers return **unsupported** before lookup because mode bits cannot establish ACL safety.

## Owner setup

Keep keys isolated from builds. Independently check out the reviewed commit, run the suite and hash actual results. Never sign builder reports.

Use `/etc/solla-vibe-ci` outside repositories on local POSIX storage. Require root ownership and no group or other writes on files, directory and parent. Run agents unprivileged. Atomically replace regular files without links.

Only the owner creates `<prefix>.json` (≤1 KiB). Prefix filenames with lowercase SHA-256 hex of the UTF-8 project ID. Manually pin the verified raw Ed25519 public key (32 bytes, padded base64).

```text
{"enabled":true,"project":"studio","attester":"lab","publicKey":"REPLACE_WITH_OWNER_VERIFIED_PUBLIC_KEY"}
```

Delete or disable to revoke. Rotate manually. Keep bundles unchanged through release for revalidation.

## Publishing a round

Use the prompt’s revision and criterion with the full commit from item detail. Publish `<prefix>-<revision>.json` as an array of 1–32 objects like `{"payload":<object>,"signature":"<base64>"}` (48 KiB total, 8 KiB each). Both files require compact UTF-8 JSON in the order shown without BOM, escapes or whitespace. Example payload

```text
{"attester":"lab","project":"studio","revision":"0123456789abcdef01234567","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","criterion":"C1","suite":"smoke","host":"gpu-1","tools":[{"name":"Unity","version":"6000.1"}],"started":"2026-12-13T11:00:00.000Z","ended":"2026-12-13T11:10:00.000Z","exit":0,"passed":6,"failed":0,"skipped":0,"artifacts":[{"name":"results.xml","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}]}
```

Sign UTF-8 `"solla-vibe-ci-v1\n" + JSON.stringify(payload)` with Ed25519 (one LF after v1). Use padded base64 for signatures and lowercase hex for Git IDs and hashes. Vibe authenticates hashes without fetching artifacts.

Use public aliases matching `[A-Za-z0-9][A-Za-z0-9_.-]{0,95}`, 1–16 tools and 1–32 artifacts. Names and criteria must be unique. Use UTC milliseconds and counts from 0 to 10 million. Only exit 0 with passes, no failures or skips and an end time within the past 24 hours qualifies.

## Reviewing

List with `vibe_ci_receipts`, inspect with `{"criterion":"C1"}`. For matching suites submit source `attested-ci`, kind `execution`, status `passed`, steps, counts and the envelope digest as `artifact`. Graphics require reviewer captures. The 64 KiB review includes envelopes. Item detail retains full evidence behind each **Attested CI** key fingerprint.
