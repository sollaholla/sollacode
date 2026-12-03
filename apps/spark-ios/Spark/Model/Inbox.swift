import Foundation
import Observation

/// Agent mode's countdown on a question: the computer answers it with the
/// recommended choice when the time runs out. `remainingMs` counts from when
/// this phone received it, so the phone's clock never meets the computer's.
struct SparkAutoAnswer: Codable, Hashable {
    let remainingMs: Double
    /// Someone is on the question, so the countdown waits at `remainingMs`.
    let held: Bool
    /// By the computer's clock; only for display elsewhere, never compared here.
    let answerAt: String?
    /// When this phone decoded it: the start of `remainingMs`.
    var receivedAt: Date = .now

    private enum Keys: String, CodingKey { case remainingMs, held, answerAt }

    init(remainingMs: Double, held: Bool, answerAt: String? = nil, receivedAt: Date = .now) {
        self.remainingMs = remainingMs
        self.held = held
        self.answerAt = answerAt
        self.receivedAt = receivedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        remainingMs = try c.decode(Double.self, forKey: .remainingMs)
        held = try c.decode(Bool.self, forKey: .held)
        answerAt = try c.decodeIfPresent(String.self, forKey: .answerAt)
        receivedAt = .now
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        try c.encode(remainingMs, forKey: .remainingMs)
        try c.encode(held, forKey: .held)
        try c.encodeIfPresent(answerAt, forKey: .answerAt)
    }

    /// When the computer will answer, on this phone's clock.
    var deadline: Date { receivedAt.addingTimeInterval(remainingMs / 1000) }

    /// Seconds left at `now`. Paused countdowns stay where they stopped.
    func remaining(at now: Date) -> TimeInterval {
        if held { return max(0, remainingMs / 1000) }
        return max(0, deadline.timeIntervalSince(now))
    }

    /// "0:27": whole seconds, rounded up so it never shows 0:00 early.
    static func format(_ seconds: TimeInterval) -> String {
        let whole = Int(max(0, seconds).rounded(.up))
        return "\(whole / 60):" + String(format: "%02d", whole % 60)
    }
}

extension SparkPending {
    var autoAnswer: SparkAutoAnswer? {
        if case let .question(_, _, _, autoAnswer, _) = self { return autoAnswer }
        return nil
    }
}

/// One thing waiting on the person anywhere on a computer: a question, an
/// approval, an action approval, or a contact suggestion.
struct SparkInboxItem: Decodable, Identifiable, Hashable {
    enum Kind: String, Decodable {
        case question, approval, actionApproval, contactChange
        init(from decoder: Decoder) throws {
            self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .question
        }
    }

    struct Agent: Decodable, Hashable {
        /// Nil for the orchestrator.
        let vmAgentId: String?
        let name: String
        let avatarColor: Int?
    }

    let threadId: String
    let kind: Kind
    let chatTitle: String
    let projectTitle: String?
    /// Nil for an ordinary chat, which has no Spark channel.
    let agent: Agent?
    let pending: SparkPending

    var id: String { threadId + "/" + pending.id }

    /// Who is asking: the agent, or the chat.
    var askerName: String { agent?.name ?? chatTitle }

    /// Where it comes from, under the asker's name.
    var origin: String? {
        let parts = (agent == nil ? [projectTitle] : [chatTitle, projectTitle])
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && $0 != askerName }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// One line for the Home row. Never exposes personal contact details besides name.
    var preview: String {
        switch pending {
        case let .question(_, _, _, _, contactChange) where contactChange != nil:
            guard let contactChange else { return "Contact suggestion" }
            let verb = contactChange.action == .update ? "Update contact" : "Add contact"
            return "\(verb): \(contactChange.displayName)"
        case let .question(_, questions, _, _, _):
            return questions.first?.question ?? "A question"
        case let .approval(_, summary, _, _):
            return summary
        }
    }
}

struct SparkInbox: Decodable {
    let items: [SparkInboxItem]
    let serverTime: String
}

/// Which item a notification asked to open.
struct InboxFocus: Equatable {
    let threadId: String?
    let requestId: String?

    /// The item asked for, else the first from the same chat, else the first of all.
    func pick(in items: [SparkInboxItem]) -> SparkInboxItem? {
        if let requestId, let exact = items.first(where: { $0.pending.id == requestId && (threadId == nil || $0.threadId == threadId) }) {
            return exact
        }
        if let threadId, let sameChat = items.first(where: { $0.threadId == threadId }) { return sameChat }
        return items.first
    }
}

/// Request ids this phone has answered, each hidden for a short while.
final class AnsweredRequests {
    static let window: TimeInterval = 30
    private var answeredAt: [String: Date] = [:]

    func add(_ requestId: String, at now: Date = .now) {
        answeredAt[requestId] = now
    }

    func contains(_ requestId: String, at now: Date = .now) -> Bool {
        answeredAt = answeredAt.filter { now.timeIntervalSince($0.value) < Self.window }
        return answeredAt[requestId] != nil
    }

    func hiding<T>(_ values: [T], id: (T) -> String, at now: Date = .now) -> [T] {
        values.filter { !contains(id($0), at: now) }
    }
}

/// Waiting on you, for one computer.
@MainActor
@Observable
final class InboxModel {
    @ObservationIgnored weak var environment: EnvironmentModel?
    @ObservationIgnored private let client: SparkClient
    var items: [SparkInboxItem] = []
    var loaded = false
    var error: String?
    /// Set by a notification tap; the review screen jumps there and clears it.
    var focus: InboxFocus?
    @ObservationIgnored private var refreshQueued = false
    /// Requests answered from this phone, kept hidden until the computer stops
    /// listing them: a read right after answering can still include them.
    @ObservationIgnored let answered = AnsweredRequests()

    init(environment: EnvironmentModel) {
        self.environment = environment
        client = environment.client
    }

    func refresh() async {
        do {
            items = answered.hiding(try await client.inbox().items, id: \.pending.id)
            loaded = true
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// One read for a burst of changes.
    func scheduleRefresh() {
        guard !refreshQueued else { return }
        refreshQueued = true
        Task {
            try? await Task.sleep(nanoseconds: 250_000_000)
            refreshQueued = false
            await refresh()
        }
    }

    func answer(_ item: SparkInboxItem, answers: [String: AnswerValue]) async {
        await settle(item) { try await self.client.answer(threadId: item.threadId, requestId: item.pending.id, answers: answers) }
    }

    func approve(_ item: SparkInboxItem, accept: Bool) async {
        await settle(item) { try await self.client.approve(threadId: item.threadId, requestId: item.pending.id, accept: accept) }
    }

    func hold(_ item: SparkInboxItem, holderId: String, held: Bool) async {
        try? await client.hold(threadId: item.threadId, requestId: item.pending.id, holderId: holderId, held: held)
    }

    private func settle(_ item: SparkInboxItem, _ respond: () async throws -> Void) async {
        do {
            try await respond()
            error = nil
            answered.add(item.pending.id)
            items.removeAll { $0.id == item.id }
            if let thread = environment?.threads[item.threadId], thread.loaded {
                thread.pending.removeAll { $0.id == item.pending.id }
            }
            await refresh()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

extension AppModel {
    /// Opens Waiting on you, on the item a notification is about when it is still there.
    func openInbox(environmentId: String, threadId: String? = nil, requestId: String? = nil) {
        guard let model = environments[environmentId] else { return }
        model.inbox.focus = InboxFocus(threadId: threadId, requestId: requestId)
        open(.inbox(environmentId: environmentId))
    }
}

extension PendingActions {
    /// Answers through Waiting on you, for any chat.
    @MainActor
    init(item: SparkInboxItem, inbox: InboxModel) {
        self.init(
            answer: { _, answers in await inbox.answer(item, answers: answers) },
            approve: { _, accept in await inbox.approve(item, accept: accept) },
            hold: { _, holderId, held in await inbox.hold(item, holderId: holderId, held: held) }
        )
    }
}
