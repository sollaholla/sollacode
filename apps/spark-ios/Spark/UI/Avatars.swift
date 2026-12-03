import SwiftUI
import UIKit

/// Solla's agent orbs: a galaxy sealed in glass, rendered ahead of time as
/// three stacked images. Same list and order as `AGENT_ORBS` in
/// packages/client-runtime/src/state/agentAppearance.ts, so an agent looks the
/// same in Spark as in Solla Code.
enum Orbs {
    static let names = [
        "orion", "abyss", "ember", "aurora", "saturn", "rosette", "maelstrom", "nova",
        "siren", "solstice", "glacier", "verdant", "tempest", "pulsar", "cobalt", "crimson",
    ]

    /// The same stable pick as `agentIdentitySeed` when an agent has no stored color.
    static func seed(_ agentId: String) -> UInt32 {
        var hash: UInt32 = 2_166_136_261
        for unit in agentId.utf16 {
            hash = (hash ^ UInt32(unit)) &* 16_777_619
        }
        hash = (hash ^ (hash >> 16)) &* 0x85EB_CA6B
        hash = (hash ^ (hash >> 13)) &* 0xC2B2_AE35
        return hash ^ (hash >> 16)
    }

    static func name(agentId: String, avatarColor: Int?) -> String {
        if let avatarColor, avatarColor >= 0 { return names[avatarColor % names.count] }
        return names[Int(seed(agentId) % UInt32(names.count))]
    }

    private static var cache: [String: UIImage] = [:]

    static func layer(_ orb: String, _ layer: String) -> UIImage? {
        let key = "\(orb)-\(layer)"
        if let cached = cache[key] { return cached }
        guard let path = Bundle.main.path(forResource: key, ofType: "webp"),
              let image = UIImage(contentsOfFile: path) else { return nil }
        cache[key] = image
        return image
    }
}

/// An agent's face, with the ember in its corner when there is a status to show.
struct AgentOrb: View {
    let agentId: String
    let avatarColor: Int?
    var isOrchestrator = false
    var size: CGFloat = 40
    var status: AgentStatus?

    var body: some View {
        ZStack {
            if isOrchestrator {
                OrchestratorMark(size: size)
            } else {
                let orb = Orbs.name(agentId: agentId, avatarColor: avatarColor)
                ForEach(["deep", "dust", "glass"], id: \.self) { layer in
                    if let image = Orbs.layer(orb, layer) {
                        Image(uiImage: image).resizable().interpolation(.high)
                    }
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .overlay(alignment: .bottomTrailing) {
            if let status, status != .stopped {
                Ember(status: status, size: max(13, size * 0.34))
                    .offset(x: size * 0.05, y: size * 0.05)
            }
        }
        .accessibilityHidden(true)
    }
}

/// The orchestrator's own mark: black glass with a gold ring, never an agent's.
struct OrchestratorMark: View {
    let size: CGFloat
    var body: some View {
        ZStack {
            Circle().fill(Color(UIColor(hex: 0x0C0B0A)))
            Circle().strokeBorder(Palette.gold.opacity(0.9), lineWidth: max(1.5, size * 0.06))
                .padding(size * 0.16)
            Circle().fill(Palette.gold).frame(width: size * 0.16, height: size * 0.16)
        }
    }
}

/// Spark's signature mark: lit while an agent works, a ring while it waits
/// on you, dim when idle. Static: nothing here loops.
struct Ember: View {
    let status: AgentStatus
    var size: CGFloat = 10

    var body: some View {
        ZStack {
            Circle().fill(Palette.background)
            switch status {
            case .working:
                Circle().fill(Palette.gold).padding(size * 0.2)
            case .waiting:
                Circle().strokeBorder(Palette.gold, lineWidth: size * 0.2).padding(size * 0.16)
            case .idle:
                Circle().fill(Palette.muted.opacity(0.6)).padding(size * 0.3)
            case .stopped:
                EmptyView()
            }
        }
        .frame(width: size, height: size)
    }
}

/// Anyone who isn't one of the host's agents: you, or another chat.
struct AuthorAvatar: View {
    let author: SparkAuthor
    var size: CGFloat = 36

    var body: some View {
        switch author.kind {
        case .agent:
            AgentOrb(
                agentId: author.vmAgentId ?? author.threadId ?? author.name,
                avatarColor: author.avatarColor,
                isOrchestrator: author.vmAgentId == nil,
                size: size
            )
        case .you:
            Circle()
                .fill(Palette.raised)
                .overlay(Text("You").font(.system(size: size * 0.3, weight: .semibold)).foregroundStyle(Palette.secondary))
                .frame(width: size, height: size)
        case .chat:
            RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
                .fill(Palette.raised)
                .overlay(Image(systemName: "number").font(.system(size: size * 0.4, weight: .medium)).foregroundStyle(Palette.muted))
                .frame(width: size, height: size)
        }
    }
}

extension AgentStatus {
    var label: String {
        switch self {
        case .working: return "Working"
        case .waiting: return "Waiting on you"
        case .idle: return "Idle"
        case .stopped: return "Stopped"
        }
    }
}
