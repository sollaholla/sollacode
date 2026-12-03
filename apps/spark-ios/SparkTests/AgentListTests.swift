import XCTest
@testable import Spark

final class AgentListTests: XCTestCase {
    private func agent(_ id: String, last: String? = nil, replies: [String]? = nil) -> SparkAgent {
        SparkAgent(
            vmAgentId: id, name: id, handle: id, purpose: "", threadId: "thread-\(id)", avatarColor: nil,
            status: .idle, activity: nil,
            lastMessage: last.map {
                SparkMessage(id: "m-\(id)", threadId: "thread-\(id)",
                             author: SparkAuthor(kind: .agent, name: id, threadId: nil, vmAgentId: nil, avatarColor: nil), text: "hi", createdAt: $0, streaming: false)
            },
            recentReplyTimes: replies, callable: false
        )
    }

    func testCountsRepliesAfterLastReadAndClear() {
        let times = [3, 2, 1].map { Date(timeIntervalSince1970: TimeInterval($0)) }
        XCTAssertEqual(AgentList.unreadCount(replyTimes: times, lastRead: .distantPast, cleared: nil), 3)
        XCTAssertEqual(AgentList.unreadCount(replyTimes: times, lastRead: Date(timeIntervalSince1970: 1), cleared: nil), 2)
        XCTAssertEqual(
            AgentList.unreadCount(replyTimes: times, lastRead: .distantPast, cleared: Date(timeIntervalSince1970: 2)), 1)
        XCTAssertEqual(AgentList.unreadCount(replyTimes: [], lastRead: .distantPast, cleared: nil), 0)
    }

    func testBadgeCapsAtTheHostLimit() {
        XCTAssertEqual(AgentList.badgeText(3), "3")
        XCTAssertEqual(AgentList.badgeText(98), "98")
        XCTAssertEqual(AgentList.badgeText(99), "99+")
    }

    func testMostRecentFirstAndSilentAgentsKeepTheirOrder() {
        let agents = [
            agent("quiet1"),
            agent("old", last: "2026-11-19T10:00:00.000Z"),
            agent("quiet2"),
            agent("new", last: "2026-11-19T09:00:00.000Z", replies: ["2026-11-19T12:00:00.000Z"]),
            agent("mid", last: "2026-11-19T11:00:00.000Z"),
        ]
        XCTAssertEqual(AgentList.ordered(agents).map(\.vmAgentId), ["new", "mid", "old", "quiet1", "quiet2"])
    }
}
