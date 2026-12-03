import XCTest
@testable import Spark

final class PairingLinkTests: XCTestCase {
    func testReadsSparkCodes() {
        let link = PairingLink.parse("spark://pair?host=https%3A%2F%2Fstudio.example.ts.net&token=abc123")
        XCTAssertEqual(link?.host.absoluteString, "https://studio.example.ts.net/")
        XCTAssertEqual(link?.token, "abc123")
    }

    func testReadsSollaConnectionLinks() {
        let link = PairingLink.parse("https://studio.example.ts.net/pair#token=xyz")
        XCTAssertEqual(link?.host.absoluteString, "https://studio.example.ts.net/")
        XCTAssertEqual(link?.token, "xyz")
        XCTAssertEqual(PairingLink.parse("http://127.0.0.1:38773/pair?token=t")?.host.absoluteString, "http://127.0.0.1:38773/")
    }

    func testRefusesLinksWithoutACodeOrWithCredentials() {
        XCTAssertNil(PairingLink.parse("https://studio.example.ts.net/pair"))
        XCTAssertNil(PairingLink.parse("spark://pair?host=ftp://x&token=a"))
        XCTAssertNil(PairingLink.parse("spark://pair?host=https://user:pw@x.example&token=a"))
        XCTAssertNil(PairingLink.parse("hello"))
    }
}

final class MentionTests: XCTestCase {
    private let agents = [
        SparkAgent(vmAgentId: "a1", name: "Ada", handle: "ada", purpose: "", threadId: "t1", avatarColor: 0, status: .idle, activity: nil, lastMessage: nil, callable: true),
        SparkAgent(vmAgentId: "a2", name: "Adam Reed", handle: "adam-reed", purpose: "", threadId: "t2", avatarColor: 1, status: .idle, activity: nil, lastMessage: nil, callable: true),
        SparkAgent(vmAgentId: "a3", name: "Max", handle: "max", purpose: "", threadId: "t3", avatarColor: 2, status: .idle, activity: nil, lastMessage: nil, callable: true),
    ]

    func testFindsTheWordBeingTyped() {
        XCTAssertEqual(Mentions.activeQuery(in: "hey @ad"), "ad")
        XCTAssertEqual(Mentions.activeQuery(in: "@"), "")
        XCTAssertEqual(Mentions.activeQuery(in: "line one\n@ma"), "ma")
        XCTAssertNil(Mentions.activeQuery(in: "@ada done"))
        XCTAssertNil(Mentions.activeQuery(in: "mail me@x.com"))
    }

    func testSuggestsPrefixMatchesFirst() {
        XCTAssertEqual(Mentions.suggestions(for: "ad", in: agents).map(\.vmAgentId), ["a1", "a2"])
        XCTAssertEqual(Mentions.suggestions(for: "reed", in: agents).map(\.vmAgentId), ["a2"])
    }

    func testCompletesWithTheHandle() {
        XCTAssertEqual(Mentions.complete("hey @ad", with: agents[1]), "hey @adam-reed ")
    }

    func testReadsWhoAMessagePings() {
        XCTAssertEqual(Mentions.mentioned(in: "@ada and @max, standup?", agents: agents).map(\.vmAgentId), ["a1", "a3"])
        XCTAssertEqual(Mentions.mentioned(in: "@adam-reed please", agents: agents).map(\.vmAgentId), ["a2"])
        XCTAssertEqual(Mentions.mentioned(in: "ask @Adam Reed", agents: agents).map(\.vmAgentId), ["a2"])
        XCTAssertEqual(Mentions.mentioned(in: "@all ship it", agents: agents).count, 3)
        XCTAssertTrue(Mentions.mentioned(in: "no pings", agents: agents).isEmpty)
    }
}

final class OrbTests: XCTestCase {
    // Expected values come from agentOrb() in packages/client-runtime.
    func testPicksTheSameOrbAsSollaCode() {
        XCTAssertEqual(Orbs.name(agentId: "agent-ada", avatarColor: nil), "pulsar")
        XCTAssertEqual(Orbs.name(agentId: "7f9c2a10-1b2c-4d5e-8f90-123456789abc", avatarColor: nil), "abyss")
        XCTAssertEqual(Orbs.name(agentId: "x", avatarColor: nil), "tempest")
        XCTAssertEqual(Orbs.name(agentId: "any", avatarColor: 20), "saturn")
    }

    func testEveryOrbShipsItsThreeLayers() {
        for name in Orbs.names {
            for layer in ["deep", "dust", "glass"] {
                XCTAssertNotNil(Orbs.layer(name, layer), "\(name)-\(layer)")
            }
        }
    }
}

final class FeedTests: XCTestCase {
    private func message(_ id: String, _ kind: SparkAuthor.Kind, _ name: String, _ at: String) -> SparkMessage {
        SparkMessage(id: id, threadId: "t", author: SparkAuthor(kind: kind, name: name, threadId: nil, vmAgentId: nil, avatarColor: nil), text: "x", createdAt: at, streaming: false)
    }

    func testGroupsRunsByAuthorAndTime() {
        let a = message("1", .agent, "Ada", "2026-01-01T10:00:00.000Z")
        let b = message("2", .agent, "Ada", "2026-01-01T10:03:00.000Z")
        let c = message("3", .agent, "Ada", "2026-01-01T10:20:00.000Z")
        let d = message("4", .you, "You", "2026-01-01T10:21:00.000Z")
        XCTAssertTrue(MessageGrouping.startsGroup(a, after: nil))
        XCTAssertFalse(MessageGrouping.startsGroup(b, after: a))
        XCTAssertTrue(MessageGrouping.startsGroup(c, after: b))
        XCTAssertTrue(MessageGrouping.startsGroup(d, after: c))
    }

    func testDecodesStreamLines() throws {
        let line = #"{"type":"message","mode":"append","message":{"id":"m","threadId":"t","author":{"kind":"agent","name":"Ada","threadId":"t","vmAgentId":"a","avatarColor":3},"text":"Hel","createdAt":"2026-01-01T00:00:00.000Z","streaming":true}}"#
        guard case let .message(append, message) = try JSONDecoder().decode(SparkStreamEvent.self, from: Data(line.utf8)) else {
            return XCTFail("not a message")
        }
        XCTAssertTrue(append)
        XCTAssertEqual(message.text, "Hel")
        let calls = #"{"type":"calls","calls":[]}"#
        guard case .calls = try JSONDecoder().decode(SparkStreamEvent.self, from: Data(calls.utf8)) else { return XCTFail("not calls") }
        let future = #"{"type":"something-new"}"#
        guard case .unknown = try JSONDecoder().decode(SparkStreamEvent.self, from: Data(future.utf8)) else { return XCTFail("not unknown") }
    }

    func testDecodesPendingQuestionsAndApprovals() throws {
        let json = #"[{"kind":"question","requestId":"r1","createdAt":"2026-01-01T00:00:00.000Z","questions":[{"id":"q","header":"Pick","question":"Which?","options":[{"label":"A","description":""}],"multiSelect":false}]},{"kind":"approval","requestId":"r2","createdAt":"2026-01-01T00:00:00.000Z","summary":"Run tests","detail":null}]"#
        let pending = try JSONDecoder().decode([SparkPending].self, from: Data(json.utf8))
        XCTAssertEqual(pending.map(\.id), ["r1", "r2"])
    }

    func testAnswersSingleChoiceAsOneLabel() throws {
        let data = try JSONEncoder().encode(["q": AnswerValue.one("A"), "m": AnswerValue.many(["A", "B"])])
        let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        XCTAssertEqual(object?["q"] as? String, "A")
        XCTAssertEqual(object?["m"] as? [String], ["A", "B"])
    }

    func testMarkdownSplitsCodeBlocksAndPlainPreviews() {
        let blocks = Markdown.blocks("Done.\n```\nnpm test\n```\nAll green")
        XCTAssertEqual(blocks, [.text("Done."), .code("npm test"), .text("All green")])
        XCTAssertEqual(Markdown.plain("**Done.** See [the PR](https://x.test)"), "Done. See the PR")
    }

    func testMarkdownKeepsTablesInColumnsAndBoldHeadings() {
        let blocks = Markdown.blocks("Results:\n| Test | Result |\n|---|:---:|\n| api | pass |\nAll good")
        XCTAssertEqual(blocks, [.text("Results:"), .code("Test  Result\napi   pass"), .text("All good")])
        let heading = Markdown.attributed("## **Next** steps")
        XCTAssertEqual(String(heading.characters), "Next steps")
        XCTAssertEqual(heading.runs.first?.inlinePresentationIntent, .stronglyEmphasized)
        let inline = Markdown.attributed("Run `npm test` then *ship* [it](https://x.test)")
        XCTAssertEqual(String(inline.characters), "Run npm test then ship it")
        XCTAssertTrue(inline.runs.contains { $0.inlinePresentationIntent == .code })
        XCTAssertTrue(inline.runs.contains { $0.link != nil })
    }

    func testDecodesASummaryAndHidesAnEmptyOne() throws {
        let json = #"{"id":"m","threadId":"t","author":{"kind":"agent","name":"Ada","threadId":"t","vmAgentId":"a","avatarColor":3},"text":"A long report","createdAt":"2026-01-01T00:00:00.000Z","streaming":false,"summary":"Report is in."}"#
        let message = try JSONDecoder().decode(SparkMessage.self, from: Data(json.utf8))
        XCTAssertEqual(message.shownSummary, "Report is in.")
        let older = #"{"id":"m","threadId":"t","author":{"kind":"agent","name":"Ada","threadId":"t","vmAgentId":"a","avatarColor":3},"text":"Hi","createdAt":"2026-01-01T00:00:00.000Z","streaming":false}"#
        XCTAssertNil(try JSONDecoder().decode(SparkMessage.self, from: Data(older.utf8)).shownSummary)
        var blank = message
        blank.summary = "  "
        XCTAssertNil(blank.shownSummary)
    }
}

final class DayTests: XCTestCase {
    private func at(_ iso: String) -> Date { SparkDate.parse(iso) }

    func testSeparatesDaysAndBreaksRunsAtMidnight() {
        let calendar = Calendar.current
        let evening = calendar.date(bySettingHour: 23, minute: 58, second: 0, of: .now)!
        let afterMidnight = evening.addingTimeInterval(4 * 60)
        XCTAssertTrue(MessageGrouping.startsDay(afterMidnight, after: evening))
        XCTAssertFalse(MessageGrouping.startsDay(evening.addingTimeInterval(60), after: evening))
        XCTAssertTrue(MessageGrouping.startsDay(evening, after: nil))
        let iso = ISO8601DateFormatter()
        let a = SparkMessage(id: "1", threadId: "t", author: SparkAuthor(kind: .agent, name: "Ada", threadId: nil, vmAgentId: nil, avatarColor: nil), text: "x", createdAt: iso.string(from: evening), streaming: false)
        let b = SparkMessage(id: "2", threadId: "t", author: a.author, text: "y", createdAt: iso.string(from: afterMidnight), streaming: false)
        XCTAssertTrue(MessageGrouping.startsGroup(b, after: a))
    }

    func testNamesTodayYesterdayAndOlderDays() {
        XCTAssertEqual(SparkDate.day(.now), "Today")
        XCTAssertEqual(SparkDate.day(Calendar.current.date(byAdding: .day, value: -1, to: .now)!), "Yesterday")
        let older = SparkDate.day(at("2020-03-04T12:00:00.000Z"), now: at("2026-01-01T00:00:00.000Z"))
        XCTAssertTrue(older.contains("2020"), older)
    }
}

final class NotificationRoutingTests: XCTestCase {
    func testReadsTheSparkDictionary() {
        let info = SparkNotificationInfo(["aps": [:], "spark": ["kind": "request", "environmentId": "studio-mac", "threadId": "t1", "vmAgentId": "a1"]])
        XCTAssertEqual(info?.kind, "request")
        XCTAssertEqual(info?.environmentId, "studio-mac")
        XCTAssertEqual(info?.threadId, "t1")
        XCTAssertEqual(info?.vmAgentId, "a1")
        XCTAssertNil(SparkNotificationInfo(["aps": [:]]))
    }

    func testAnsweringKeepsTheSameCallCover() {
        let call = AgentCall(callId: "c1", vmAgentId: "a1", direction: .incoming, reason: "question", topic: nil, status: "ringing", answeredBy: nil, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: nil)
        let presentation = CallPresentation(environmentId: "studio-mac", call: call)
        XCTAssertEqual(CallScreen.ringing(presentation).id, CallScreen.inCall(presentation).id)
    }
}

@MainActor
final class ThreadModelTests: XCTestCase {
    private var environment: EnvironmentModel?

    private func makeThread() -> ThreadModel {
        let connection = Connection(id: "studio-mac", label: "Studio Mac", baseURL: URL(string: "https://studio.invalid")!, pairedAt: .now)
        let environment = EnvironmentModel(connection: connection, client: SparkClient(baseURL: connection.baseURL, token: "t"), app: AppModel.shared)
        self.environment = environment
        let thread = environment.thread("t1")
        thread.loaded = true
        return thread
    }

    private func message(_ id: String, _ kind: SparkAuthor.Kind, _ text: String, streaming: Bool = false) -> SparkMessage {
        SparkMessage(id: id, threadId: "t1", author: SparkAuthor(kind: kind, name: kind == .you ? "You" : "Ada", threadId: nil, vmAgentId: nil, avatarColor: nil), text: text, createdAt: "2026-01-01T00:00:00.000Z", streaming: streaming)
    }

    func testASentMessageReplacesItsOutboxRowById() {
        let thread = makeThread()
        thread.outbox = [OutgoingMessage(id: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", text: "Status?", createdAt: .now)]
        thread.apply(message("6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", .you, "Status?"), append: false)
        XCTAssertTrue(thread.outbox.isEmpty)
        XCTAssertEqual(thread.messages.map(\.id), ["6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f"])
    }

    func testStreamedPiecesJoinAndAStrayPieceIsNotShownAlone() {
        let thread = makeThread()
        thread.apply(message("r1", .agent, "Hel", streaming: true), append: false)
        thread.apply(message("r1", .agent, "lo", streaming: true), append: true)
        XCTAssertEqual(thread.messages.first?.text, "Hello")
        // A piece of a reply whose start never arrived waits for the whole reply.
        thread.apply(message("r2", .agent, "orphan", streaming: true), append: true)
        XCTAssertEqual(thread.messages.map(\.id), ["r1"])
    }

    func testAThreadOutlivesItsRemovedComputer() async {
        let thread = makeThread()
        environment = nil
        // Used to crash: the thread read its computer after Spark forgot it.
        await thread.retry(OutgoingMessage(id: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", text: "hi", createdAt: .now))
        XCTAssertNil(thread.environment)
    }
}

@MainActor
final class LiveFeedTests: XCTestCase {
    func testAFirstPieceStartsTheReplyWhileTheFeedIsLive() {
        let connection = Connection(id: "studio-mac", label: "Studio Mac", baseURL: URL(string: "https://studio.invalid")!, pairedAt: .now)
        let environment = EnvironmentModel(connection: connection, client: SparkClient(baseURL: connection.baseURL, token: "t"), app: AppModel.shared)
        environment.live = .live
        let thread = environment.thread("t1")
        thread.loaded = true
        let author = SparkAuthor(kind: .agent, name: "Ada", threadId: nil, vmAgentId: nil, avatarColor: nil)
        thread.apply(SparkMessage(id: "r1", threadId: "t1", author: author, text: "Hel", createdAt: "2026-01-01T00:00:00.000Z", streaming: true), append: true)
        thread.apply(SparkMessage(id: "r1", threadId: "t1", author: author, text: "lo", createdAt: "2026-01-01T00:00:00.000Z", streaming: true), append: true)
        XCTAssertEqual(thread.messages.map(\.text), ["Hello"])
    }

    func testOnlyTheSameIdClearsAnOutboxRow() {
        let connection = Connection(id: "studio-mac", label: "Studio Mac", baseURL: URL(string: "https://studio.invalid")!, pairedAt: .now)
        let environment = EnvironmentModel(connection: connection, client: SparkClient(baseURL: connection.baseURL, token: "t"), app: AppModel.shared)
        let thread = environment.thread("t1")
        thread.loaded = true
        thread.outbox = [OutgoingMessage(id: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", text: "ok", createdAt: .now)]
        // An earlier "ok" arriving doesn't stand in for the one still sending.
        thread.apply(SparkMessage(id: "older", threadId: "t1", author: .you, text: "ok", createdAt: "2026-01-01T00:00:00.000Z", streaming: false), append: false)
        XCTAssertEqual(thread.outbox.count, 1)
    }

    func testReadsThePageBackground() {
        XCTAssertNotNil(CallWebView.Coordinator.color("rgb(12, 11, 10)"))
        XCTAssertNotNil(CallWebView.Coordinator.color("rgba(12, 11, 10, 1)"))
        XCTAssertNil(CallWebView.Coordinator.color("rgba(0, 0, 0, 0)"))
    }
}

@MainActor
final class StreamEdgeTests: XCTestCase {
    private var environment: EnvironmentModel?

    private func liveThread() -> ThreadModel {
        let connection = Connection(id: "studio-mac", label: "Studio Mac", baseURL: URL(string: "https://studio.invalid")!, pairedAt: .now)
        let environment = EnvironmentModel(connection: connection, client: SparkClient(baseURL: connection.baseURL, token: "t"), app: AppModel.shared)
        environment.live = .live
        self.environment = environment
        let thread = environment.thread("t1")
        thread.loaded = true
        return thread
    }

    func testTheEmptyEndOfAnUnseenReplyAddsNoRow() {
        let thread = liveThread()
        let author = SparkAuthor(kind: .agent, name: "Ada", threadId: nil, vmAgentId: nil, avatarColor: nil)
        thread.apply(SparkMessage(id: "r9", threadId: "t1", author: author, text: "", createdAt: "2026-01-01T00:00:00.000Z", streaming: false), append: true)
        XCTAssertTrue(thread.messages.isEmpty)
    }

    func testAnOlderHostsOwnIdStillClearsTheOutbox() {
        let thread = liveThread()
        var local = OutgoingMessage(id: "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f", text: "ok", createdAt: .now)
        local.deliveredId = "host-minted"
        thread.outbox = [local]
        thread.apply(SparkMessage(id: "host-minted", threadId: "t1", author: .you, text: "ok", createdAt: "2026-01-01T00:00:00.000Z", streaming: false), append: false)
        XCTAssertTrue(thread.outbox.isEmpty)
    }
}

final class ClearingAndReplyTests: XCTestCase {
    private func defaults() -> UserDefaults {
        let name = "spark-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    func testClearingHidesWhatCameBeforeAndStopsOlderPages() {
        let store = defaults()
        let noon = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertNil(ClearedChats.cutoff(environmentId: "mac", threadId: "t", defaults: store))
        ClearedChats.clear(environmentId: "mac", threadId: "t", at: noon, defaults: store)
        ClearedChats.clearAll(at: noon.addingTimeInterval(-60), defaults: store)
        XCTAssertEqual(ClearedChats.cutoff(environmentId: "mac", threadId: "t", defaults: store), noon)
        XCTAssertEqual(ClearedChats.cutoff(environmentId: "mac", threadId: "other", defaults: store), noon.addingTimeInterval(-60))

        let dates = [noon.addingTimeInterval(-10), noon, noon.addingTimeInterval(10)]
        let visible = ClearedChats.visible(dates, date: { $0 }, after: noon)
        XCTAssertEqual(visible.kept, [noon, noon.addingTimeInterval(10)])
        XCTAssertTrue(visible.reachedCutoff)
        XCTAssertFalse(ClearedChats.visible(dates, date: { $0 }, after: nil).reachedCutoff)
    }

    func testReplyQuotesAPlainOpening() {
        XCTAssertEqual(ReplyQuote.make("**Done.** Want me to ship it?"), "> Done. Want me to ship it?\n\n")
        let long = String(repeating: "word ", count: 60)
        XCTAssertTrue(ReplyQuote.make(long).hasSuffix("…\n\n"))
    }

    func testMarkdownLinksBareAddressesAndDrawsTaskLists() {
        let linked = Markdown.attributed("See https://example.com/run for the log")
        XCTAssertTrue(linked.runs.contains { $0.link?.absoluteString == "https://example.com/run" })
        let tasks = Markdown.attributed("- [x] tests\n- [ ] ship")
        XCTAssertEqual(String(tasks.characters), "☑︎  tests\n☐  ship")
    }

    func testASendMatchesItsStoredSparkId() {
        let local = OutgoingMessage(id: "abc", text: "hi", createdAt: .now)
        XCTAssertTrue(local.isDelivered(as: "spark:abc"))
        XCTAssertFalse(local.isDelivered(as: "spark:other"))
    }
}

final class MessagePreviewTests: XCTestCase {
    func testLeavesShortMessagesWhole() {
        XCTAssertNil(Markdown.preview("Done. Tests pass."))
        XCTAssertNil(Markdown.preview("  One paragraph,\nwith a second line.\n\n"))
    }

    func testFoldsToTheFirstParagraph() {
        XCTAssertEqual(Markdown.preview("Shipped the fix.\n\nHere is everything I changed, at length."), "Shipped the fix.")
        XCTAssertEqual(Markdown.preview("Summary first.\n   \nThen more."), "Summary first.")
    }

    func testCutsALongParagraphAtAWord() {
        let long = Array(repeating: "word", count: 200).joined(separator: " ")
        let preview = Markdown.preview(long, maxCharacters: 40)
        XCTAssertEqual(preview, "word word word word word word word word…")
    }

    func testCutsATallParagraphToItsFirstLines() {
        let list = (1...12).map { "- item \($0)" }.joined(separator: "\n")
        XCTAssertEqual(Markdown.preview(list, maxLines: 3), "- item 1\n- item 2\n- item 3")
    }
}

final class PhotoDraftTests: XCTestCase {
    private func image(_ size: CGSize) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).image { context in
            // Noise defeats JPEG compression, like a real photo.
            for x in stride(from: 0, to: Int(size.width), by: 4) {
                for y in stride(from: 0, to: Int(size.height), by: 4) {
                    UIColor(hue: .random(in: 0 ... 1), saturation: 1, brightness: .random(in: 0.3 ... 1), alpha: 1).setFill()
                    context.fill(CGRect(x: x, y: y, width: 4, height: 4))
                }
            }
        }
    }

    func testShrinksALargePhotoUnderTheLimit() throws {
        let photo = try XCTUnwrap(PhotoDraft.make(from: image(CGSize(width: 4032, height: 3024))))
        XCTAssertLessThanOrEqual(photo.jpeg.count, PhotoDraft.maxBytes)
        XCTAssertLessThanOrEqual(photo.jpeg.count, PhotoDraft.targetBytes, "noise is a worst case; real photos land well under")
        let decoded = try XCTUnwrap(UIImage(data: photo.jpeg))
        XCTAssertLessThanOrEqual(max(decoded.size.width, decoded.size.height), 1600)
        XCTAssertTrue(photo.upload.dataUrl.hasPrefix("data:image/jpeg;base64,"))
        XCTAssertEqual(photo.upload.sizeBytes, photo.jpeg.count)
    }

    func testRefusesDataThatIsNotAnImage() {
        XCTAssertNil(PhotoDraft.make(from: Data("hello".utf8)))
    }

    func testPreviewsAPhotoWithoutWords() {
        let author = SparkAuthor(kind: .you, name: "You", threadId: nil, vmAgentId: nil, avatarColor: nil)
        var message = SparkMessage(id: "m", threadId: "t", author: author, text: "", createdAt: "2026-01-01T00:00:00.000Z", streaming: false)
        message.attachments = [SparkMessageAttachment(kind: .image, name: "a.jpg")]
        XCTAssertEqual(message.previewText, "Photo")
        message.attachments?.append(SparkMessageAttachment(kind: .image, name: "b.jpg"))
        XCTAssertEqual(message.previewText, "2 photos")
        message.text = "Look"
        XCTAssertEqual(message.previewText, "Look")
    }
}
