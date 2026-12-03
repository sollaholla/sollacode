import XCTest
@testable import Spark

final class AutoAnswerTests: XCTestCase {
    func testFormatsRemainingTimeRoundingUp() {
        XCTAssertEqual(SparkAutoAnswer.format(27), "0:27")
        XCTAssertEqual(SparkAutoAnswer.format(26.2), "0:27")
        XCTAssertEqual(SparkAutoAnswer.format(0.4), "0:01")
        XCTAssertEqual(SparkAutoAnswer.format(0), "0:00")
        XCTAssertEqual(SparkAutoAnswer.format(-3), "0:00")
        XCTAssertEqual(SparkAutoAnswer.format(75), "1:15")
    }

    func testDeadlineCountsFromReceiptNotTheHostClock() {
        let received = Date(timeIntervalSince1970: 1_000)
        // answerAt is far off on purpose: the phone never reads it.
        let running = SparkAutoAnswer(remainingMs: 27_000, held: false, answerAt: "2001-01-01T00:00:00.000Z", receivedAt: received)
        XCTAssertEqual(running.deadline, received.addingTimeInterval(27))
        XCTAssertEqual(running.remaining(at: received.addingTimeInterval(10)), 17, accuracy: 0.001)
        XCTAssertEqual(running.remaining(at: received.addingTimeInterval(40)), 0)
    }

    func testHeldCountdownStaysPaused() {
        let received = Date(timeIntervalSince1970: 1_000)
        let held = SparkAutoAnswer(remainingMs: 18_000, held: true, receivedAt: received)
        XCTAssertEqual(held.remaining(at: received.addingTimeInterval(60)), 18)
    }

    func testDecodesQuestionsWithAndWithoutACountdown() throws {
        let json = #"""
        [{"kind":"question","requestId":"r1","createdAt":"2026-01-01T00:00:00.000Z","questions":[],"autoAnswer":{"remainingMs":27000,"held":false,"answerAt":"2026-01-01T00:00:27.000Z"}},
         {"kind":"question","requestId":"r2","createdAt":"2026-01-01T00:00:00.000Z","questions":[],"autoAnswer":null},
         {"kind":"question","requestId":"r3","createdAt":"2026-01-01T00:00:00.000Z","questions":[]}]
        """#
        let before = Date.now
        let pending = try JSONDecoder().decode([SparkPending].self, from: Data(json.utf8))
        let auto = try XCTUnwrap(pending[0].autoAnswer)
        XCTAssertEqual(auto.remainingMs, 27_000)
        XCTAssertFalse(auto.held)
        XCTAssertGreaterThanOrEqual(auto.receivedAt, before)
        XCTAssertNil(pending[1].autoAnswer)
        XCTAssertNil(pending[2].autoAnswer)
    }

    func testStreamDecodesInboxEvents() throws {
        guard case .inbox = try JSONDecoder().decode(SparkStreamEvent.self, from: Data(#"{"type":"inbox"}"#.utf8)) else {
            return XCTFail("not inbox")
        }
    }
}

final class HoldTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_000)

    func testFingerOrKeyboardHoldsAndTheLastTouchLingers() {
        var state = HoldState()
        XCTAssertFalse(state.isHolding(at: t0))
        state.touch(down: true, at: t0)
        XCTAssertTrue(state.isHolding(at: t0.addingTimeInterval(60)))
        state.touch(down: false, at: t0.addingTimeInterval(2))
        XCTAssertTrue(state.isHolding(at: t0.addingTimeInterval(16.9)))
        XCTAssertFalse(state.isHolding(at: t0.addingTimeInterval(17)))
        state.focus(true, at: t0.addingTimeInterval(20))
        XCTAssertTrue(state.isHolding(at: t0.addingTimeInterval(100)))
        state.focus(false, at: t0.addingTimeInterval(100))
        XCTAssertTrue(state.isHolding(at: t0.addingTimeInterval(114)))
        XCTAssertFalse(state.isHolding(at: t0.addingTimeInterval(115)))
    }

    func testHeartbeatRepeatsEveryThreeSecondsThenReleasesOnce() {
        var beat = HoldHeartbeat()
        XCTAssertNil(beat.next(holding: false, at: t0))
        XCTAssertEqual(beat.next(holding: true, at: t0), true)
        XCTAssertNil(beat.next(holding: true, at: t0.addingTimeInterval(1)))
        XCTAssertNil(beat.next(holding: true, at: t0.addingTimeInterval(2)))
        XCTAssertEqual(beat.next(holding: true, at: t0.addingTimeInterval(3)), true)
        XCTAssertEqual(beat.next(holding: false, at: t0.addingTimeInterval(4)), false)
        XCTAssertNil(beat.next(holding: false, at: t0.addingTimeInterval(5)))
        XCTAssertEqual(beat.next(holding: true, at: t0.addingTimeInterval(6)), true)
    }
}

final class InboxDecodingTests: XCTestCase {
    private let json = #"""
    {"items":[
      {"threadId":"t1","kind":"question","chatTitle":"Ada","projectTitle":"Acme","agent":{"vmAgentId":"a1","name":"Ada","avatarColor":3},
       "pending":{"kind":"question","requestId":"r1","createdAt":"2026-01-01T00:00:00.000Z","questions":[{"id":"q","header":"Pick","question":"Which?","options":[{"label":"A","description":""}],"multiSelect":false}]}},
      {"threadId":"t2","kind":"approval","chatTitle":"Fix login redirect","projectTitle":null,"agent":null,
       "pending":{"kind":"approval","requestId":"r2","createdAt":"2026-01-01T00:00:00.000Z","summary":"Run tests","detail":null}},
      {"threadId":"t1","kind":"actionApproval","chatTitle":"Ada","projectTitle":"Acme","agent":{"vmAgentId":"a1","name":"Ada","avatarColor":null},
       "pending":{"kind":"question","requestId":"r3","createdAt":"2026-01-01T00:00:00.000Z","questions":[{"id":"t3_action_approval","header":"Approval","question":"Send it?","options":[{"label":"Approve","description":""}],"multiSelect":false}]}},
      {"threadId":"t3","kind":"somethingNew","chatTitle":"Later","projectTitle":null,"agent":null,
       "pending":{"kind":"approval","requestId":"r4","createdAt":"2026-01-01T00:00:00.000Z","summary":"x"}}
    ],"serverTime":"2026-01-01T00:00:00.000Z"}
    """#

    private func items() throws -> [SparkInboxItem] {
        try JSONDecoder().decode(SparkInbox.self, from: Data(json.utf8)).items
    }

    func testDecodesAgentAndOrdinaryChatItems() throws {
        let items = try items()
        XCTAssertEqual(items.map(\.id), ["t1/r1", "t2/r2", "t1/r3", "t3/r4"])
        XCTAssertEqual(items[0].askerName, "Ada")
        XCTAssertEqual(items[0].origin, "Acme")
        XCTAssertEqual(items[0].preview, "Which?")
        XCTAssertNil(items[1].agent)
        XCTAssertEqual(items[1].askerName, "Fix login redirect")
        XCTAssertNil(items[1].origin)
        XCTAssertEqual(items[1].preview, "Run tests")
        XCTAssertEqual(items[2].kind, .actionApproval)
        XCTAssertEqual(items[3].kind, .question, "an unknown kind still shows")
    }

    func testNotificationFocusFallsBackWhenTheItemIsGone() throws {
        let items = try items()
        XCTAssertEqual(InboxFocus(threadId: "t1", requestId: "r3").pick(in: items)?.id, "t1/r3")
        XCTAssertEqual(InboxFocus(threadId: "t2", requestId: "gone").pick(in: items)?.id, "t2/r2")
        XCTAssertEqual(InboxFocus(threadId: "t9", requestId: nil).pick(in: items)?.id, "t1/r1")
        XCTAssertNil(InboxFocus(threadId: "t1", requestId: nil).pick(in: []))
    }

    func testContactChangeDecodingAndPrivacySafePreview() throws {
        let contactJson = #"""
        {"items":[
          {"threadId":"t5","kind":"contactChange","chatTitle":"Ada","projectTitle":"Acme","agent":{"vmAgentId":"a1","name":"Ada","avatarColor":2},
           "pending":{
             "kind":"question",
             "requestId":"contact-change:req-1",
             "createdAt":"2026-01-01T00:00:00.000Z",
             "questions":[{"id":"t3_contact_change","header":"New Contact","question":"Save Alex Rivera to Contacts?","options":[{"label":"Approve","description":"Save"},{"label":"Deny","description":"Skip"}],"multiSelect":false}],
             "contactChange":{
               "action":"add",
               "displayName":"Alex Rivera",
               "reason":"Alex texted their address from a new number.",
               "existingContactId":null,
               "fields":[
                 {"key":"name","label":"Name","value":"Alex Rivera","previousValue":null,"sensitive":false},
                 {"key":"phones","label":"Phone","value":"+15550101234","previousValue":null,"sensitive":true},
                 {"key":"birthday","label":"Date of Birth","value":"1990-05-14 (36)","previousValue":null,"sensitive":true},
                 {"key":"address","label":"Address","value":"742 Evergreen Terrace","previousValue":null,"sensitive":true}
               ]
             }
           }}
        ],"serverTime":"2026-01-01T00:00:00.000Z"}
        """#
        let decoded = try JSONDecoder().decode(SparkInbox.self, from: Data(contactJson.utf8)).items
        XCTAssertEqual(decoded.count, 1)
        let item = try XCTUnwrap(decoded.first)
        XCTAssertEqual(item.kind, .contactChange)
        XCTAssertEqual(item.preview, "Add contact: Alex Rivera")
        XCTAssertFalse(item.preview.contains("555"))
        XCTAssertFalse(item.preview.contains("1990"))
        XCTAssertFalse(item.preview.contains("Evergreen"))
        guard case let .question(_, _, _, _, contactChange) = item.pending else {
            return XCTFail("expected question pending")
        }
        let change = try XCTUnwrap(contactChange)
        XCTAssertEqual(change.action, .add)
        XCTAssertEqual(change.displayName, "Alex Rivera")
        XCTAssertEqual(change.fields.filter(\.sensitive).count, 3)
        XCTAssertEqual(change.fields.filter { !$0.sensitive }.map(\.key), ["name"])
    }
}

@MainActor
final class AutoAnswerHoldTests: XCTestCase {
    func testTouchHoldsAndEndingLetsGo() async {
        let hold = AutoAnswerHold()
        var sent: [Bool] = []
        let held = expectation(description: "held")
        let released = expectation(description: "released")
        hold.configure(enabled: true) { value in
            sent.append(value)
            (value ? held : released).fulfill()
        }
        hold.touch(down: true)
        XCTAssertTrue(hold.holding)
        await fulfillment(of: [held], timeout: 2)
        hold.end()
        XCTAssertFalse(hold.holding)
        await fulfillment(of: [released], timeout: 2)
        XCTAssertEqual(sent, [true, false])
    }

    func testNothingGoesOutWithoutACountdown() async {
        let hold = AutoAnswerHold()
        let none = expectation(description: "no hold sent")
        none.isInverted = true
        hold.configure(enabled: false) { _ in none.fulfill() }
        hold.touch(down: true)
        hold.interacted()
        XCTAssertFalse(hold.holding)
        hold.end()
        await fulfillment(of: [none], timeout: 0.3)
    }
}

final class ActionApprovalTests: XCTestCase {
    private func question(_ id: String) -> SparkQuestion {
        SparkQuestion(id: id, header: "Approval", question: "Send it?", options: [.init(label: "Approve", description: "")], multiSelect: false)
    }

    func testRecognizesOnlyTheActionApprovalCard() {
        XCTAssertTrue(PendingCard.isActionApproval([question("t3_action_approval")]))
        XCTAssertFalse(PendingCard.isActionApproval([question("q")]))
        XCTAssertFalse(PendingCard.isActionApproval([question("t3_action_approval"), question("q")]))
    }

    func testDenyAndApproveEncodeAsTheOptionLabel() throws {
        for choice in ["Approve", "Deny"] {
            let data = try JSONEncoder().encode(["t3_action_approval": AnswerValue.one(choice)])
            let object = try JSONSerialization.jsonObject(with: data) as? [String: String]
            XCTAssertEqual(object, ["t3_action_approval": choice])
        }
    }
}

final class AnsweredRequestsTests: XCTestCase {
    func testHidesAnAnsweredRequestUntilTheWindowPasses() {
        let answered = AnsweredRequests()
        let start = Date(timeIntervalSince1970: 1_000)
        answered.add("req-1", at: start)
        XCTAssertEqual(answered.hiding(["req-1", "req-2"], id: { $0 }, at: start.addingTimeInterval(1)), ["req-2"])
        XCTAssertEqual(answered.hiding(["req-1", "req-2"], id: { $0 }, at: start.addingTimeInterval(AnsweredRequests.window + 1)), ["req-1", "req-2"])
    }
}
