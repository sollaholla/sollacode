import SwiftUI

/// The Home row for Waiting on you, shown only while something waits.
struct InboxRow: View {
    let model: EnvironmentModel
    let inbox: InboxModel

    var body: some View {
        let items = inbox.items
        NavigationLink(value: Route.inbox(environmentId: model.connection.id)) {
            HStack(spacing: Space.m) {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(Palette.gold.opacity(0.16))
                    .overlay(Image(systemName: "tray.full").font(.spark(17, .medium)).foregroundStyle(Palette.goldInk))
                    .frame(width: 40, height: 40)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline) {
                        Text("Waiting on you").font(.sparkName).foregroundStyle(Palette.primary)
                        Spacer(minLength: Space.s)
                        CountBadge(count: items.count)
                    }
                    if let first = items.first {
                        Text("\(first.askerName): \(first.preview)")
                            .font(.sparkCaption)
                            .foregroundStyle(Palette.secondary)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, Space.s)
            .padding(.vertical, Space.s)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Waiting on you, \(items.count) \(items.count == 1 ? "item" : "items")")
            .accessibilityHint("Review questions and approvals one at a time")
        }
        .buttonStyle(RowStyle())
    }
}

struct CountBadge: View {
    let count: Int
    var body: some View {
        Text("\(count)")
            .font(.spark(12, .semibold).monospacedDigit())
            .foregroundStyle(Palette.onGold)
            .padding(.horizontal, 7)
            .frame(minWidth: 22, minHeight: 22)
            .background(Palette.gold, in: Capsule())
    }
}

/// Waiting on you: every question and approval on this computer, one at a time.
struct InboxReviewView: View {
    let model: EnvironmentModel
    let inbox: InboxModel
    @Environment(AppModel.self) private var app
    /// The item on screen, by id, so answers elsewhere don't jump the view.
    @State private var currentId: String?

    private var items: [SparkInboxItem] { inbox.items }
    private var index: Int? {
        guard !items.isEmpty else { return nil }
        if let currentId, let found = items.firstIndex(where: { $0.id == currentId }) { return found }
        return 0
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Space.l) {
                if let index {
                    let item = items[index]
                    InboxItemCard(item: item, inbox: inbox, position: index + 1, total: items.count)
                        .id(item.id)
                    controls(for: item, at: index)
                } else if inbox.loaded {
                    allClear
                } else if inbox.error == nil {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, Space.xxl)
                }
                if let error = inbox.error {
                    Text(error)
                        .font(.sparkCaption)
                        .foregroundStyle(Palette.negative)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, Space.l)
            .padding(.top, Space.s)
            .padding(.bottom, Space.xxl)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Palette.background)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                HStack(spacing: Space.s) {
                    Image(systemName: "tray.full").font(.spark(15, .medium)).foregroundStyle(Palette.goldInk)
                    Text("Waiting on you").font(.spark(15, .semibold)).foregroundStyle(Palette.primary)
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
            }
        }
        .toolbarBackground(Palette.background, for: .navigationBar)
        .refreshable { await inbox.refresh() }
        .task {
            applyFocus()
            await inbox.refresh()
            applyFocus()
        }
        .onChange(of: inbox.focus) { _, _ in applyFocus() }
        .onChange(of: inbox.loaded) { _, _ in applyFocus() }
        .onChange(of: items.map(\.id)) { old, new in keepPlace(old: old, new: new) }
    }

    @ViewBuilder
    private func controls(for item: SparkInboxItem, at index: Int) -> some View {
        HStack(spacing: Space.s) {
            if items.count > 1 {
                Button {
                    currentId = items[(index + 1) % items.count].id
                } label: {
                    Label("Skip", systemImage: "arrow.right").labelStyle(.titleOnly)
                }
                .buttonStyle(QuietButtonStyle())
                .accessibilityHint("Shows the next item; this one stays waiting")
            }
            if item.agent != nil {
                Button {
                    app.path.append(.channel(environmentId: model.connection.id, threadId: item.threadId))
                } label: {
                    Text("Open chat")
                }
                .buttonStyle(QuietButtonStyle())
                .accessibilityHint("Opens \(item.askerName)'s channel")
            }
        }
    }

    private var allClear: some View {
        VStack(spacing: Space.s) {
            Image(systemName: "checkmark.circle")
                .font(.spark(28, .regular))
                .foregroundStyle(Palette.positive)
            Text("Nothing is waiting on you")
                .font(.sparkHeadline)
                .foregroundStyle(Palette.primary)
            Text("Questions and approvals from any chat on \(model.label) show up here.")
                .font(.sparkCaption)
                .foregroundStyle(Palette.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 80)
        .accessibilityElement(children: .combine)
    }

    /// A notification's item, or the first when it was already answered.
    private func applyFocus() {
        guard let focus = inbox.focus, inbox.loaded else { return }
        currentId = focus.pick(in: items)?.id
        inbox.focus = nil
    }

    /// When the item on screen goes (answered here or elsewhere), show the
    /// one that took its place.
    private func keepPlace(old: [String], new: [String]) {
        guard let currentId, !new.contains(currentId) else { return }
        guard let was = old.firstIndex(of: currentId), !new.isEmpty else {
            self.currentId = new.first
            return
        }
        // The next item after the answered one that is still waiting.
        let after = old[(was + 1)...].first(where: new.contains)
        self.currentId = after ?? new[min(was, new.count - 1)]
    }
}

/// Who is asking and from where, above the card that answers it.
struct InboxItemCard: View {
    let item: SparkInboxItem
    let inbox: InboxModel
    let position: Int
    let total: Int
    @ScaledMetric(relativeTo: .body) private var avatar: CGFloat = 40

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            HStack(alignment: .center, spacing: Space.m) {
                asker
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.askerName)
                        .font(.sparkName)
                        .foregroundStyle(Palette.primary)
                        .lineLimit(2)
                    Text(subtitle)
                        .font(.sparkCaption)
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(2)
                }
                Spacer(minLength: Space.s)
                Text("\(position) of \(total)")
                    .font(.sparkMeta)
                    .foregroundStyle(Palette.muted)
                    .accessibilityLabel("Item \(position) of \(total)")
            }
            .accessibilityElement(children: .combine)
            PendingCard(pending: item.pending, actions: PendingActions(item: item, inbox: inbox))
        }
    }

    private var subtitle: String {
        let kind: String
        switch item.kind {
        case .question: kind = "Question"
        case .approval: kind = "Approval"
        case .actionApproval: kind = "Wants your approval"
        case .contactChange: kind = "Contact suggestion"
        }
        return [kind, item.origin].compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder private var asker: some View {
        let size = min(avatar, 52)
        if let agent = item.agent {
            AgentOrb(
                agentId: agent.vmAgentId ?? item.threadId,
                avatarColor: agent.avatarColor,
                isOrchestrator: agent.vmAgentId == nil,
                size: size
            )
        } else {
            RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
                .fill(Palette.raised)
                .overlay(Image(systemName: "bubble.left").font(.system(size: size * 0.4, weight: .medium)).foregroundStyle(Palette.secondary))
                .frame(width: size, height: size)
                .accessibilityHidden(true)
        }
    }
}
