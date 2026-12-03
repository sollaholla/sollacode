import Foundation

/// `@` mentions: typing, completing, and reading who a message pings.
enum Mentions {
    /// The word being typed after an `@` at the end of the text, or nil.
    static func activeQuery(in text: String) -> String? {
        guard let last = text.split(separator: " ", omittingEmptySubsequences: false).last,
              let newlineSplit = last.split(separator: "\n", omittingEmptySubsequences: false).last,
              newlineSplit.hasPrefix("@") else { return nil }
        let query = String(newlineSplit.dropFirst())
        return query.contains("@") ? nil : query
    }

    /// Agents matching what is typed after `@`, best first.
    static func suggestions(for query: String, in agents: [SparkAgent]) -> [SparkAgent] {
        let q = query.lowercased()
        if q.isEmpty { return agents }
        let starts = agents.filter { $0.name.lowercased().hasPrefix(q) || $0.handle.lowercased().hasPrefix(q) }
        let contains = agents.filter { agent in
            !starts.contains(agent) && (agent.name.lowercased().contains(q) || agent.handle.lowercased().contains(q))
        }
        return starts + contains
    }

    /// The text with the `@word` being typed replaced by the agent's handle.
    static func complete(_ text: String, with agent: SparkAgent) -> String {
        guard activeQuery(in: text) != nil, let at = text.lastIndex(of: "@") else { return text + "@\(agent.handle) " }
        return String(text[..<at]) + "@\(agent.handle) "
    }

    /// Every agent the text mentions by `@handle` or `@Full Name`; `@all` is everyone.
    static func mentioned(in text: String, agents: [SparkAgent]) -> [SparkAgent] {
        let lower = text.lowercased()
        if containsToken("@all", in: lower) || containsToken("@everyone", in: lower) { return agents }
        return agents.filter { agent in
            containsToken("@" + agent.handle.lowercased(), in: lower)
                || containsToken("@" + agent.name.lowercased(), in: lower)
        }
    }

    /// `token` present with nothing word-like right after it ("@ada" in "@ada," but not "@adam").
    private static func containsToken(_ token: String, in text: String) -> Bool {
        var search = text.startIndex ..< text.endIndex
        while let range = text.range(of: token, range: search) {
            let before = range.lowerBound == text.startIndex ? nil : text[text.index(before: range.lowerBound)]
            let after = range.upperBound == text.endIndex ? nil : text[range.upperBound]
            let boundaryBefore = before.map { !$0.isLetter && !$0.isNumber } ?? true
            let boundaryAfter = after.map { !$0.isLetter && !$0.isNumber && $0 != "-" && $0 != "_" } ?? true
            if boundaryBefore && boundaryAfter { return true }
            search = range.upperBound ..< text.endIndex
        }
        return false
    }
}

/// Discord-style runs: consecutive messages from one author within a few
/// minutes of the same day share one header.
enum MessageGrouping {
    static let window: TimeInterval = 7 * 60

    static func startsGroup(_ message: SparkMessage, after previous: SparkMessage?) -> Bool {
        guard let previous else { return true }
        if startsDay(message.date, after: previous.date) { return true }
        if previous.author.kind != message.author.kind || previous.author.name != message.author.name { return true }
        return message.date.timeIntervalSince(previous.date) > window
    }

    /// Whether a day separator goes above something dated `date`.
    static func startsDay(_ date: Date, after previous: Date?) -> Bool {
        guard let previous else { return true }
        return !SparkDate.sameDay(date, previous)
    }
}
