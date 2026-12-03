import Foundation

/// The agents list on the home screen: who spoke most recently comes first,
/// and each agent shows how many replies wait for you to read.
enum AgentList {
    /// The host sends at most this many reply times, so a full list may hide more.
    static let replyLimit = 99

    /// Replies written after you last opened the chat and after you cleared it.
    static func unreadCount(replyTimes: [Date], lastRead: Date, cleared: Date?) -> Int {
        let since = max(lastRead, cleared ?? .distantPast)
        return replyTimes.reduce(0) { $1 > since ? $0 + 1 : $0 }
    }

    /// How a count reads in its bubble: "99+" once the host's list is full.
    static func badgeText(_ count: Int) -> String {
        count >= replyLimit ? "\(replyLimit)+" : "\(count)"
    }

    /// When the agent's chat last moved: its newest reply or message.
    static func lastActivity(_ agent: SparkAgent) -> Date? {
        let newestReply = agent.recentReplyTimes?.first.map(SparkDate.parse)
        return [newestReply, agent.lastMessage?.date].compactMap { $0 }.max()
    }

    /// Most recent first. Agents that never spoke keep the host's order, after the rest.
    static func ordered(_ agents: [SparkAgent]) -> [SparkAgent] {
        agents.enumerated()
            .sorted { lhs, rhs in
                switch (lastActivity(lhs.element), lastActivity(rhs.element)) {
                case let (left?, right?) where left != right: return left > right
                case (.some, nil): return true
                case (nil, .some): return false
                default: return lhs.offset < rhs.offset
                }
            }
            .map(\.element)
    }
}
