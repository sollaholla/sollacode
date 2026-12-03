#if DEBUG
import Foundation

/// Simulator runs only: pair and open a screen from launch arguments, so
/// screenshots and checks need no taps. `-SparkPairLink <spark://…>` pairs on
/// first launch; `-SparkOpen team | channel:<threadId> | agent:<threadId> |
/// settings | ringing:<threadId> | incall:<threadId> | pairing | inbox[:<requestId>]` opens a screen
/// once agents load. `-SparkDemoInbox YES` pairs with `DemoHost`, a made-up computer inside the app.
@MainActor
enum DebugLaunch {
    static func run(_ app: AppModel) async {
        let defaults = UserDefaults.standard
        if app.connections.isEmpty, let raw = defaults.string(forKey: "SparkPairLink"), let link = PairingLink.parse(raw) {
            try? await app.pair(link)
        }
        if app.connections.isEmpty, DemoHost.asked {
            try? await app.pair(PairingLink(host: DemoHost.origin, token: "demo"))
        }
        guard let open = defaults.string(forKey: "SparkOpen"), let model = app.selected else { return }
        for _ in 0 ..< 50 where model.home == nil { try? await Task.sleep(nanoseconds: 100_000_000) }
        let environmentId = model.connection.id
        let parts = open.split(separator: ":", maxSplits: 1).map(String.init)
        switch parts.first {
        case "team":
            app.open(.team(environmentId: environmentId))
        case "channel":
            if parts.count == 2 { app.open(.channel(environmentId: environmentId, threadId: parts[1])) }
        case "agent":
            if parts.count == 2, let agent = model.agent(threadId: parts[1]) {
                app.open(.channel(environmentId: environmentId, threadId: parts[1]))
                try? await Task.sleep(nanoseconds: 600_000_000)
                app.sheet = .agent(environmentId: environmentId, vmAgentId: agent.vmAgentId)
            }
        case "settings":
            app.sheet = .settings
        case "ringing", "incall":
            // After the live feed's first call list, which would end a call the computer doesn't know.
            for _ in 0 ..< 50 where model.live != .live { try? await Task.sleep(nanoseconds: 100_000_000) }
            try? await Task.sleep(nanoseconds: 800_000_000)
            if parts.count == 2, let agent = model.agent(threadId: parts[1]) {
                let call = AgentCall(
                    callId: "debug-call", vmAgentId: agent.vmAgentId, direction: .incoming, reason: "question",
                    topic: "The 2.4 release is ready. Ship it to everyone, or keep it in beta another day?",
                    status: "ringing", answeredBy: nil, createdAt: ISO8601DateFormatter().string(from: .now), expiresAt: nil
                )
                let presentation = CallPresentation(environmentId: environmentId, call: call)
                // Silent: a debug ring would play through the Mac's speakers.
                app.ringing = presentation
                if parts.first == "incall" {
                    try? await Task.sleep(nanoseconds: 1_200_000_000)
                    app.answer(presentation)
                }
            }
        case "pairing":
            PairingCoordinator.shared.pending = nil
        case "inbox":
            app.openInbox(environmentId: environmentId, requestId: parts.count == 2 ? parts[1] : nil)
        default:
            break
        }
    }
}
#endif
