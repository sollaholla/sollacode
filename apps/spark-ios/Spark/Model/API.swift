import Foundation

// The `/api/spark` contract, mirrored from packages/contracts/src/spark.ts.
// Unknown enum values decode to a fallback so a newer host never breaks Spark.

struct SparkAuthor: Codable, Hashable {
    enum Kind: String, Codable { case you, agent, chat }
    let kind: Kind
    let name: String
    let threadId: String?
    let vmAgentId: String?
    let avatarColor: Int?

    static let you = SparkAuthor(kind: .you, name: "You", threadId: nil, vmAgentId: nil, avatarColor: nil)
}

struct SparkMessage: Codable, Identifiable, Hashable {
    let id: String
    let threadId: String
    let author: SparkAuthor
    var text: String
    let createdAt: String
    var streaming: Bool
    /// A short version of a long agent update that was not a reply to you,
    /// written by the computer. The full text stays one tap away.
    var summary: String? = nil
    /// Photos and voice notes the message carries, by name.
    var attachments: [SparkMessageAttachment]? = nil
    /// An agent's reply to one of your messages: which, and how it starts. Missing from older hosts.
    var replyTo: SparkReplyTo? = nil
    /// Pictures on the computer that an agent's reply points at, in order. Missing from older hosts.
    var images: [SparkMessageImage]? = nil
    /// Documents (such as PDFs) on the computer that an agent's reply points at. Missing from older hosts.
    var files: [SparkMessageFile]? = nil
    /// Web URLs that an agent's reply references, in order. Missing from older hosts.
    var links: [SparkMessageLink]? = nil

    var date: Date { SparkDate.parse(createdAt) }

    /// One line for lists: the words, or what was attached when there are none.
    var previewText: String {
        let words = Markdown.plain(text)
        guard words.isEmpty else { return words }
        if let images, !images.isEmpty { return images.count == 1 ? "Photo" : "\(images.count) photos" }
        if let files, !files.isEmpty { return files.count == 1 ? files[0].name : "\(files.count) PDFs" }
        if let firstLink = links?.first { return firstLink.label ?? firstLink.host }
        guard let first = attachments?.first else { return words }
        if first.kind == .audio { return "Voice note" }
        let count = attachments?.count ?? 1
        return count == 1 ? "Photo" : "\(count) photos"
    }

    /// The summary to show in place of the text, when there is one.
    var shownSummary: String? {
        guard let summary, !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return summary
    }
}

struct SparkReplyTo: Codable, Hashable {
    let messageId: String
    let excerpt: String
}

/// A picture an agent's reply names; fetched by its position, never by path.
struct SparkMessageImage: Codable, Hashable {
    let name: String
}

/// A document (currently PDF) an agent's reply names; fetched by its position, never by path.
struct SparkMessageFile: Codable, Hashable {
    enum Kind: String, Codable, Hashable {
        case pdf
        case unknown
        init(from decoder: Decoder) throws {
            self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
        }
    }
    let kind: Kind
    let name: String
}

/// A web URL an agent's reply references; preview metadata is fetched from the host by position.
struct SparkMessageLink: Codable, Hashable {
    let url: String
    let host: String
    var label: String? = nil
}

/// Open Graph / HTML preview metadata resolved by the host for a referenced link.
struct SparkLinkPreview: Codable, Hashable {
    let url: String
    let host: String
    let title: String?
    let description: String?
    let siteName: String?
    let hasImage: Bool
}

struct SparkMessageAttachment: Codable, Hashable {
    enum Kind: String, Codable { case image, audio }
    let kind: Kind
    let name: String
}

/// Whether a computer summarizes long agent updates for Spark, and how short.
struct SparkSummarySettings: Codable, Hashable {
    static let range: ClosedRange<Int> = 60 ... 280
    var enabled: Bool
    var maxChars: Int
}

struct SparkQuestion: Codable, Hashable, Identifiable {
    struct Option: Codable, Hashable {
        let label: String
        let description: String
    }
    let id: String
    let header: String
    let question: String
    let options: [Option]
    let multiSelect: Bool
}

struct SparkContactChangeField: Codable, Hashable, Identifiable {
    let key: String
    let label: String
    let value: String
    let previousValue: String?
    let sensitive: Bool

    var id: String { key }
}

struct SparkContactChange: Codable, Hashable {
    enum Action: String, Codable, Hashable {
        case add
        case update
        init(from decoder: Decoder) throws {
            self = Action(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .add
        }
    }

    let action: Action
    let displayName: String
    let reason: String
    let existingContactId: String?
    let fields: [SparkContactChangeField]
}

enum SparkPending: Codable, Hashable, Identifiable {
    /// `autoAnswer` is Agent mode's countdown, when one runs on the question.
    case question(
        requestId: String,
        questions: [SparkQuestion],
        createdAt: String,
        autoAnswer: SparkAutoAnswer? = nil,
        contactChange: SparkContactChange? = nil
    )
    case approval(requestId: String, summary: String, detail: String?, createdAt: String)

    var id: String {
        switch self {
        case let .question(requestId, _, _, _, _), let .approval(requestId, _, _, _): return requestId
        }
    }

    private enum Keys: String, CodingKey {
        case kind, requestId, questions, createdAt, summary, detail, autoAnswer, contactChange
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let requestId = try c.decode(String.self, forKey: .requestId)
        let createdAt = try c.decode(String.self, forKey: .createdAt)
        if try c.decode(String.self, forKey: .kind) == "question" {
            self = .question(
                requestId: requestId,
                questions: try c.decode([SparkQuestion].self, forKey: .questions),
                createdAt: createdAt,
                autoAnswer: try c.decodeIfPresent(SparkAutoAnswer.self, forKey: .autoAnswer),
                contactChange: try c.decodeIfPresent(SparkContactChange.self, forKey: .contactChange)
            )
        } else {
            self = .approval(
                requestId: requestId,
                summary: try c.decode(String.self, forKey: .summary),
                detail: try c.decodeIfPresent(String.self, forKey: .detail),
                createdAt: createdAt
            )
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        switch self {
        case let .question(requestId, questions, createdAt, autoAnswer, contactChange):
            try c.encode("question", forKey: .kind)
            try c.encode(requestId, forKey: .requestId)
            try c.encode(questions, forKey: .questions)
            try c.encode(createdAt, forKey: .createdAt)
            try c.encodeIfPresent(autoAnswer, forKey: .autoAnswer)
            try c.encodeIfPresent(contactChange, forKey: .contactChange)
        case let .approval(requestId, summary, detail, createdAt):
            try c.encode("approval", forKey: .kind)
            try c.encode(requestId, forKey: .requestId)
            try c.encode(summary, forKey: .summary)
            try c.encodeIfPresent(detail, forKey: .detail)
            try c.encode(createdAt, forKey: .createdAt)
        }
    }
}

enum AgentStatus: String, Codable, Hashable {
    case working, waiting, idle, stopped
    init(from decoder: Decoder) throws {
        self = AgentStatus(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .idle
    }
}

struct SparkAgent: Codable, Identifiable, Hashable {
    let vmAgentId: String
    let name: String
    let handle: String
    let purpose: String
    let threadId: String
    let avatarColor: Int?
    var status: AgentStatus
    var activity: String?
    var lastMessage: SparkMessage?
    /// When the agent's latest finished replies were written, newest first,
    /// for the unread count. Missing from older hosts.
    var recentReplyTimes: [String]? = nil
    let callable: Bool

    var id: String { vmAgentId }
    /// The orchestrator is listed with its thread id as its agent id.
    var isOrchestrator: Bool { vmAgentId == threadId }
}

struct AgentCall: Codable, Identifiable, Hashable {
    enum Direction: String, Codable { case incoming, outgoing }
    let callId: String
    let vmAgentId: String
    let direction: Direction
    let reason: String
    let topic: String?
    /// The whole reason when `topic` is cut short. Missing from older hosts.
    var context: String? = nil
    let status: String
    let answeredBy: String?
    let createdAt: String
    let expiresAt: String?

    var id: String { callId }
    var isRinging: Bool { status == "ringing" }
    var isOpen: Bool { status == "ringing" || status == "active" }
}

struct SparkHome: Codable, Hashable {
    let environmentId: String
    let label: String
    var agents: [SparkAgent]
    let latestTeamEntryAt: String?
    /// Newest message between agents; your own posts don't count. Missing from older hosts.
    var latestTeamChatterAt: String?
    var calls: [AgentCall]
    let serverTime: String
}

struct SparkThreadPage: Codable {
    let threadId: String
    let messages: [SparkMessage]
    let olderCursor: String?
    let status: AgentStatus
    let activity: String?
    let pending: [SparkPending]
}

struct SparkTeamEntry: Codable, Identifiable, Hashable {
    struct Recipient: Codable, Hashable {
        let to: SparkAuthor
        let messageId: String
        let reply: SparkMessage?
    }
    let id: String
    let createdAt: String
    let from: SparkAuthor
    let text: String
    let recipients: [Recipient]

    var date: Date { SparkDate.parse(createdAt) }
}

struct SparkTeamPage: Codable {
    let entries: [SparkTeamEntry]
    let olderCursor: String?
}

struct SparkSendResult: Codable {
    struct Delivered: Codable { let threadId: String; let messageId: String }
    let delivered: [Delivered]
}

struct SparkWebSession: Codable {
    let cookieName: String
    let cookieValue: String
    let expiresAt: String
}

/// An answer to one question: a label, or several for a multiple-choice one.
enum AnswerValue: Encodable, Hashable {
    case one(String)
    case many([String])

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case let .one(value): try container.encode(value)
        case let .many(values): try container.encode(values)
        }
    }
}

struct NotificationPreferences: Codable, Hashable {
    var replies = true
    var requests = true
    var calls = true
    var mutedAgents: [String] = []
}

/// One line of `/api/spark/stream`.
enum SparkStreamEvent: Decodable {
    case hello
    case message(append: Bool, message: SparkMessage)
    case agent(SparkAgent)
    case team
    case calls([AgentCall])
    /// Something waiting on the person changed: read `/inbox` (and an open chat) again.
    case inbox
    case unknown

    private enum Keys: String, CodingKey { case type, mode, message, agent, calls }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .type) {
        case "hello": self = .hello
        case "message":
            self = .message(
                append: (try c.decodeIfPresent(String.self, forKey: .mode)) == "append",
                message: try c.decode(SparkMessage.self, forKey: .message)
            )
        case "agent": self = .agent(try c.decode(SparkAgent.self, forKey: .agent))
        case "team": self = .team
        case "calls": self = .calls(try c.decode([AgentCall].self, forKey: .calls))
        case "inbox": self = .inbox
        default: self = .unknown
        }
    }
}

/// The host's own description of itself (`/.well-known/t3/environment`).
struct EnvironmentDescriptor: Decodable {
    let environmentId: String
    let label: String
}

enum SparkDate {
    private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let plain = ISO8601DateFormatter()

    static func parse(_ value: String) -> Date {
        fractional.date(from: value) ?? plain.date(from: value) ?? .distantPast
    }

    /// "now", "4m", "2h", "Tue", "Mar 3": short enough for a list row.
    static func short(_ date: Date, now: Date = .now) -> String {
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 { return "now" }
        if seconds < 3600 { return "\(Int(seconds / 60))m" }
        if Calendar.current.isDateInToday(date) { return "\(Int(seconds / 3600))h" }
        if seconds < 6 * 86400 { return date.formatted(.dateTime.weekday(.abbreviated)) }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }

    static func time(_ date: Date) -> String {
        date.formatted(date: .omitted, time: .shortened)
    }

    /// "Today", "Yesterday", "Tuesday, November 18": a separator between days.
    static func day(_ date: Date, now: Date = .now) -> String {
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return "Today" }
        if calendar.isDateInYesterday(date) { return "Yesterday" }
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        return sameYear
            ? date.formatted(.dateTime.weekday(.wide).month(.wide).day())
            : date.formatted(.dateTime.month(.wide).day().year())
    }

    static func sameDay(_ a: Date, _ b: Date) -> Bool {
        Calendar.current.isDate(a, inSameDayAs: b)
    }
}
