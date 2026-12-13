# Verify Vibe Resume through Codex

Run from the repository root with dependencies, Codex CLI and Playwright Chromium installed. Each run creates a fresh trace. Keep the same file for both tests.

```sh
export TMPDIR="$(mktemp -d "$PWD/node_modules/vibe-trace.XXXXXXXX")"
export VIBE_CODEX_TRACE="$TMPDIR/resume.json"
(cd apps/server && vp test run integration/vibeResume.integration.test.ts) &&
  (cd apps/web && vp test run src/components/chat/VibeResume.browser.tsx)
```

The server test uses an isolated Codex home and a loopback Responses fixture. The real adapter launches Codex. The model response waits until the test reads the running turn and delivery receipt. The board uses folder mode, with Git detection stubbed. Deferring worker startup makes the stop deterministic. The scheduler clock advances across its cancellation grace period. No test writes delivery rows directly.

The browser test replays the persisted starting session and activities, then the running projection. It derives delivery and session state using the web client. It displays a short sample body to keep the generated builder prompt and local paths out of captures. This checks the timeline in Chromium, including at phone width. Native device rendering and hosted model access are separate checks.

## 2026-12-13 regression trace

Node 26.13.0 and Codex CLI 0.177.4 produced the following synthetic run.

| Boundary                   | Observation                                                                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stop before worker startup | Message `vibe:764b8c6f-ca3e-4019-823b-40a9e2286cbf:1` cancelled with no turn ID. Board entered Needs you.                                                                                                           |
| Concurrent board Resume    | One success, one rejected retry. Replacement `vibe:764b8c6f-ca3e-4019-823b-40a9e2286cbf:2` pending with no turn or delivery receipt.                                                                                |
| Codex                      | One adapter `turn.started` event, one model request and one persisted `message.delivered` for the replacement. The receipt, running projection and completed turn shared ID `01a26f9d-fc82-7c71-8049-c9cd1cec7562`. |
| Earlier timeline           | Replaying the starting session against the timeline component from `b513de83c9` at 390 px failed the negative assertion. Both “Queued for Codex” and “Working...” appeared.                                         |
| Updated timeline           | At 390 and 1280 px in both themes, only “Queued for Codex” appeared during startup. Only “Working...” appeared after delivery.                                                                                      |
