import SwiftUI

/// `#team`: your posts and pings, and agents talking to each other, each with
/// the reply it got.
struct TeamView: View {
    let model: EnvironmentModel
    let team: TeamModel
    @Environment(AppModel.self) private var app
    @State private var draft = ""
    /// The id of a post that failed, so sending it again can't post it twice.
    @State private var failedPost: (text: String, id: String)?

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if team.olderCursor != nil {
                    Button(team.loadingOlder ? "Loading…" : "Load earlier") { Task { await team.loadOlder() } }
                        .font(.sparkCaption)
                        .foregroundStyle(Palette.secondary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, Space.m)
                } else if team.loaded {
                    TeamIntro()
                }
                ForEach(Array(team.entries.enumerated()), id: \.element.id) { index, entry in
                    if MessageGrouping.startsDay(entry.date, after: index > 0 ? team.entries[index - 1].date : nil) {
                        DaySeparator(date: entry.date)
                    }
                    TeamEntryView(entry: entry, environmentId: model.connection.id)
                }
                if team.loading && team.entries.isEmpty {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, Space.xxl)
                }
                if let error = team.error {
                    Text(error).font(.sparkCaption).foregroundStyle(Palette.negative).padding(Space.l)
                }
            }
            .padding(.bottom, Space.m)
        }
        .defaultScrollAnchor(.bottom)
        .scrollDismissesKeyboard(.interactively)
        .dismissesKeyboardOnTap()
        .background(Palette.background)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            Composer(
                draft: $draft,
                placeholder: "@mention agents to post",
                agents: model.agents,
                sending: team.posting
            ) { text in
                guard !Mentions.mentioned(in: text, agents: model.agents).isEmpty else {
                    return "Mention at least one agent with @, or @all."
                }
                let id = failedPost?.text == text ? failedPost!.id : UUID().uuidString
                Task {
                    if let problem = await team.post(text, id: id) {
                        team.error = problem
                        failedPost = (text, id)
                        // Keeps what was typed, ready to send again.
                        if draft.isEmpty { draft = text }
                    } else {
                        failedPost = nil
                        team.error = nil
                    }
                }
                return nil
            }
            .background(Palette.background)
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                HStack(spacing: Space.s) {
                    Image(systemName: "number").font(.spark(15, .medium)).foregroundStyle(Palette.secondary)
                    Text("team").font(.spark(15, .semibold)).foregroundStyle(Palette.primary)
                }
            }
        }
        .toolbarBackground(Palette.background, for: .navigationBar)
        .task { await team.refresh() }
        .onAppear {
            app.visibleRoute = .team(environmentId: model.connection.id)
            model.markTeamRead()
        }
        .onChange(of: team.entries.last?.id) { _, _ in model.markTeamRead() }
        .onChange(of: model.home?.latestTeamChatterAt) { _, _ in model.markTeamRead() }
        .onDisappear { if app.visibleRoute == .team(environmentId: model.connection.id) { app.visibleRoute = nil } }
    }
}

private struct TeamIntro: View {
    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .fill(Palette.raised)
                .overlay(Image(systemName: "number").font(.spark(24, .medium)).foregroundStyle(Palette.secondary))
                .frame(width: 56, height: 56)
            Text("team").font(.spark(22, .semibold)).foregroundStyle(Palette.primary)
            Text("Post to several agents at once with @, and see what your agents say to each other.")
                .font(.sparkCaption).foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, Space.l)
        .padding(.top, Space.xl)
        .padding(.bottom, Space.l)
    }
}

struct TeamEntryView: View {
    let entry: SparkTeamEntry
    let environmentId: String
    @Environment(AppModel.self) private var app
    @ScaledMetric(relativeTo: .body) private var avatar: CGFloat = 36
    @State private var showsMore = false

    var body: some View {
        HStack(alignment: .top, spacing: Space.m) {
            AuthorAvatar(author: entry.from, size: avatar)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: Space.s) {
                    Text(entry.from.name).font(.sparkName).foregroundStyle(Palette.primary)
                    Text(recipientsLine).font(.sparkCaption).foregroundStyle(Palette.muted).lineLimit(1)
                    Spacer(minLength: 0)
                    Text(SparkDate.time(entry.date)).font(.sparkMeta).foregroundStyle(Palette.muted)
                }
                FoldableText(text: entry.text, showsMore: $showsMore)
                    .modifier(Bubble(mine: entry.from.kind == .you))
                VStack(alignment: .leading, spacing: Space.s) {
                    ForEach(entry.recipients, id: \.messageId) { recipient in
                        ReplyLine(recipient: recipient) {
                            if let threadId = recipient.to.threadId, recipient.to.kind == .agent {
                                app.open(.channel(environmentId: environmentId, threadId: threadId))
                            }
                        }
                    }
                }
                .padding(.top, Space.xs)
            }
        }
        .padding(.horizontal, Space.l)
        .padding(.top, Space.l)
    }

    private var recipientsLine: String {
        "to " + entry.recipients.map(\.to.name).joined(separator: ", ")
    }
}

/// One recipient's answer, threaded under the message like a reply.
private struct ReplyLine: View {
    let recipient: SparkTeamEntry.Recipient
    let open: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: Space.s) {
            Rectangle().fill(Palette.hairline).frame(width: 2).padding(.vertical, 2)
            VStack(alignment: .leading, spacing: 0) {
                Button(action: open) {
                    HStack(spacing: 6) {
                        AuthorAvatar(author: recipient.to, size: 20)
                        Text(recipient.to.name).font(.spark(13, .semibold)).foregroundStyle(Palette.primary)
                        if let reply = recipient.reply {
                            Text(SparkDate.time(reply.date)).font(.sparkMeta).foregroundStyle(Palette.muted)
                        }
                        Image(systemName: "chevron.right").font(.spark(11, .semibold)).foregroundStyle(Palette.muted)
                    }
                    // A 44 pt target that sits on its reply: the extra room goes above.
                    .frame(minHeight: 44, alignment: .bottomLeading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel("Open \(recipient.to.name)")
                if let reply = recipient.reply {
                    MessageBody(message: reply, font: .spark(14), color: Palette.secondary)
                } else {
                    Text("No reply yet").font(.sparkCaption).foregroundStyle(Palette.muted)
                }
            }
        }
    }
}
