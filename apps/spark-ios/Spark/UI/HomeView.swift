import SwiftUI

struct HomeView: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        @Bindable var app = app
        NavigationStack(path: $app.path) {
            HStack(spacing: 0) {
                // One computer needs no switcher; Settings adds another.
                if app.connections.count > 1 {
                    ComputerRail()
                    Rectangle().fill(Palette.hairline).frame(width: 1).ignoresSafeArea()
                }
                if let model = app.selected {
                    ChannelList(model: model).id(model.connection.id)
                } else {
                    Spacer()
                }
            }
            .background(Palette.background.ignoresSafeArea())
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: Route.self) { route in
                switch route {
                case let .channel(environmentId, threadId):
                    if let model = app.environments[environmentId] {
                        ChatView(model: model, thread: model.thread(threadId))
                    }
                case let .team(environmentId):
                    if let model = app.environments[environmentId] {
                        TeamView(model: model, team: model.team)
                    }
                case let .inbox(environmentId):
                    if let model = app.environments[environmentId] {
                        InboxReviewView(model: model, inbox: model.inbox)
                    }
                }
            }
        }
    }
}

/// Every paired computer, down the left edge.
struct ComputerRail: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        ScrollView(showsIndicators: false) {
            VStack(spacing: Space.m) {
                ForEach(app.connections) { connection in
                    let selected = app.selectedId == connection.id
                    let label = app.environments[connection.id]?.label ?? connection.label
                    Button {
                        app.selectedId = connection.id
                        app.path = []
                    } label: {
                        Text(initials(label))
                            .font(.spark(15, .semibold))
                            .foregroundStyle(selected ? Palette.primary : Palette.secondary)
                            .frame(width: 44, height: 44)
                            .background(selected ? Palette.card : Palette.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .stroke(selected ? Palette.primary.opacity(0.35) : Palette.hairline, lineWidth: selected ? 1.5 : 1)
                            )
                    }
                    .buttonStyle(PressStyle())
                    .frame(maxWidth: .infinity)
                    .overlay(alignment: .leading) {
                        if selected {
                            Capsule().fill(Palette.primary).frame(width: 4, height: 24).offset(x: -2)
                        }
                    }
                    .accessibilityLabel(label)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
                Button { app.sheet = .pairing } label: {
                    Image(systemName: "plus")
                        .font(.spark(17, .medium))
                        .foregroundStyle(Palette.secondary)
                        .frame(width: 44, height: 44)
                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Palette.hairline))
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel("Connect a computer")
            }
            .padding(.vertical, Space.l)
        }
        .frame(width: 64)
        .background(Palette.rail.ignoresSafeArea())
    }

    private func initials(_ label: String) -> String {
        let words = label
            .replacingOccurrences(of: "’s", with: "")
            .replacingOccurrences(of: "'s", with: "")
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber })
        let letters = words.prefix(2).compactMap(\.first).map(String.init).joined()
        return letters.isEmpty ? "S" : letters.uppercased()
    }
}

/// One computer's channels: `#team`, then its agents.
struct ChannelList: View {
    let model: EnvironmentModel
    @Environment(AppModel.self) private var app

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                header
                    .padding(.horizontal, Space.l)
                    .padding(.top, Space.l)
                    .padding(.bottom, Space.l)

                if let failure = model.failure, failure == .signedOut || model.home == nil {
                    FailureCard(failure: failure)
                        .padding(.horizontal, Space.l)
                        .padding(.bottom, Space.m)
                }

                if !model.inbox.items.isEmpty {
                    InboxRow(model: model, inbox: model.inbox)
                        .padding(.horizontal, Space.s)
                }

                TeamRow(model: model)
                    .padding(.horizontal, Space.s)

                Text("Agents")
                    .font(.sparkCaption)
                    .foregroundStyle(Palette.muted)
                    .padding(.horizontal, Space.l)
                    .padding(.top, Space.xl)
                    .padding(.bottom, Space.s)

                if let home = model.home {
                    if home.agents.isEmpty {
                        Text("No agents on this computer yet. Create one in Solla Code › Agents.")
                            .font(.sparkCaption)
                            .foregroundStyle(Palette.secondary)
                            .padding(.horizontal, Space.l)
                    }
                    ForEach(AgentList.ordered(home.agents)) { agent in
                        NavigationLink(value: Route.channel(environmentId: model.connection.id, threadId: agent.threadId)) {
                            AgentRow(
                                agent: agent,
                                unreadCount: model.unreadCount(agent),
                                cleared: ClearedChats.cutoff(environmentId: model.connection.id, threadId: agent.threadId)
                            )
                        }
                        .buttonStyle(RowStyle())
                        .padding(.horizontal, Space.s)
                    }
                } else if model.failure == nil {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, Space.xl)
                }
            }
            .padding(.bottom, Space.xxl)
        }
        .refreshable {
            await model.refreshHome()
            await model.inbox.refresh()
        }
        .task { if model.home == nil { await model.refreshHome() } }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: Space.m) {
            VStack(alignment: .leading, spacing: 2) {
                Text(model.label)
                    .font(.spark(22, .semibold))
                    .foregroundStyle(Palette.primary)
                    .lineLimit(1)
                LiveLine(state: model.live)
            }
            Spacer(minLength: 0)
            Button { app.sheet = .settings } label: {
                Image(systemName: "gearshape")
                    .font(.spark(17))
                    .foregroundStyle(Palette.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Settings")
        }
    }
}

struct LiveLine: View {
    let state: LiveState
    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(state == .live ? Palette.positive : Palette.muted)
                .frame(width: 6, height: 6)
            Text(text).font(.sparkCaption).foregroundStyle(Palette.muted)
        }
    }

    private var text: String {
        switch state {
        case .live: return "Connected"
        case .connecting: return "Connecting"
        case let .offline(reason): return reason
        }
    }
}

struct FailureCard: View {
    let failure: SparkError
    @Environment(AppModel.self) private var app

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            Text(failure.localizedDescription)
                .font(.sparkCaption)
                .foregroundStyle(Palette.primary)
                .fixedSize(horizontal: false, vertical: true)
            if failure == .signedOut {
                Button("Pair again") { app.sheet = .pairing }
                    .font(.spark(14, .semibold))
                    .foregroundStyle(Palette.goldInk)
            }
        }
        .padding(Space.m)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Palette.hairline))
    }
}

/// A list row: a quiet surface step under the finger.
struct RowStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(configuration.isPressed ? Palette.raised : Color.clear)
            )
            .contentShape(Rectangle())
    }
}

struct TeamRow: View {
    let model: EnvironmentModel

    var body: some View {
        let unread = model.teamUnread
        NavigationLink(value: Route.team(environmentId: model.connection.id)) {
            HStack(spacing: Space.m) {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(Palette.raised)
                    .overlay(Image(systemName: "number").font(.spark(17, .medium)).foregroundStyle(Palette.secondary))
                    .frame(width: 40, height: 40)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline) {
                        Text("team").font(.sparkName).foregroundStyle(Palette.primary)
                        Spacer(minLength: Space.s)
                        if let latest = model.home?.latestTeamEntryAt {
                            Text(SparkDate.short(SparkDate.parse(latest)))
                                .font(.sparkMeta)
                                .foregroundStyle(unread ? Palette.primary : Palette.muted)
                        }
                    }
                    HStack(alignment: .top, spacing: Space.s) {
                        Text(unread ? "Your agents talked to each other" : "Posts, pings and agent chatter")
                            .font(.sparkCaption)
                            .foregroundStyle(unread ? Palette.primary : Palette.secondary)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        if unread { UnreadDot() }
                    }
                }
            }
            .padding(.horizontal, Space.s)
            .padding(.vertical, Space.s)
            .accessibilityElement(children: .combine)
        }
        .buttonStyle(RowStyle())
    }
}

struct AgentRow: View {
    let agent: SparkAgent
    /// Replies waiting for you to read them.
    let unreadCount: Int
    private var unread: Bool { unreadCount > 0 }
    /// When the person cleared this chat; an older last message is not shown.
    var cleared: Date?

    private var visibleLast: SparkMessage? {
        guard let last = agent.lastMessage else { return nil }
        if let cleared, last.date < cleared { return nil }
        return last
    }
    @ScaledMetric(relativeTo: .body) private var avatar: CGFloat = 40

    var body: some View {
        HStack(alignment: .top, spacing: Space.m) {
            AgentOrb(agentId: agent.vmAgentId, avatarColor: agent.avatarColor, isOrchestrator: agent.isOrchestrator, size: min(avatar, 52), status: agent.status)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline) {
                    Text(agent.name)
                        .font(.sparkName)
                        .foregroundStyle(agent.status == .stopped ? Palette.muted : Palette.primary)
                        .lineLimit(1)
                    Spacer(minLength: Space.s)
                    if let last = visibleLast {
                        Text(SparkDate.short(last.date)).font(.sparkMeta).foregroundStyle(unread ? Palette.primary : Palette.muted)
                    }
                }
                HStack(alignment: .top, spacing: Space.s) {
                    preview
                    Spacer(minLength: 0)
                    if unread { UnreadBadge(count: unreadCount) }
                }
            }
        }
        .padding(.horizontal, Space.s)
        .padding(.vertical, Space.s)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var preview: some View {
        switch agent.status {
        case .working:
            Text(agent.activity ?? "Working").font(.sparkCaption).foregroundStyle(Palette.secondary).lineLimit(1)
        case .waiting:
            Text("Waiting on you").font(.sparkCaption).foregroundStyle(Palette.goldInk).lineLimit(1)
        default:
            if let last = visibleLast {
                (Text(last.author.kind == .you ? "You: " : "").foregroundStyle(Palette.muted)
                    + Text(last.previewText).foregroundStyle(Palette.secondary))
                    .font(.sparkCaption)
                    .lineLimit(2)
            } else {
                Text("No messages yet").font(.sparkCaption).foregroundStyle(Palette.muted).lineLimit(1)
            }
        }
    }
}

/// Something new you haven't opened yet: the one gold mark in a list.
struct UnreadDot: View {
    var body: some View {
        Circle().fill(Palette.gold).frame(width: 8, height: 8).padding(.top, 5)
            .accessibilityLabel("Unread")
    }
}

/// How many replies wait for you, in the same gold as the unread dot.
struct UnreadBadge: View {
    let count: Int

    var body: some View {
        Text(AgentList.badgeText(count))
            .font(.spark(12, .bold))
            .monospacedDigit()
            .foregroundStyle(Palette.onGold)
            .padding(.horizontal, 6)
            .frame(minWidth: 20, minHeight: 20)
            .background(Palette.gold, in: Capsule())
            .accessibilityLabel(count == 1 ? "1 unread reply" : "\(AgentList.badgeText(count)) unread replies")
    }
}
