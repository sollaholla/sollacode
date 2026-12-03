import SwiftUI

struct ChatView: View {
    let model: EnvironmentModel
    let thread: ThreadModel
    @Environment(AppModel.self) private var app
    @State private var draft = ""
    @State private var photos: [PhotoDraft] = []
    @State private var callError: String?
    /// Whether the end of the conversation is on screen. New messages and
    /// sends keep it there; reading older ones leaves the view alone.
    @State private var atBottom = true
    /// Bumped to put the keyboard up, as Reply does.
    @State private var focusRequest = 0
    /// The scroll view's visible height, to tell whether the end is on screen.
    @State private var viewport: CGFloat = 0
    /// Set once the first page has been put at the bottom.
    @State private var settled = false
    private static let bottomId = "spark-bottom"

    private var agent: SparkAgent? { model.agent(threadId: thread.threadId) }
    private var imageSource: MessageImageSource { MessageImageSource(client: model.client, environmentId: model.connection.id) }
    /// The agent's replies to each of your messages, oldest first.
    private var repliesByMessageId: [String: [SparkMessage]] {
        Dictionary(grouping: thread.messages.filter { $0.replyTo != nil }, by: { $0.replyTo!.messageId })
    }
    private var route: Route { .channel(environmentId: model.connection.id, threadId: thread.threadId) }

    var body: some View {
        ScrollViewReader { proxy in
        ScrollView {
            // Not lazy: bubbles vary in height, and a lazy stack's estimates
            // shifted the view up as rows were measured. A page is 60 messages.
            VStack(alignment: .leading, spacing: 0) {
                if thread.olderCursor != nil {
                    Button(thread.loadingOlder ? "Loading…" : "Load earlier messages") {
                        loadOlder(proxy)
                    }
                    .font(.sparkCaption)
                    .foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, Space.m)
                    // Loads on its own once scrolled into view from below, never
                    // during the first layout, which would jump to its top.
                    .onGeometryChange(for: Bool.self) { $0.frame(in: .scrollView).maxY > 0 } action: { visible in
                        if visible && settled && !atBottom { loadOlder(proxy) }
                    }
                } else if thread.loaded {
                    ChannelIntro(agent: agent)
                }
                let replies = repliesByMessageId
                ForEach(Array(thread.messages.enumerated()), id: \.element.id) { index, message in
                    let previous = index > 0 ? thread.messages[index - 1] : nil
                    if MessageGrouping.startsDay(message.date, after: previous?.date) {
                        DaySeparator(date: message.date)
                    }
                    MessageRow(message: message, showsHeader: MessageGrouping.startsGroup(message, after: previous), photos: thread.sentPhotos[message.id] ?? [], replies: replies[message.id] ?? [], imageSource: imageSource) { quoted in
                        draft = ReplyQuote.make(quoted) + draft
                        focusRequest += 1
                    }
                }
                ForEach(thread.outbox) { local in
                    OutboxRow(local: local, thread: thread)
                }
                if thread.loading && thread.messages.isEmpty {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, Space.xxl)
                }
                if let error = thread.error {
                    Text(error)
                        .font(.sparkCaption)
                        .foregroundStyle(Palette.negative)
                        .padding(Space.l)
                }
                Color.clear
                    .frame(height: 1)
                    .id(Self.bottomId)
                    .onGeometryChange(for: CGFloat.self) { $0.frame(in: .scrollView).minY } action: { edge in
                        atBottom = edge <= viewport + 80
                    }
            }
            .padding(.bottom, Space.m)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { viewport = $0 }
        .defaultScrollAnchor(.bottom)
        .onChange(of: thread.loaded) { _, loaded in
            if loaded { settleAtBottom(proxy) }
        }
        .onAppear { if thread.loaded { settleAtBottom(proxy) } }
        .onChange(of: thread.outbox.count) { before, after in
            // Just sent: show it, wherever the person was reading.
            if after > before { scrollToBottom(proxy) }
        }
        .onChange(of: thread.messages.last?.id) { _, _ in
            if atBottom { scrollToBottom(proxy) }
        }
        .scrollDismissesKeyboard(.interactively)
        .dismissesKeyboardOnTap()
        .background(Palette.background)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                if !thread.pending.isEmpty {
                    // A long question scrolls inside its card instead of pushing the composer away.
                    ScrollView {
                        VStack(spacing: Space.s) {
                            ForEach(thread.pending) { pending in
                                PendingCard(pending: pending, thread: thread)
                            }
                        }
                        .padding(.horizontal, Space.m)
                        .padding(.top, Space.s)
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(maxHeight: 420)
                    .fixedSize(horizontal: false, vertical: true)
                }
                if thread.status == .working {
                    WorkingBar(name: agent?.name ?? "Agent", activity: thread.activity) {
                        Task { await thread.stop() }
                    }
                }
                Composer(
                    draft: $draft,
                    placeholder: "Message \(agent?.name ?? "agent")",
                    agents: model.agents.filter { $0.threadId != thread.threadId },
                    sending: false,
                    focusRequest: focusRequest,
                    photos: $photos
                ) { text in
                    let mentions = Mentions.mentioned(in: text, agents: model.agents)
                        .filter { $0.threadId != thread.threadId }
                        .map(\.vmAgentId)
                    let attached = photos
                    photos = []
                    Task { await thread.send(text, mentions: mentions, photos: attached) }
                    return nil
                }
            }
            .background(Palette.background)
        }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button {
                    if let agent { app.sheet = .agent(environmentId: model.connection.id, vmAgentId: agent.vmAgentId) }
                } label: {
                    HStack(spacing: Space.s) {
                        if let agent {
                            AgentOrb(agentId: agent.vmAgentId, avatarColor: agent.avatarColor, isOrchestrator: agent.isOrchestrator, size: 28, status: thread.status)
                        }
                        VStack(alignment: .leading, spacing: 0) {
                            Text(agent?.name ?? "Chat").font(.spark(15, .semibold)).foregroundStyle(Palette.primary)
                            Text(statusLine).font(.spark(11)).foregroundStyle(thread.status == .waiting ? Palette.goldInk : Palette.muted)
                        }
                    }
                }
                .accessibilityLabel("\(agent?.name ?? "Agent"), \(statusLine). Details")
            }
            ToolbarItem(placement: .topBarTrailing) {
                if let agent, agent.callable {
                    Button {
                        Task {
                            do { try await app.call(agent, in: model) } catch { callError = error.localizedDescription }
                        }
                    } label: {
                        Image(systemName: "phone").font(.spark(16))
                    }
                    .accessibilityLabel("Call \(agent.name)")
                }
            }
        }
        .toolbarBackground(Palette.background, for: .navigationBar)
        .alert("Couldn't call", isPresented: Binding(get: { callError != nil }, set: { if !$0 { callError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(callError ?? "")
        }
        .task { await thread.refresh() }
        .onAppear {
            app.visibleRoute = route
            markRead()
            if draft.isEmpty { draft = app.draft(environmentId: model.connection.id, threadId: thread.threadId) }
        }
        .onDisappear { if app.visibleRoute == route { app.visibleRoute = nil } }
        .onChange(of: thread.messages.last?.id) { _, _ in markRead() }
        .onChange(of: agent?.recentReplyTimes?.first) { _, _ in markRead() }
        .onChange(of: draft) { _, text in app.setDraft(text, environmentId: model.connection.id, threadId: thread.threadId) }
    }

    private var statusLine: String {
        switch thread.status {
        case .working: return thread.activity ?? "Working"
        case .waiting: return "Waiting on you"
        case .idle: return agent.map { "@" + $0.handle } ?? "Idle"
        case .stopped: return "Stopped"
        }
    }

    /// Loads the page above and keeps the message that was on top in view,
    /// instead of jumping to the oldest one.
    private func loadOlder(_ proxy: ScrollViewProxy) {
        guard !thread.loadingOlder else { return }
        let top = thread.messages.first?.id
        Task {
            await thread.loadOlder()
            if atBottom {
                scrollToBottom(proxy)
            } else if let top {
                proxy.scrollTo(top, anchor: .top)
            }
        }
    }

    private func scrollToBottom(_ proxy: ScrollViewProxy) {
        withAnimation(.snappy(duration: 0.25)) { proxy.scrollTo(Self.bottomId, anchor: .bottom) }
    }

    /// Opens a chat at its newest message: once now, and once after the
    /// bubbles have laid out, then lets older pages load on scroll.
    private func settleAtBottom(_ proxy: ScrollViewProxy) {
        proxy.scrollTo(Self.bottomId, anchor: .bottom)
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(120))
            proxy.scrollTo(Self.bottomId, anchor: .bottom)
            atBottom = true
            settled = true
        }
    }

    /// Through the newest thing in the chat: its last bubble, or the host's
    /// newest reply time when that is later (a reply Spark shows no bubble
    /// for still counts on the home badge, and opening the chat has seen it).
    private func markRead() {
        let newestReply = agent?.recentReplyTimes?.first.map(SparkDate.parse)
        guard let through = [thread.messages.last?.date, newestReply].compactMap({ $0 }).max() else { return }
        app.markRead(environmentId: model.connection.id, threadId: thread.threadId, through: through)
    }
}

/// The top of a channel: who this is and what it's for.
struct ChannelIntro: View {
    let agent: SparkAgent?
    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            if let agent {
                AgentOrb(agentId: agent.vmAgentId, avatarColor: agent.avatarColor, isOrchestrator: agent.isOrchestrator, size: 56)
                Text(agent.name).font(.spark(22, .semibold)).foregroundStyle(Palette.primary)
            }
        }
        .padding(.horizontal, Space.l)
        .padding(.top, Space.xl)
        .padding(.bottom, Space.l)
    }
}

/// "Today", "Yesterday" or the date, between days of a conversation.
struct DaySeparator: View {
    let date: Date

    var body: some View {
        HStack(spacing: Space.m) {
            Rectangle().fill(Palette.hairline).frame(height: 1)
            Text(SparkDate.day(date)).font(.sparkMeta).foregroundStyle(Palette.muted).fixedSize()
            Rectangle().fill(Palette.hairline).frame(height: 1)
        }
        .padding(.horizontal, Space.l)
        .padding(.top, Space.xl)
        .accessibilityAddTraits(.isHeader)
    }
}

extension View {
    /// A tap on the conversation puts the keyboard away without sending, as in
    /// Messages. Simultaneous, so links, Show more and buttons still work.
    func dismissesKeyboardOnTap() -> some View {
        contentShape(Rectangle())
            .simultaneousGesture(TapGesture().onEnded {
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            })
    }
}

/// A text bubble: yours in a warm tint, everyone else's on a card.
struct Bubble: ViewModifier {
    let mine: Bool

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(mine ? Palette.mine : Palette.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(mine ? Color.clear : Palette.hairline))
    }
}

/// One message as a text: agents and other chats on the left with their
/// avatar at the start of a run, yours on the right.
struct MessageRow: View {
    let message: SparkMessage
    let showsHeader: Bool
    /// This phone's own copies of the photos it sent with the message.
    var photos: [Data] = []
    /// The agent's replies to this message of yours.
    var replies: [SparkMessage] = []
    /// Where an agent's pictures load from; nil shows none.
    var imageSource: MessageImageSource? = nil
    var onReply: ((String) -> Void)?
    @ScaledMetric(relativeTo: .body) private var avatar: CGFloat = 32
    @State private var showingReplies = false
    @State private var inlinePDF: InlinePDFPresentation? = nil
    @State private var inlinePhoto: InlinePhotoPresentation? = nil
    @State private var inlineWebURL: InlineURLPresentation? = nil

    private struct InlinePDFPresentation: Identifiable {
        let id = UUID()
        let file: CachedPDFFile
        let name: String
    }

    private struct InlinePhotoPresentation: Identifiable {
        let id = UUID()
        let decoded: DecodedMessageImage
        let name: String
    }

    private struct InlineURLPresentation: Identifiable {
        let id = UUID()
        let url: URL
    }

    private var mine: Bool { message.author.kind == .you }
    private var avatarSize: CGFloat { min(avatar, 44) }

    /// Handles taps on inline Markdown links inside a message bubble so tapping a
    /// referenced PDF, image, or web URL opens right inside Spark instead of failing
    /// on macOS `file://` paths or bouncing out to Safari.
    private func handleInlineURL(_ url: URL) -> OpenURLAction.Result {
        let scheme = url.scheme?.lowercased()
        if url.isFileURL || scheme == "file" {
            guard let imageSource else { return .handled }
            let targetName = url.lastPathComponent
            if let files = message.files, !files.isEmpty {
                let matchedIndex = files.firstIndex {
                    $0.name.caseInsensitiveCompare(targetName) == .orderedSame
                } ?? (url.pathExtension.lowercased() == "pdf" && files.count == 1 ? 0 : nil)
                if let index = matchedIndex {
                    let fileName = files[index].name
                    Task {
                        if case let .loaded(pdf) = await imageSource.pdf(
                            threadId: message.threadId,
                            messageId: message.id,
                            index: index,
                            name: fileName
                        ) {
                            inlinePDF = InlinePDFPresentation(file: pdf, name: fileName)
                        }
                    }
                    return .handled
                }
            }
            if let images = message.images, !images.isEmpty,
               let index = images.firstIndex(where: { $0.name.caseInsensitiveCompare(targetName) == .orderedSame }) {
                let imageName = images[index].name
                Task {
                    if case let .loaded(decoded) = await imageSource.image(
                        threadId: message.threadId,
                        messageId: message.id,
                        index: index
                    ) {
                        inlinePhoto = InlinePhotoPresentation(decoded: decoded, name: imageName)
                    }
                }
                return .handled
            }
            return .handled
        }
        if scheme == "http" || scheme == "https" {
            inlineWebURL = InlineURLPresentation(url: url)
            return .handled
        }
        return .systemAction
    }

    var body: some View {
        HStack(alignment: .top, spacing: Space.s) {
            if mine {
                Spacer(minLength: 56)
            } else if showsHeader {
                AuthorAvatar(author: message.author, size: avatarSize)
            } else {
                Color.clear.frame(width: avatarSize, height: 1)
            }
            VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
                if showsHeader {
                    HStack(alignment: .firstTextBaseline, spacing: Space.s) {
                        if !mine {
                            Text(message.author.name).font(.sparkName).foregroundStyle(Palette.primary)
                        }
                        Text(SparkDate.time(message.date)).font(.sparkMeta).foregroundStyle(Palette.muted)
                    }
                    .padding(.horizontal, 4)
                }
                if !photos.isEmpty {
                    SentPhotos(photos: photos)
                } else if let attachments = message.attachments, !attachments.isEmpty {
                    ForEach(Array(attachments.enumerated()), id: \.offset) { _, attachment in
                        AttachmentChip(attachment: attachment)
                    }
                }
                if let replyTo = message.replyTo, !mine {
                    ReplyToLine(excerpt: replyTo.excerpt)
                }
                if message.text.isEmpty && message.streaming {
                    Text("Writing…").font(.sparkCaption).foregroundStyle(Palette.muted)
                        .modifier(Bubble(mine: mine))
                } else if mine, let edited = ParsedEditedMessage.parse(message.text) {
                    EditedMessageChipView(edited: edited)
                } else if mine, let shipIt = ParsedShipItMessage.parse(id: message.id, text: message.text) {
                    ShipItMessageChipView(shipIt: shipIt)
                } else if !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    MessageBody(message: message, bubble: mine, onReply: onReply)
                        .environment(\.openURL, OpenURLAction(handler: handleInlineURL))
                }
                if !mine, let images = message.images, !images.isEmpty, let imageSource {
                    AgentPhotos(message: message, images: images, source: imageSource)
                }
                if !mine, let files = message.files, !files.isEmpty, let imageSource {
                    AgentFiles(message: message, files: files, source: imageSource)
                }
                if !mine, let links = message.links, !links.isEmpty, let imageSource {
                    AgentLinks(message: message, links: links, source: imageSource)
                }
                if mine && !replies.isEmpty {
                    Button { showingReplies = true } label: {
                        Label(replies.count == 1 ? "1 reply" : "\(replies.count) replies", systemImage: "arrowshape.turn.up.left")
                            .font(.sparkMeta)
                            .foregroundStyle(Palette.goldInk)
                    }
                    .buttonStyle(PressStyle())
                    .padding(.horizontal, 4)
                    .frame(minHeight: 32)
                    .accessibilityHint("Shows the replies to this message")
                }
            }
            if !mine { Spacer(minLength: 40) }
        }
        .sheet(isPresented: $showingReplies) {
            RepliesSheet(original: message, replies: replies)
                .presentationDetents([.medium, .large])
        }
        .fullScreenCover(item: $inlinePDF) { presentation in
            SparkPDFViewer(file: presentation.file, name: presentation.name)
        }
        .fullScreenCover(item: $inlinePhoto) { presentation in
            PhotoViewer(decoded: presentation.decoded, name: presentation.name)
        }
        .sheet(item: $inlineWebURL) { presentation in
            InAppSafariView(url: presentation.url)
                .ignoresSafeArea()
        }
        .padding(.horizontal, Space.m)
        .padding(.top, showsHeader ? Space.m : 3)
        .accessibilityElement(children: .combine)
    }
}

/// Above an agent's reply: the message of yours it answers.
struct ReplyToLine: View {
    let excerpt: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Image(systemName: "arrowshape.turn.up.left")
                .font(.sparkMeta)
            Text("Replying to \u{201C}\(excerpt)\u{201D}")
                .font(.sparkMeta)
                .lineLimit(2)
        }
        .foregroundStyle(Palette.secondary)
        .padding(.horizontal, 4)
        .accessibilityLabel("Replying to \(excerpt)")
    }
}

/// Clean parser and collapsed chip for follow-up edited user messages so Spark
/// never shows raw edited-message prompt markup.
private struct ParsedEditedMessage {
    let originalExcerpt: String
    let editedText: String

    private static let headers = [
        "[Edited previous message — not a new request]",
        "[Edited message]",
    ]
    private static let originalPrefix = "Original message (truncated): "

    private static func findLineAnchoredCloseTag(
        in text: Substring,
        closeTag: String,
        from start: Substring.Index
    ) -> Range<Substring.Index>? {
        var cursor = start
        while cursor < text.endIndex,
              let match = text.range(of: closeTag, range: cursor..<text.endIndex) {
            let atLineStart = match.lowerBound == text.startIndex
                || text[text.index(before: match.lowerBound)] == "\n"
            let atLineEnd = match.upperBound == text.endIndex
                || text[match.upperBound] == "\n"
            if atLineStart && atLineEnd { return match }
            cursor = match.upperBound
        }
        return nil
    }

    static func parse(_ raw: String) -> ParsedEditedMessage? {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")

        var matchedHeader: (range: Range<String.Index>, isLegacy: Bool)?
        for (index, header) in headers.enumerated() {
            let marker = "\(header)\n"
            var cursor = normalized.startIndex
            while cursor < normalized.endIndex,
                  let range = normalized.range(of: marker, range: cursor..<normalized.endIndex) {
                let atLineStart = range.lowerBound == normalized.startIndex
                    || normalized[normalized.index(before: range.lowerBound)] == "\n"
                if atLineStart {
                    let leading = normalized[..<range.lowerBound]
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !leading.contains("\n") && leading.count <= 40 {
                        matchedHeader = (range, index == 1)
                        break
                    }
                }
                cursor = normalized.index(after: range.lowerBound)
            }
            if matchedHeader != nil { break }
        }
        guard let matchedHeader else { return nil }

        let body = normalized[matchedHeader.range.lowerBound...]
        let afterHeader = matchedHeader.range.upperBound

        var originalExcerpt: String?
        var originalLineEnd = afterHeader
        var lineCursor = afterHeader
        while lineCursor < body.endIndex {
            let nextNl = body[lineCursor...].firstIndex(of: "\n") ?? body.endIndex
            let line = body[lineCursor..<nextNl]
            if line.hasPrefix(originalPrefix) {
                originalExcerpt = String(line.dropFirst(originalPrefix.count))
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                originalLineEnd = nextNl
                break
            }
            if nextNl == body.endIndex { break }
            lineCursor = body.index(after: nextNl)
        }
        guard let originalExcerpt else { return nil }

        var searchStart = originalLineEnd
        if !matchedHeader.isLegacy {
            let diffOpen = "\n\n<edit_diff>\n"
            if body[originalLineEnd...].hasPrefix(diffOpen) {
                let diffContentStart = body.index(originalLineEnd, offsetBy: diffOpen.count)
                if let diffClose = findLineAnchoredCloseTag(
                    in: body,
                    closeTag: "</edit_diff>",
                    from: diffContentStart
                ) {
                    searchStart = diffClose.upperBound
                }
            }
        }

        let openMarker = "\n<edited_message>\n"
        guard
            let openRange = body.range(of: openMarker, range: searchStart..<body.endIndex),
            let closeRange = findLineAnchoredCloseTag(
                in: body,
                closeTag: "</edited_message>",
                from: openRange.upperBound
            )
        else { return nil }

        var editedText = String(body[openRange.upperBound..<closeRange.lowerBound])
        if editedText.hasSuffix("\n") { editedText.removeLast() }
        editedText = editedText.replacingOccurrences(of: "<\\/edited_message>", with: "</edited_message>")
        return ParsedEditedMessage(originalExcerpt: originalExcerpt, editedText: editedText)
    }
}

private struct EditedMessageChipView: View {
    let edited: ParsedEditedMessage
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            Button {
                expanded.toggle()
            } label: {
                HStack(spacing: 6) {
                    Text("Edited message")
                        .font(.sparkMeta.weight(.medium))
                    Image(systemName: "arrowshape.turn.up.left")
                        .font(.sparkMeta)
                        .foregroundStyle(Palette.muted)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(Palette.card, in: Capsule())
                .overlay(Capsule().stroke(Palette.hairline, lineWidth: 1))
                .foregroundStyle(Palette.primary)
            }
            .buttonStyle(PressStyle())

            if expanded {
                Text(edited.editedText)
                    .font(.sparkBody)
                    .foregroundStyle(Palette.primary)
                    .textSelection(.enabled)
                    .modifier(Bubble(mine: false))
            }
        }
    }
}

private struct ParsedShipItMessage {
    private static let heldPrefix = "held-user-message:"
    let prompt: String

    static func parse(id: String, text: String) -> ParsedShipItMessage? {
        let normalizedId = id.hasPrefix(heldPrefix)
            ? String(id.dropFirst(heldPrefix.count))
            : id
        guard normalizedId.hasPrefix("msg-ship-it-") else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return ParsedShipItMessage(prompt: trimmed.isEmpty ? "Ship it" : trimmed)
    }
}

private struct ShipItRocketShape: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var path = Path()
        // Diagonal pointing rocket fuselage + fins
        path.move(to: CGPoint(x: w * 0.86, y: h * 0.14))
        path.addQuadCurve(
            to: CGPoint(x: w * 0.32, y: h * 0.50),
            control: CGPoint(x: w * 0.56, y: h * 0.18)
        )
        path.addLine(to: CGPoint(x: w * 0.14, y: h * 0.56))
        path.addLine(to: CGPoint(x: w * 0.28, y: h * 0.72))
        path.addLine(to: CGPoint(x: w * 0.44, y: h * 0.86))
        path.addLine(to: CGPoint(x: w * 0.50, y: h * 0.68))
        path.addQuadCurve(
            to: CGPoint(x: w * 0.86, y: h * 0.14),
            control: CGPoint(x: w * 0.82, y: h * 0.44)
        )
        path.closeSubpath()
        return path
    }
}

private struct ShipItMessageChipView: View {
    let shipIt: ParsedShipItMessage
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            Button {
                expanded.toggle()
            } label: {
                HStack(spacing: 6) {
                    ShipItRocketShape()
                        .fill(Palette.goldInk)
                        .frame(width: 12, height: 12)
                    Text("Ship it")
                        .font(.sparkMeta.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Palette.card, in: Capsule())
                .overlay(Capsule().stroke(Palette.goldInk.opacity(0.45), lineWidth: 1))
                .foregroundStyle(Palette.primary)
            }
            .buttonStyle(PressStyle())

            if expanded {
                Text(shipIt.prompt)
                    .font(.sparkBody)
                    .foregroundStyle(Palette.primary)
                    .textSelection(.enabled)
                    .modifier(Bubble(mine: false))
            }
        }
    }
}

/// The agent's replies to one of your messages, read in place.
struct RepliesSheet: View {
    let original: SparkMessage
    let replies: [SparkMessage]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.l) {
                    Text(Markdown.plain(original.text))
                        .font(.sparkCaption)
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(4)
                    ForEach(replies) { reply in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(SparkDate.time(reply.date)).font(.sparkMeta).foregroundStyle(Palette.muted)
                            MarkdownText(text: reply.text)
                        }
                    }
                }
                .padding(Space.l)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(Palette.background.ignoresSafeArea())
            .navigationTitle(replies.count == 1 ? "Reply" : "\(replies.count) replies")
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}

/// A message of yours on its way, or one that did not go, as your own bubble.
struct OutboxRow: View {
    let local: OutgoingMessage
    let thread: ThreadModel

    var body: some View {
        HStack(alignment: .top, spacing: Space.s) {
            Spacer(minLength: 56)
            VStack(alignment: .trailing, spacing: 4) {
                if !local.photos.isEmpty {
                    SentPhotos(photos: local.photos.map(\.jpeg))
                        .opacity(local.failed == nil ? 0.6 : 1)
                }
                if !local.text.isEmpty {
                    MarkdownText(text: local.text)
                        .modifier(Bubble(mine: true))
                        .opacity(local.failed == nil ? 0.6 : 1)
                }
                Text(local.failed == nil ? "Sending…" : "Not sent")
                    .font(.sparkMeta)
                    .foregroundStyle(local.failed == nil ? Palette.muted : Palette.negative)
                    .padding(.horizontal, 4)
                if let failed = local.failed {
                    Text(failed).font(.sparkCaption).foregroundStyle(Palette.secondary)
                        .multilineTextAlignment(.trailing)
                    HStack(spacing: Space.l) {
                        Button("Discard") { thread.discard(local) }.foregroundStyle(Palette.secondary)
                        Button("Retry") { Task { await thread.retry(local) } }.foregroundStyle(Palette.goldInk)
                    }
                    .font(.spark(14, .semibold))
                    .frame(minHeight: 44)
                }
            }
        }
        .padding(.horizontal, Space.m)
        .padding(.top, Space.s)
    }
}

struct WorkingBar: View {
    let name: String
    let activity: String?
    let stop: () -> Void

    var body: some View {
        HStack(spacing: Space.s) {
            Ember(status: .working, size: 10)
            Text("\(name) · \(activity ?? "Working")")
                .font(.sparkCaption)
                .foregroundStyle(Palette.secondary)
                .lineLimit(1)
            Spacer(minLength: 0)
            Button(action: stop) {
                Text("Stop")
                    .font(.spark(13, .semibold))
                    .foregroundStyle(Palette.secondary)
                    .padding(.horizontal, Space.m)
                    .frame(minHeight: 30)
                    .background(Palette.raised, in: Capsule())
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(PressStyle())
            .accessibilityLabel("Stop \(name)")
        }
        .padding(.horizontal, Space.l)
    }
}

/// The message box, with @mention suggestions above it.
struct Composer: View {
    @Binding var draft: String
    let placeholder: String
    let agents: [SparkAgent]
    let sending: Bool
    /// Changes when something (Reply) wants the keyboard up.
    var focusRequest = 0
    /// Photos to send with the message; nil where photos can't go (#team).
    var photos: Binding<[PhotoDraft]>? = nil
    /// Returns an error to show, or nil when the message went.
    let send: (String) -> String?
    @FocusState private var focused: Bool
    @State private var error: String?
    @State private var loadingPhotos = false
    /// Focus for the pasteable box, which can't use `@FocusState`.
    @State private var pasteBoxFocused = false

    /// Where photos can go, the box also takes pasted images; elsewhere it's the plain field.
    @ViewBuilder private var messageBox: some View {
        if photos != nil {
            PastableTextView(text: $draft, focused: $pasteBoxFocused, placeholder: placeholder) { images in
                addPasted(images)
            }
        } else {
            TextField(placeholder, text: $draft, axis: .vertical)
                .font(.sparkBody)
                .foregroundStyle(Palette.primary)
                .lineLimit(1 ... 6)
                .focused($focused)
        }
    }

    /// Shrinks pasted images like picked ones and adds as many as fit.
    private func addPasted(_ images: [UIImage]) {
        guard let photos else { return }
        let room = PhotoDraft.maxCount - photos.wrappedValue.count
        guard room > 0 else {
            error = "A message can carry \(PhotoDraft.maxCount) photos."
            return
        }
        loadingPhotos = true
        let picked = Array(images.prefix(room))
        Task {
            for image in picked {
                let photo = await Task.detached(priority: .userInitiated) { PhotoDraft.make(from: image) }.value
                if let photo, photos.wrappedValue.count < PhotoDraft.maxCount { photos.wrappedValue.append(photo) }
            }
            loadingPhotos = false
        }
    }

    private var suggestions: [SparkAgent] {
        guard let query = Mentions.activeQuery(in: draft) else { return [] }
        return Array(Mentions.suggestions(for: query, in: agents).prefix(5))
    }

    var body: some View {
        VStack(spacing: 0) {
            if !suggestions.isEmpty {
                VStack(spacing: 0) {
                    ForEach(suggestions) { agent in
                        Button {
                            draft = Mentions.complete(draft, with: agent)
                        } label: {
                            HStack(spacing: Space.m) {
                                AgentOrb(agentId: agent.vmAgentId, avatarColor: agent.avatarColor, isOrchestrator: agent.isOrchestrator, size: 24, status: agent.status)
                                Text(agent.name).font(.spark(15, .medium)).foregroundStyle(Palette.primary)
                                Text("@" + agent.handle).font(.sparkCaption).foregroundStyle(Palette.muted)
                                Spacer()
                            }
                            .padding(.horizontal, Space.l)
                            .frame(minHeight: 44)
                        }
                        .buttonStyle(RowStyle())
                    }
                }
                .background(Palette.card)
                .overlay(alignment: .top) { Rectangle().fill(Palette.hairline).frame(height: 1) }
            }
            if let error {
                Text(error)
                    .font(.sparkCaption)
                    .foregroundStyle(Palette.negative)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Space.l)
                    .padding(.top, Space.s)
            }
            if let photos, !photos.wrappedValue.isEmpty || loadingPhotos {
                PhotoTray(photos: photos, loading: loadingPhotos)
            }
            HStack(alignment: .bottom, spacing: Space.s) {
                if let photos {
                    AttachButton(photos: photos, loading: $loadingPhotos)
                }
                messageBox
                    .padding(.horizontal, Space.m)
                    .padding(.vertical, 10)
                    .background(Palette.card, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(Palette.hairline))
                let empty = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && (photos?.wrappedValue.isEmpty ?? true)
                Button {
                    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let problem = send(text) {
                        error = problem
                    } else {
                        error = nil
                        // Put the keyboard away first: it commits any word it is
                        // still correcting, which would otherwise land back in the
                        // box after it was cleared.
                        focused = false
                        pasteBoxFocused = false
                        draft = ""
                        DispatchQueue.main.async { draft = "" }
                    }
                } label: {
                    Image(systemName: sending ? "ellipsis" : "arrow.up")
                        .font(.spark(16, .semibold))
                        .foregroundStyle(empty ? Palette.muted : Palette.onGold)
                        .frame(width: 40, height: 40)
                        .background(empty ? Palette.raised : Palette.gold, in: Circle())
                        .frame(width: 44, height: 44)
                        .contentShape(Circle())
                }
                .disabled(empty || sending || loadingPhotos)
                .accessibilityLabel("Send")
            }
            .padding(.horizontal, Space.m)
            .padding(.top, 6)
            .padding(.bottom, 6)
        }
        .overlay(alignment: .top) { if suggestions.isEmpty { Rectangle().fill(Palette.hairline).frame(height: 1) } }
        .onChange(of: focusRequest) { _, _ in
            if photos != nil { pasteBoxFocused = true } else { focused = true }
        }
    }
}

/// A question or approval the agent is waiting on, answered in place.
struct PendingCard: View {
    let pending: SparkPending
    let actions: PendingActions
    @State private var selections: [String: Set<String>] = [:]
    @State private var typed: [String: String] = [:]
    @State private var busy = false
    @State private var expanded = false
    /// Agent mode's countdown waits while the person is on the card.
    @State private var hold = AutoAnswerHold()
    @FocusState private var typing: String?

    init(pending: SparkPending, thread: ThreadModel) {
        self.init(pending: pending, actions: PendingActions(thread: thread))
    }

    init(pending: SparkPending, actions: PendingActions) {
        self.pending = pending
        self.actions = actions
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            switch pending {
            case let .question(requestId, questions, _, _, contactChange) where contactChange != nil:
                if let contactChange, let question = questions.first {
                    ContactChangeCard(
                        requestId: requestId,
                        questionId: question.id,
                        contactChange: contactChange,
                        busy: busy,
                        onDecide: { choice in answerAction(requestId, question.id, choice) }
                    )
                }
            case let .question(requestId, questions, _, autoAnswer, _) where PendingCard.isActionApproval(questions):
                // An action approval card: one tap either way, like a provider approval.
                if let autoAnswer {
                    AutoAnswerLine(autoAnswer: autoAnswer, holding: hold.holding)
                }
                let question = questions[0]
                Text(question.header.isEmpty ? "Approval needed" : question.header).font(.sparkCaption).foregroundStyle(Palette.muted)
                Text(question.question).font(.spark(15, .medium)).foregroundStyle(Palette.primary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: Space.s) {
                    Button("Deny") { answerAction(requestId, question.id, "Deny") }.buttonStyle(QuietButtonStyle())
                    Button("Approve") { answerAction(requestId, question.id, "Approve") }.buttonStyle(GoldButtonStyle())
                }
                .disabled(busy)
            case let .question(requestId, questions, _, autoAnswer, _):
                if let autoAnswer {
                    AutoAnswerLine(autoAnswer: autoAnswer, holding: hold.holding)
                }
                ForEach(questions) { question in
                    VStack(alignment: .leading, spacing: Space.s) {
                        Text(question.header).font(.sparkCaption).foregroundStyle(Palette.muted)
                        Text(question.question).font(.spark(15, .medium)).foregroundStyle(Palette.primary)
                            .fixedSize(horizontal: false, vertical: true)
                        ForEach(question.options, id: \.label) { option in
                            let chosen = selections[question.id]?.contains(option.label) == true
                            Button {
                                hold.interacted()
                                toggle(option.label, in: question)
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(option.label).font(.spark(15, .medium)).foregroundStyle(Palette.primary)
                                    if !option.description.isEmpty {
                                        Text(option.description).font(.sparkCaption).foregroundStyle(Palette.secondary).multilineTextAlignment(.leading)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(Space.m)
                                .background(chosen ? Palette.raised : Palette.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(chosen ? Palette.gold : Palette.hairline, lineWidth: chosen ? 1.5 : 1))
                            }
                            .buttonStyle(PressStyle())
                            .accessibilityAddTraits(chosen ? .isSelected : [])
                        }
                        TextField("Or type an answer", text: Binding(get: { typed[question.id] ?? "" }, set: { typed[question.id] = $0; hold.interacted() }), axis: .vertical)
                            .font(.sparkBody)
                            .focused($typing, equals: question.id)
                            .padding(Space.m)
                            .background(Palette.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Palette.hairline))
                    }
                }
                Button(busy ? "Sending…" : "Send answer") {
                    busy = true
                    hold.interacted()
                    Task {
                        await actions.answer(requestId, answers(for: questions))
                        busy = false
                    }
                }
                .buttonStyle(GoldButtonStyle())
                .disabled(busy || !complete(questions))
            case let .approval(requestId, summary, detail, _):
                Text("Approval needed").font(.sparkCaption).foregroundStyle(Palette.muted)
                Text(summary).font(.spark(15, .medium)).foregroundStyle(Palette.primary)
                if let detail {
                    Text(detail)
                        .font(.spark(13, design: .monospaced))
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(expanded ? nil : 6)
                        .onTapGesture { expanded.toggle() }
                }
                HStack(spacing: Space.s) {
                    Button("Deny") { decide(requestId, accept: false) }.buttonStyle(QuietButtonStyle())
                    Button("Approve") { decide(requestId, accept: true) }.buttonStyle(GoldButtonStyle())
                }
                .disabled(busy)
            }
        }
        .padding(Space.l)
        .background(Palette.card, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Palette.gold.opacity(0.35)))
        .onTouch { down in hold.touch(down: down) }
        .onChange(of: typing) { _, field in hold.focus(field != nil) }
        .onChange(of: pending.autoAnswer != nil, initial: true) { _, counting in
            let requestId = pending.id
            let holderId = hold.holderId
            let send = actions.hold
            hold.configure(enabled: counting) { held in await send(requestId, holderId, held) }
        }
        .onDisappear { hold.end() }
    }

    /// Solla Code's action approval card: one question, answered "Approve" or "Deny".
    static func isActionApproval(_ questions: [SparkQuestion]) -> Bool {
        questions.count == 1 && questions[0].id == "t3_action_approval"
    }

    private func answerAction(_ requestId: String, _ questionId: String, _ choice: String) {
        busy = true
        hold.interacted()
        Task {
            await actions.answer(requestId, [questionId: .one(choice)])
            busy = false
        }
    }

    private func toggle(_ label: String, in question: SparkQuestion) {
        var set = selections[question.id] ?? []
        if question.multiSelect {
            if set.contains(label) { set.remove(label) } else { set.insert(label) }
        } else {
            set = set.contains(label) ? [] : [label]
        }
        selections[question.id] = set
    }

    private func complete(_ questions: [SparkQuestion]) -> Bool {
        questions.allSatisfy { question in
            !(selections[question.id] ?? []).isEmpty
                || !(typed[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    /// One label for a single-choice question, a list for a multiple-choice one,
    /// the same shapes Solla Code sends.
    private func answers(for questions: [SparkQuestion]) -> [String: AnswerValue] {
        var result: [String: AnswerValue] = [:]
        for question in questions {
            let custom = (typed[question.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let chosen = question.options.map(\.label).filter { selections[question.id]?.contains($0) == true }
            let all = custom.isEmpty ? chosen : chosen + [custom]
            result[question.id] = question.multiSelect ? .many(all) : .one(all.last ?? "")
        }
        return result
    }

    private func decide(_ requestId: String, accept: Bool) {
        busy = true
        Task {
            await actions.approve(requestId, accept)
            busy = false
        }
    }
}
