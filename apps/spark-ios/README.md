# Spark for iPhone

Spark is a small native app for texting, pinging and calling the agents on a Solla Code computer.
What it does for people is in [docs/user/spark.md](../../docs/user/spark.md); the host side lives in
`apps/server/src/spark/`.

## Build

The Xcode project is generated with [XcodeGen](https://github.com/yonaskolb/XcodeGen) from
`project.yml`, so it is not committed.

```sh
brew install xcodegen
cp Config/Local.example.xcconfig Config/Local.xcconfig   # your team and bundle id
xcodegen generate
open Spark.xcodeproj
```

`Config/Local.xcconfig` is not committed. It sets `DEVELOPMENT_TEAM` and `SPARK_BUNDLE_ID`, and for
notifications `SPARK_ENTITLEMENTS = Spark/SparkPush.entitlements` and `SPARK_PUSH = YES`. Push and
time-sensitive notifications need a paid Apple developer team; a personal team builds everything
else, and its installs stop opening after seven days.

From the command line, for a connected iPhone:

```sh
xcodebuild -project Spark.xcodeproj -scheme Spark -configuration Release \
  -destination 'id=<device UDID>' -allowProvisioningUpdates -allowProvisioningDeviceRegistration build
xcrun devicectl device install app --device <device id> <DerivedData>/Build/Products/Release-iphoneos/Spark.app
```

Tests: `xcodebuild -scheme Spark -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test`.

## Notifications

Push notifications are not currently enabled on the host. While Spark is open, updates and incoming
calls arrive over its live feed from the computer.

## Simulator checks

Debug builds read two launch arguments so screens can be opened without taps:
`-SparkPairLink "spark://pair?host=…&token=…"` pairs on first launch, and
`-SparkOpen team | channel:<threadId> | agent:<threadId> | settings | ringing:<threadId> | incall:<threadId>` opens a
screen once the agents load. Point them at a throwaway server
(`node apps/server/src/bin.ts --base-dir /tmp/spark-dev --port 38773`), never at real data.

Every build also reads `-SparkClearAllChats YES`, which clears every chat on launch (it hides what
came before; nothing is deleted on the computer). From a Mac:
`xcrun devicectl device process launch --device <device id> <bundle id> -SparkClearAllChats YES`.

## Layout

- `Spark/Model`: the `/api/spark` contract (`API.swift`), the HTTP and live-feed client, pairing and
  Keychain storage, mentions, and the observable state for computers, channels, `#team` and calls.
- `Spark/UI`: the screens. `Theme.swift` holds the palette (warm neutrals, Solla gold), spacing and
  button styles; `Avatars.swift` draws the agents' orbs and the ember status mark.
- `Spark/Resources`: the agent orb images (shared with the phone app), the app icon, the ring sound.
- `tools/make-icon.swift` renders the app icon.
