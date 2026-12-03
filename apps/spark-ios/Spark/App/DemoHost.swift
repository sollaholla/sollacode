#if DEBUG
import Foundation
import UIKit

/// Simulator screenshots only: `-SparkDemoInbox YES` answers a made-up
/// computer's `/api/spark` inside the app, with a few things waiting on you,
/// so Waiting on you can be seen without a live host. Nothing leaves the app.
final class DemoHost: URLProtocol {
    static let origin = URL(string: "https://demo.spark.invalid/")!
    static var asked: Bool { UserDefaults.standard.bool(forKey: "SparkDemoInbox") }

    static func registerIfAsked() {
        guard asked else { return }
        URLProtocol.registerClass(DemoHost.self)
    }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == origin.host }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else { return }
        let path = url.path
        let method = request.httpMethod ?? "GET"
        if path == "/api/spark/stream" {
            reply(200, nil)
            client?.urlProtocol(self, didLoad: Data("{\"type\":\"hello\"}\n".utf8))
            DemoState.shared.listen(self)
            return
        }
        switch (method, path) {
        case ("POST", "/oauth/token"):
            reply(200, ["access_token": "demo"])
        case (_, "/.well-known/t3/environment"):
            reply(200, ["environmentId": "demo-env", "label": "Studio Mac"])
        case ("GET", "/api/spark/home"):
            reply(200, DemoState.shared.home())
        case ("GET", "/api/spark/inbox"):
            reply(200, ["items": DemoState.shared.items(), "serverTime": DemoState.now()])
        case ("GET", "/api/spark/team"):
            reply(200, ["entries": [Any](), "olderCursor": NSNull()])
        case ("GET", "/api/spark/summary-settings"):
            reply(200, ["enabled": true, "maxChars": 160])
        case ("GET", _) where path.hasPrefix("/api/spark/threads/") && path.contains("/images/"):
            replyImage(index: Int(url.lastPathComponent) ?? 0)
        case ("GET", _) where path.hasPrefix("/api/spark/threads/") && path.contains("/files/"):
            replyPDF()
        case ("GET", _) where path.hasPrefix("/api/spark/threads/") && path.hasSuffix("/preview"):
            reply(200, [
                "url": "https://example.com/release-notes",
                "host": "example.com",
                "title": "Acme 2.4 Release Notes",
                "description": "What shipped in the latest build.",
                "siteName": "Acme",
                "hasImage": true,
            ])
        case ("GET", _) where path.hasPrefix("/api/spark/threads/") && path.contains("/links/") && path.hasSuffix("/image"):
            replyImage(index: 2)
        case ("GET", _) where path.hasPrefix("/api/spark/threads/"):
            let threadId = String(path.dropFirst("/api/spark/threads/".count))
            reply(200, DemoState.shared.page(threadId: threadId))
        case ("POST", _) where path.hasSuffix("/respond"):
            DemoState.shared.resolve(body()?["requestId"] as? String)
            reply(204, nil)
        case ("POST", _) where path.hasSuffix("/hold"):
            let body = body()
            DemoState.shared.hold(body?["requestId"] as? String, holderId: body?["holderId"] as? String, held: body?["held"] as? Bool ?? false)
            reply(204, nil)
        case ("POST", _):
            reply(204, nil)
        default:
            reply(404, ["message": "Not in the demo."])
        }
    }

    override func stopLoading() { DemoState.shared.forget(self) }

    /// A made-up screenshot, a different colour per position.
    private func replyImage(index: Int) {
        let colors: [UIColor] = [.systemTeal, .systemOrange, .systemPurple, .systemGreen]
        let image = UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 800)).image { context in
            colors[index % colors.count].setFill()
            context.fill(CGRect(x: 0, y: 0, width: 1200, height: 800))
            ("Render \(index + 1)" as NSString).draw(at: CGPoint(x: 80, y: 340), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 96), .foregroundColor: UIColor.white])
        }
        guard let data = image.pngData(), let url = request.url else { return }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "image/png"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    private func replyPDF() {
        let renderer = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792))
        let data = renderer.pdfData { context in
            context.beginPage()
            ("Acme 2.4 Report" as NSString).draw(at: CGPoint(x: 48, y: 64), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 28)])
            ("Sample PDF preview inside Spark." as NSString).draw(at: CGPoint(x: 48, y: 112), withAttributes: [.font: UIFont.systemFont(ofSize: 16)])
        }
        guard let url = request.url else { return }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/pdf"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    func push(_ line: String) { client?.urlProtocol(self, didLoad: Data((line + "\n").utf8)) }

    private func body() -> [String: Any]? {
        var data = request.httpBody
        if data == nil, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            var collected = Data()
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                collected.append(buffer, count: count)
            }
            stream.close()
            data = collected
        }
        return data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    }

    private func reply(_ status: Int, _ json: Any?) {
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        guard request.url?.path != "/api/spark/stream" else { return }
        if let json, let data = try? JSONSerialization.data(withJSONObject: json) {
            client?.urlProtocol(self, didLoad: data)
        }
        client?.urlProtocolDidFinishLoading(self)
    }
}

/// The made-up computer: two agents and an ordinary chat waiting on you.
private final class DemoState {
    static let shared = DemoState()
    private let lock = NSLock()
    private var listeners: [ObjectIdentifier: DemoHost] = [:]
    private var answered = Set<String>()
    /// Countdowns: seconds left when last resumed, when that was, and who holds it.
    private var countdowns: [String: (left: TimeInterval, since: Date, holders: Set<String>)] = [
        "demo-q1": (27.4, .now, []),
        "demo-q2": (18.4, .now, ["desktop"]),
    ]
    private let created = DemoState.now()

    static func now() -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: .now)
    }

    func listen(_ host: DemoHost) { lock.withLock { listeners[ObjectIdentifier(host)] = host } }
    func forget(_ host: DemoHost) { lock.withLock { listeners[ObjectIdentifier(host)] = nil } }

    private func changed() {
        let hosts = lock.withLock { Array(listeners.values) }
        hosts.forEach { $0.push("{\"type\":\"inbox\"}") }
    }

    func resolve(_ requestId: String?) {
        guard let requestId else { return }
        lock.withLock { _ = answered.insert(requestId) }
        changed()
    }

    func hold(_ requestId: String?, holderId: String?, held: Bool) {
        guard let requestId, let holderId else { return }
        let changedState: Bool = lock.withLock {
            guard var entry = countdowns[requestId] else { return false }
            let wasHeld = !entry.holders.isEmpty
            if wasHeld == false { entry.left = max(0, entry.left - Date.now.timeIntervalSince(entry.since)) }
            if held { entry.holders.insert(holderId) } else { entry.holders.remove(holderId) }
            let nowHeld = !entry.holders.isEmpty
            if wasHeld, !nowHeld { entry.left = max(entry.left, 10) }
            entry.since = .now
            countdowns[requestId] = entry
            return wasHeld != nowHeld
        }
        if changedState { changed() }
    }

    private func autoAnswer(_ requestId: String) -> Any {
        lock.withLock {
            guard let entry = countdowns[requestId] else { return NSNull() }
            let held = !entry.holders.isEmpty
            let left = held ? entry.left : max(0, entry.left - Date.now.timeIntervalSince(entry.since))
            return ["remainingMs": Int(left * 1000), "held": held, "answerAt": NSNull()] as [String: Any]
        }
    }

    /// `replies` are minutes ago, newest first: the agent's unread count and place in the list.
    private func agent(_ id: String, _ name: String, _ color: Int, waiting: Bool, replies: [Double] = []) -> [String: Any] {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return [
            "vmAgentId": id, "name": name, "handle": name.lowercased(), "purpose": "", "threadId": "thread-" + id,
            "avatarColor": color, "status": waiting ? "waiting" : "idle", "activity": NSNull(), "callable": true,
            "recentReplyTimes": replies.map { formatter.string(from: Date.now.addingTimeInterval(-$0 * 60)) },
        ]
    }

    func home() -> [String: Any] {
        let waiting = Set(items().compactMap { $0["threadId"] as? String })
        return [
            "environmentId": "demo-env", "label": "Studio Mac",
            "agents": [
                agent("demo-ada", "Ada", 3, waiting: waiting.contains("thread-demo-ada")),
                agent("demo-max", "Max", 12, waiting: waiting.contains("thread-demo-max"), replies: [40]),
                agent("demo-ivy", "Ivy", 5, waiting: false, replies: [2, 5, 9]),
            ],
            "latestTeamEntryAt": NSNull(), "calls": [Any](), "serverTime": Self.now(),
        ]
    }

    private func question(_ requestId: String, header: String, text: String, options: [(String, String)], id: String = "q") -> [String: Any] {
        [
            "kind": "question", "requestId": requestId, "createdAt": created, "autoAnswer": autoAnswer(requestId),
            "questions": [[
                "id": id, "header": header, "question": text, "multiSelect": false,
                "options": options.map { ["label": $0.0, "description": $0.1] },
            ]],
        ]
    }

    func items() -> [[String: Any]] {
        let ada: [String: Any] = ["vmAgentId": "demo-ada", "name": "Ada", "avatarColor": 3]
        let max: [String: Any] = ["vmAgentId": "demo-max", "name": "Max", "avatarColor": 12]
        let all: [[String: Any]] = [
            [
                "threadId": "thread-demo-ada", "kind": "question", "chatTitle": "Ada", "projectTitle": "Acme", "agent": ada,
                "pending": question(
                    "demo-q1", header: "Release",
                    text: "The 2.4 build passed every check. Ship it to everyone today, or keep it in beta one more day?",
                    options: [("Ship today (Recommended)", "Checks are green and the changelog is ready."), ("Keep it in beta", "Wait for one more day of crash reports.")]
                ),
            ],
            [
                "threadId": "thread-demo-max", "kind": "question", "chatTitle": "Max", "projectTitle": "Acme", "agent": max,
                "pending": question(
                    "demo-q2", header: "Database",
                    text: "Rename the handle column now, or after the mobile release ships?",
                    options: [("After the release (Recommended)", "Older app versions still read the old name."), ("Now", "One migration, done today.")]
                ),
            ],
            [
                "threadId": "thread-demo-login", "kind": "approval", "chatTitle": "Fix login redirect", "projectTitle": "Acme web", "agent": NSNull(),
                "pending": [
                    "kind": "approval", "requestId": "demo-a3", "createdAt": created,
                    "summary": "Run a command", "detail": "npm test -- auth --runInBand",
                ],
            ],
            [
                "threadId": "thread-demo-ada", "kind": "actionApproval", "chatTitle": "Ada", "projectTitle": "Acme", "agent": ada,
                "pending": question(
                    "demo-q4", header: "Approval",
                    text: "Send the 2.4 release notes to the beta list?\n\nTo: beta@example.com\nSubject: Acme 2.4 is ready",
                    options: [("Approve", "")], id: "t3_action_approval"
                ),
            ],
        ]
        let done = lock.withLock { answered }
        return all.filter { item in
            guard let pending = item["pending"] as? [String: Any], let requestId = pending["requestId"] as? String else { return false }
            return !done.contains(requestId)
        }
    }

    /// Ivy's chat: a reply that points at two renders on the computer.
    private func demoMessages(threadId: String) -> [Any] {
        guard threadId == "thread-demo-ivy" else { return [] }
        return [[
            "id": "demo-render", "threadId": threadId,
            "author": ["kind": "agent", "name": "Ivy", "threadId": threadId, "vmAgentId": "demo-ivy", "avatarColor": 5],
            "text": "Both renders are done. ![Front](/tmp/renders/front.png), `/tmp/renders/report.pdf`, and https://example.com/release-notes.",
            "createdAt": Self.now(), "streaming": false,
            "images": [["name": "front.png"]],
            "files": [["kind": "pdf", "name": "report.pdf"]],
            "links": [["url": "https://example.com/release-notes", "host": "example.com"]],
        ]]
    }

    func page(threadId: String) -> [String: Any] {
        let pending = items().filter { $0["threadId"] as? String == threadId }.compactMap { $0["pending"] }
        return [
            "threadId": threadId, "messages": demoMessages(threadId: threadId), "olderCursor": NSNull(),
            "status": pending.isEmpty ? "idle" : "waiting", "activity": NSNull(), "pending": pending,
        ]
    }
}
#endif
