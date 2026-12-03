import Foundation
import Observation
import UIKit

/// Where the app is: a channel of one computer.
enum Route: Hashable {
    case channel(environmentId: String, threadId: String)
    case team(environmentId: String)
    /// Waiting on you: questions and approvals from every chat, one at a time.
    case inbox(environmentId: String)
}

/// A sheet over the app.
/// A sheet over the app. Every sheet goes through here so a call can close it.
enum AppSheet: Identifiable, Hashable {
    case settings
    case pairing
    case agent(environmentId: String, vmAgentId: String)
    var id: String {
        switch self {
        case .settings: return "settings"
        case .pairing: return "pairing"
        case let .agent(environmentId, vmAgentId): return "agent/\(environmentId)/\(vmAgentId)"
        }
    }
}

/// A call on screen: ringing until the person answers, or held here.
struct CallPresentation: Identifiable, Equatable {
    let environmentId: String
    let call: AgentCall
    var id: String { environmentId + "/" + call.callId }
}

/// What the call cover shows. Both cases of one call share an id, so
/// answering changes the cover's content in place.
enum CallScreen: Identifiable {
    case ringing(CallPresentation)
    /// Writing back instead of answering; the ring has stopped.
    case replying(CallPresentation)
    case inCall(CallPresentation)
    var id: String {
        switch self {
        case let .ringing(presentation), let .replying(presentation), let .inCall(presentation):
            return presentation.id
        }
    }
}

enum LiveState: Equatable { case connecting, live, offline(String) }

@MainActor
@Observable
final class AppModel {
    static let shared = AppModel()

    private(set) var connections: [Connection] = []
    private(set) var environments: [String: EnvironmentModel] = [:]
    var selectedId: String? {
        didSet { UserDefaults.standard.set(selectedId, forKey: Keys.selected) }
    }
    var path: [Route] = []
    var preferences: NotificationPreferences {
        didSet {
            if let data = try? JSONEncoder().encode(preferences) { UserDefaults.standard.set(data, forKey: Keys.preferences) }
            registerPushEverywhere()
        }
    }
    var pushToken: String?
    var pushStatus: String?
    var ringing: CallPresentation?
    var replying: CallPresentation?
    var inCall: CallPresentation?
    var callScreen: CallScreen? {
        inCall.map(CallScreen.inCall)
            ?? replying.map(CallScreen.replying)
            ?? ringing.map(CallScreen.ringing)
    }
    var sheet: AppSheet?
    /// The channel on screen, so a notification about it doesn't also show a banner.
    var visibleRoute: Route?
    private var active = false

    private enum Keys {
        static let connections = "spark.connections"
        static let selected = "spark.selected"
        static let preferences = "spark.preferences"
    }

    private init() {
        if UserDefaults.standard.bool(forKey: ClearedChats.clearAllArgument) { ClearedChats.clearAll() }
        let defaults = UserDefaults.standard
        if let data = defaults.data(forKey: Keys.preferences),
           let saved = try? JSONDecoder().decode(NotificationPreferences.self, from: data) {
            preferences = saved
        } else {
            preferences = NotificationPreferences()
        }
        if let data = defaults.data(forKey: Keys.connections),
           let saved = try? JSONDecoder().decode([Connection].self, from: data) {
            connections = saved.filter { TokenStore.load($0.id) != nil }
        }
        for connection in connections { attach(connection) }
        let selected = defaults.string(forKey: Keys.selected)
        selectedId = connections.contains(where: { $0.id == selected }) ? selected : connections.first?.id
    }

    var selected: EnvironmentModel? { selectedId.flatMap { environments[$0] } }

    private func attach(_ connection: Connection) {
        guard let token = TokenStore.load(connection.id) else { return }
        let model = EnvironmentModel(connection: connection, client: SparkClient(baseURL: connection.baseURL, token: token), app: self)
        environments[connection.id] = model
        if active { model.start() }
    }

    private func saveConnections() {
        if let data = try? JSONEncoder().encode(connections) { UserDefaults.standard.set(data, forKey: Keys.connections) }
    }

    /// Pairs with a computer from a scanned or pasted code; replaces an older pairing with it.
    func pair(_ link: PairingLink) async throws {
        let (connection, token) = try await Pairing.pair(link)
        environments[connection.id]?.stop()
        TokenStore.save(token, for: connection.id)
        connections.removeAll { $0.id == connection.id }
        connections.append(connection)
        saveConnections()
        attach(connection)
        selectedId = connection.id
        path = []
        registerPush(for: connection.id)
    }

    /// Signs Spark out of a computer: the computer drops this phone's pairing,
    /// notifications and call screen, and Spark forgets the computer. Returns
    /// a warning when the computer couldn't be reached to sign out.
    @discardableResult
    func remove(_ id: String) async -> String? {
        var warning: String?
        if let model = environments[id] {
            model.stop()
            do {
                try await model.client.signOut()
            } catch SparkError.signedOut {
                // Already signed out on the computer.
            } catch {
                warning = "Spark couldn't reach \(model.label) to sign out, so this phone can still connect. "
                    + "Revoke it there in Settings › Connections."
            }
            await CallSession.forget(host: model.connection.baseURL.host)
        }
        environments[id] = nil
        connections.removeAll { $0.id == id }
        TokenStore.delete(id)
        saveConnections()
        if selectedId == id { selectedId = connections.first?.id }
        path = []
        return warning
    }

    func setActive(_ isActive: Bool) {
        guard isActive != active else { return }
        active = isActive
        for model in environments.values {
            if isActive { model.start() } else { model.stop() }
        }
    }

    func open(_ route: Route) {
        switch route {
        case let .channel(environmentId, _), let .team(environmentId), let .inbox(environmentId):
            if selectedId != environmentId { selectedId = environmentId }
        }
        path = [route]
    }

    // MARK: Calls

    func presentRinging(_ presentation: CallPresentation) {
        guard inCall == nil, ringing?.id != presentation.id else { return }
        Ringer.shared.start()
        overSheets { self.ringing = presentation }
    }

    /// A call covers everything. SwiftUI can't stack it over an open sheet,
    /// so the sheet closes first.
    private func overSheets(_ show: @escaping @MainActor () -> Void) {
        guard sheet != nil || PairingCoordinator.shared.pending != nil else { return show() }
        sheet = nil
        PairingCoordinator.shared.pending = nil
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 500_000_000)
            show()
        }
    }

    func ringingEnded(environmentId: String, callId: String) {
        guard ringing?.environmentId == environmentId, ringing?.call.callId == callId else { return }
        ringing = nil
        Ringer.shared.stop()
    }

    func answer(_ presentation: CallPresentation) {
        Ringer.shared.stop()
        ringing = nil
        inCall = presentation
    }

    func decline(_ presentation: CallPresentation) {
        Ringer.shared.stop()
        ringing = nil
        guard let model = environments[presentation.environmentId] else { return }
        Task { try? await model.client.declineCall(presentation.call.callId) }
    }

    /// Answers in writing: the ring stops now, so a slow reply can't be cut off by it.
    func startReply(_ presentation: CallPresentation) {
        Ringer.shared.stop()
        ringing = nil
        replying = presentation
        guard let model = environments[presentation.environmentId] else { return }
        Task { try? await model.client.declineCall(presentation.call.callId) }
    }

    func sendReply(_ text: String) async throws {
        guard let presentation = replying, let model = environments[presentation.environmentId] else { return }
        try await model.client.replyToCall(presentation.call.callId, text: text)
        if replying == presentation { replying = nil }
    }

    func closeReply() { replying = nil }

    func call(_ agent: SparkAgent, in model: EnvironmentModel) async throws {
        let call = try await model.client.placeCall(vmAgentId: agent.vmAgentId, label: "Spark on \(UIDevice.current.name)")
        let presentation = CallPresentation(environmentId: model.connection.id, call: call)
        overSheets { self.inCall = presentation }
    }

    // MARK: Notifications

    var pushEnabled: Bool { (Bundle.main.object(forInfoDictionaryKey: "SparkPushEnabled") as? String) == "YES" }

    func didRegister(token: String) {
        pushToken = token
        pushStatus = nil
        registerPushEverywhere()
    }

    func registerPushEverywhere() {
        for connection in connections { registerPush(for: connection.id) }
    }

    private func registerPush(for id: String) {
        guard let token = pushToken, let model = environments[id] else { return }
        let environment = (Bundle.main.object(forInfoDictionaryKey: "SparkApnsEnvironment") as? String) ?? "sandbox"
        let bundleId = Bundle.main.bundleIdentifier ?? "spark"
        let preferences = preferences
        Task {
            do {
                try await model.client.registerDevice(
                    token: token,
                    environment: environment == "production" ? "production" : "sandbox",
                    bundleId: bundleId,
                    label: UIDevice.current.name,
                    preferences: preferences
                )
            } catch {
                model.noteFailure(error)
            }
        }
    }

    func setMuted(_ agent: SparkAgent, muted: Bool) {
        var next = preferences
        next.mutedAgents.removeAll { $0 == agent.vmAgentId }
        if muted { next.mutedAgents.append(agent.vmAgentId) }
        preferences = next
    }

    // MARK: Drafts

    /// What was typed in a channel and not sent, such as a reply from a
    /// notification that couldn't reach the computer.
    func draft(environmentId: String, threadId: String) -> String {
        UserDefaults.standard.string(forKey: "spark.draft.\(environmentId).\(threadId)") ?? ""
    }

    func setDraft(_ text: String, environmentId: String, threadId: String) {
        let key = "spark.draft.\(environmentId).\(threadId)"
        if text.isEmpty { UserDefaults.standard.removeObject(forKey: key) } else { UserDefaults.standard.set(text, forKey: key) }
    }

    // MARK: Clearing

    /// Hides everything in one chat up to now, on this phone only.
    func clearChat(environmentId: String, threadId: String) {
        ClearedChats.clear(environmentId: environmentId, threadId: threadId)
        readStateVersion &+= 1
        guard let environment = environments[environmentId] else { return }
        if threadId == Self.teamReadKey {
            environment.team.applyCleared()
        } else {
            environment.threads[threadId]?.applyCleared()
        }
    }

    /// Hides everything in every chat up to now, on this phone only.
    func clearAllChats() {
        ClearedChats.clearAll()
        readStateVersion &+= 1
        for environment in environments.values {
            environment.threads.values.forEach { $0.applyCleared() }
            environment.team.applyCleared()
        }
    }

    // MARK: Read state

    /// The read key `#team` uses in place of a chat id.
    static let teamReadKey = "#team"

    /// Bumped whenever read or cleared state changes. Both live in
    /// UserDefaults, which SwiftUI does not watch, so reading this inside
    /// `lastRead` is what makes the home list redraw its unread counts the
    /// moment you leave a chat rather than at the next message.
    private(set) var readStateVersion = 0

    func lastRead(environmentId: String, threadId: String) -> Date {
        _ = readStateVersion
        let value = UserDefaults.standard.double(forKey: "spark.read.\(environmentId).\(threadId)")
        return value == 0 ? .distantPast : Date(timeIntervalSince1970: value)
    }

    func markRead(environmentId: String, threadId: String, through date: Date) {
        let key = "spark.read.\(environmentId).\(threadId)"
        if date.timeIntervalSince1970 > UserDefaults.standard.double(forKey: key) {
            UserDefaults.standard.set(date.timeIntervalSince1970, forKey: key)
            readStateVersion &+= 1
        }
    }
}

/// One paired computer: its agents, conversations, `#team`, calls and live feed.
@MainActor
@Observable
final class EnvironmentModel {
    let connection: Connection
    let client: SparkClient
    @ObservationIgnored weak var app: AppModel?

    var home: SparkHome?
    var failure: SparkError?
    var live: LiveState = .connecting
    private(set) var threads: [String: ThreadModel] = [:]
    @ObservationIgnored lazy var team = TeamModel(environment: self)
    @ObservationIgnored lazy var inbox = InboxModel(environment: self)
    var teamRevision = 0

    @ObservationIgnored private var streamTask: Task<Void, Never>?
    @ObservationIgnored private var presentedCalls = Set<String>()

    init(connection: Connection, client: SparkClient, app: AppModel) {
        self.connection = connection
        self.client = client
        self.app = app
    }

    var agents: [SparkAgent] { home?.agents ?? [] }
    var label: String { home?.label ?? connection.label }

    func agent(threadId: String) -> SparkAgent? { agents.first { $0.threadId == threadId } }
    func agent(id: String) -> SparkAgent? { agents.first { $0.vmAgentId == id } }

    func thread(_ id: String) -> ThreadModel {
        if let existing = threads[id] { return existing }
        let model = ThreadModel(threadId: id, environment: self)
        threads[id] = model
        return model
    }

    func noteFailure(_ error: Error) {
        failure = (error as? SparkError) ?? .server(error.localizedDescription)
    }

    func refreshHome() async {
        do {
            home = try await client.home()
            failure = nil
            handleCalls(home?.calls ?? [])
        } catch {
            noteFailure(error)
        }
    }

    func start() {
        guard streamTask == nil else { return }
        streamTask = Task { [weak self] in await self?.runStream() }
    }

    func stop() {
        streamTask?.cancel()
        streamTask = nil
        live = .offline("Paused")
    }

    private func runStream() async {
        var delay: UInt64 = 1
        while !Task.isCancelled {
            live = .connecting
            do {
                for try await event in client.stream() {
                    if Task.isCancelled { return }
                    if case .hello = event {
                        delay = 1
                        live = .live
                        await resync()
                    } else {
                        handle(event)
                    }
                }
                live = .offline("Reconnecting")
            } catch {
                if Task.isCancelled { return }
                if (error as? SparkError) == .signedOut {
                    failure = .signedOut
                    live = .offline("Signed out")
                    await CallSession.forget(host: connection.baseURL.host)
                    return
                }
                live = .offline("Reconnecting")
            }
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            delay = min(delay * 2, 20)
        }
    }

    /// After (re)connecting: events missed while away are not replayed.
    private func resync() async {
        await refreshHome()
        for model in threads.values where model.loaded { await model.refresh() }
        if team.loaded { await team.refresh() }
        await inbox.refresh()
    }

    private func handle(_ event: SparkStreamEvent) {
        switch event {
        case let .message(append, message):
            threads[message.threadId]?.apply(message, append: append)
            // A reply to something #team shows: read #team again once it's whole.
            if !message.streaming, message.author.kind == .agent, team.loaded,
               team.entries.contains(where: { $0.recipients.contains { $0.to.threadId == message.threadId } }) {
                team.scheduleRefresh()
            }
            // Pieces of a reply being written don't preview; the agent update
            // that follows the finished reply carries it.
            if !append, let index = home?.agents.firstIndex(where: { $0.threadId == message.threadId }) {
                home?.agents[index].lastMessage = message
            }
        case let .agent(agent):
            guard var current = home else { return }
            if let index = current.agents.firstIndex(where: { $0.vmAgentId == agent.vmAgentId }) {
                current.agents[index] = agent
            } else {
                current.agents.append(agent)
            }
            home = current
            threads[agent.threadId]?.applyStatus(agent)
        case .team:
            teamRevision += 1
            if team.loaded { Task { await team.refresh() } }
            // Brings the newest chatter time, for #team's unread mark.
            Task { await refreshHome() }
        case let .calls(calls):
            home?.calls = calls
            handleCalls(calls)
        case .inbox:
            inbox.scheduleRefresh()
            // The chat on screen shows the same cards and countdowns.
            if case let .channel(environmentId, threadId)? = app?.visibleRoute, environmentId == connection.id,
               let thread = threads[threadId], thread.loaded {
                Task { await thread.refresh() }
            }
        case .hello, .unknown:
            break
        }
    }

    private func handleCalls(_ calls: [AgentCall]) {
        guard let app else { return }
        let now = Date.now
        for call in calls where call.direction == .incoming && call.isRinging {
            if let expires = call.expiresAt, SparkDate.parse(expires) <= now { continue }
            let key = call.callId
            if presentedCalls.contains(key) { continue }
            presentedCalls.insert(key)
            app.presentRinging(CallPresentation(environmentId: connection.id, call: call))
        }
        if let ringing = app.ringing, ringing.environmentId == connection.id,
           !calls.contains(where: { $0.callId == ringing.call.callId && $0.isRinging }) {
            app.ringingEnded(environmentId: connection.id, callId: ringing.call.callId)
        }
    }

    /// Replies you haven't read yet. A host too old to send reply times
    /// counts the newest unread message as one.
    func unreadCount(_ agent: SparkAgent) -> Int {
        guard let app else { return 0 }
        guard let times = agent.recentReplyTimes else { return unread(agent) ? 1 : 0 }
        return AgentList.unreadCount(
            replyTimes: times.map(SparkDate.parse),
            lastRead: app.lastRead(environmentId: connection.id, threadId: agent.threadId),
            cleared: ClearedChats.cutoff(environmentId: connection.id, threadId: agent.threadId)
        )
    }

    func unread(_ agent: SparkAgent) -> Bool {
        guard let last = agent.lastMessage, last.author.kind != .you, let app else { return false }
        return last.date > app.lastRead(environmentId: connection.id, threadId: agent.threadId)
    }

    /// Agents said something to each other since you last opened `#team`.
    var teamUnread: Bool {
        guard let latest = home?.latestTeamChatterAt, let app else { return false }
        return SparkDate.parse(latest) > app.lastRead(environmentId: connection.id, threadId: AppModel.teamReadKey)
    }

    func markTeamRead() {
        let newest = [home?.latestTeamChatterAt.map(SparkDate.parse), team.entries.last?.date].compactMap { $0 }.max()
        guard let newest, let app else { return }
        app.markRead(environmentId: connection.id, threadId: AppModel.teamReadKey, through: newest)
    }
}

struct OutgoingMessage: Identifiable, Hashable {
    let id: String
    let text: String
    let createdAt: Date
    var photos: [PhotoDraft] = []
    var failed: String?
    /// The id the computer stored it under: `id` itself, except on a host
    /// older than client ids, which picks its own.
    var deliveredId: String?

    /// The computer stores a channel message under "spark:" + the id Spark sent it with.
    func isDelivered(as messageId: String) -> Bool {
        messageId == id || messageId == "spark:" + id || messageId == deliveredId
    }
}

/// One agent's channel.
@MainActor
@Observable
final class ThreadModel {
    let threadId: String
    /// Weak: a request still running when its computer is removed finishes harmlessly.
    @ObservationIgnored weak var environment: EnvironmentModel?
    @ObservationIgnored private let client: SparkClient

    var messages: [SparkMessage] = []
    var olderCursor: String?
    var status: AgentStatus = .idle
    var activity: String?
    var pending: [SparkPending] = []
    var outbox: [OutgoingMessage] = []
    /// Photos this phone sent, by the message id the computer stores them
    /// under, so a sent photo stays visible instead of turning into a label.
    var sentPhotos: [String: [Data]] = [:]
    var loaded = false
    var loading = false
    var loadingOlder = false
    var error: String?
    @ObservationIgnored private var refreshQueued = false
    @ObservationIgnored private var refreshing = false

    init(threadId: String, environment: EnvironmentModel) {
        self.threadId = threadId
        self.environment = environment
        client = environment.client
    }

    func refresh() async {
        loading = !loaded
        refreshing = true
        defer {
            loading = false
            refreshing = false
        }
        do {
            let page = try await client.page(threadId: threadId)
            // Keep older pages already loaded above the newest one.
            let newestIds = Set(page.messages.map(\.id))
            let firstNewest = page.messages.first?.date ?? .distantFuture
            let keptOlder = messages.filter { !newestIds.contains($0.id) && $0.date < firstNewest }
            let visible = ClearedChats.visible(keptOlder + page.messages, date: \.date, after: cutoff)
            messages = visible.kept
            if keptOlder.isEmpty { olderCursor = page.olderCursor }
            if visible.reachedCutoff { olderCursor = nil }
            status = page.status
            activity = page.activity
            pending = environment?.inbox.answered.hiding(page.pending, id: \.id) ?? page.pending
            // The computer stores a message under the id Spark sent it with,
            // prefixed "spark:". A send whose answer was lost stays "Sending…"
            // until a page shows it, so every form of its id has to count.
            outbox.removeAll { local in
                local.failed == nil && messages.contains { local.isDelivered(as: $0.id) }
            }
            loaded = true
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    func loadOlder() async {
        guard let cursor = olderCursor, !loadingOlder else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let page = try await client.page(threadId: threadId, before: cursor)
            let known = Set(messages.map(\.id))
            let visible = ClearedChats.visible(page.messages.filter { !known.contains($0.id) }, date: \.date, after: cutoff)
            messages = visible.kept + messages
            olderCursor = visible.reachedCutoff ? nil : page.olderCursor
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Before this, the channel shows nothing: the person cleared it.
    var cutoff: Date? {
        guard let environment else { return nil }
        return ClearedChats.cutoff(environmentId: environment.connection.id, threadId: threadId)
    }

    /// Hides what the person just cleared, without asking the computer.
    func applyCleared() {
        let visible = ClearedChats.visible(messages, date: \.date, after: cutoff)
        messages = visible.kept
        olderCursor = nil
    }

    func apply(_ message: SparkMessage, append: Bool) {
        guard loaded else { return }
        if let cutoff, message.date < cutoff, !messages.contains(where: { $0.id == message.id }) { return }
        if let index = messages.firstIndex(where: { $0.id == message.id }) {
            if append {
                messages[index].text += message.text
                messages[index].streaming = message.streaming
                // The reply is finished: read it whole, in case a piece went missing.
                if !message.streaming { scheduleRefresh() }
            } else {
                messages[index] = message
            }
        } else if append && message.text.isEmpty && !message.streaming {
            // The end of a reply this phone never saw: nothing to show, and
            // the agent's status update brings its preview.
            return
        } else if append && !inSync {
            // A piece of a reply whose start this phone may have missed: read the whole reply.
            scheduleRefresh()
            return
        } else if !append, let last = messages.last, message.date < last.date {
            // A summary for a message this page does not hold: reload rather than
            // add it out of order.
            scheduleRefresh()
            return
        } else {
            // In step with the live feed, an unknown id's first piece starts the reply.
            messages.append(message)
        }
        if message.author.kind == .you {
            outbox.removeAll { $0.isDelivered(as: message.id) }
        }
    }

    /// Loaded, not mid-refresh, and the live feed is up: every piece since
    /// the last page arrived, so pieces can be trusted as they come.
    private var inSync: Bool { loaded && !refreshing && environment?.live == .live }

    func applyStatus(_ agent: SparkAgent) {
        status = agent.status
        activity = agent.activity
        if agent.status != .waiting, !pending.isEmpty { pending = [] }
        if agent.status == .waiting { scheduleRefresh() }
    }

    private func scheduleRefresh() {
        guard !refreshQueued else { return }
        refreshQueued = true
        Task {
            await refresh()
            refreshQueued = false
        }
    }

    /// Sends with `id` as the message's id, so a retry after a lost answer delivers once.
    func send(_ text: String, mentions: [String], id: String = UUID().uuidString, photos: [PhotoDraft] = []) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !photos.isEmpty else { return }
        let local = OutgoingMessage(id: id, text: trimmed, createdAt: .now, photos: photos)
        outbox.append(local)
        if !photos.isEmpty { sentPhotos["spark:" + id] = photos.map(\.jpeg) }
        do {
            let result = try await client.send(threadId: threadId, text: trimmed, mentions: mentions, clientId: local.id, photos: photos)
            if let messageId = result.delivered.first?.messageId, !photos.isEmpty {
                sentPhotos[messageId] = photos.map(\.jpeg)
            }
            if let messageId = result.delivered.first?.messageId {
                if messages.contains(where: { $0.id == messageId }) {
                    outbox.removeAll { $0.id == local.id }
                } else if let index = outbox.firstIndex(where: { $0.id == local.id }) {
                    outbox[index].deliveredId = messageId
                }
            }
            if !loaded { await refresh() }
        } catch {
            if let index = outbox.firstIndex(where: { $0.id == local.id }) {
                outbox[index].failed = error.localizedDescription
            }
        }
    }

    func retry(_ local: OutgoingMessage) async {
        outbox.removeAll { $0.id == local.id }
        await send(local.text, mentions: Mentions.mentioned(in: local.text, agents: environment?.agents ?? []).map(\.vmAgentId), id: local.id, photos: local.photos)
    }

    func discard(_ local: OutgoingMessage) {
        outbox.removeAll { $0.id == local.id }
        sentPhotos["spark:" + local.id] = nil
    }

    func stop() async {
        do { try await client.stop(threadId: threadId) } catch { self.error = error.localizedDescription }
    }

    func answer(_ requestId: String, answers: [String: AnswerValue]) async {
        do {
            try await client.answer(threadId: threadId, requestId: requestId, answers: answers)
            environment?.inbox.answered.add(requestId)
            pending.removeAll { $0.id == requestId }
        } catch {
            self.error = error.localizedDescription
        }
    }

    func approve(_ requestId: String, accept: Bool) async {
        do {
            try await client.approve(threadId: threadId, requestId: requestId, accept: accept)
            environment?.inbox.answered.add(requestId)
            pending.removeAll { $0.id == requestId }
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// `#team`.
@MainActor
@Observable
final class TeamModel {
    @ObservationIgnored weak var environment: EnvironmentModel?
    @ObservationIgnored private let client: SparkClient
    var entries: [SparkTeamEntry] = []
    var olderCursor: String?
    var loaded = false
    var loading = false
    var loadingOlder = false
    var posting = false
    var error: String?
    @ObservationIgnored private var refreshQueued = false

    init(environment: EnvironmentModel) {
        self.environment = environment
        client = environment.client
    }

    func refresh() async {
        loading = !loaded
        defer { loading = false }
        do {
            let page = try await client.team()
            let newest = Set(page.entries.map(\.id))
            let firstNewest = page.entries.first?.date ?? .distantFuture
            let keptOlder = entries.filter { !newest.contains($0.id) && $0.date < firstNewest }
            let visible = ClearedChats.visible(keptOlder + page.entries, date: \.date, after: cutoff)
            entries = visible.kept
            if keptOlder.isEmpty { olderCursor = page.olderCursor }
            if visible.reachedCutoff { olderCursor = nil }
            loaded = true
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    func loadOlder() async {
        guard let cursor = olderCursor, !loadingOlder else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let page = try await client.team(before: cursor)
            let known = Set(entries.map(\.id))
            let visible = ClearedChats.visible(page.entries.filter { !known.contains($0.id) }, date: \.date, after: cutoff)
            entries = visible.kept + entries
            olderCursor = visible.reachedCutoff ? nil : page.olderCursor
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Before this, `#team` shows nothing: the person cleared it.
    var cutoff: Date? {
        guard let environment else { return nil }
        return ClearedChats.cutoff(environmentId: environment.connection.id, threadId: AppModel.teamReadKey)
    }

    func applyCleared() {
        entries = ClearedChats.visible(entries, date: \.date, after: cutoff).kept
        olderCursor = nil
    }

    /// One refresh for a burst of replies finishing together.
    func scheduleRefresh() {
        guard !refreshQueued else { return }
        refreshQueued = true
        Task {
            try? await Task.sleep(nanoseconds: 800_000_000)
            refreshQueued = false
            await refresh()
        }
    }

    /// Posts to `#team`; returns an error to show, or nil. Pass the same `id`
    /// to try a failed post again without posting it twice.
    func post(_ text: String, id: String = UUID().uuidString) async -> String? {
        let mentioned = Mentions.mentioned(in: text, agents: environment?.agents ?? [])
        guard !mentioned.isEmpty else { return "Mention at least one agent with @." }
        posting = true
        defer { posting = false }
        do {
            _ = try await client.postToTeam(text: text, mentions: mentioned.map(\.vmAgentId), clientId: id)
            await refresh()
            return nil
        } catch {
            return error.localizedDescription
        }
    }
}
