import Foundation

enum SparkError: LocalizedError, Equatable {
    /// The computer no longer accepts this phone: it was removed or its pairing revoked.
    case signedOut
    case server(String)
    case unreachable(String)

    var errorDescription: String? {
        switch self {
        case .signedOut: return "This computer signed Spark out. Pair again from Settings › Spark."
        case let .server(message): return message
        case let .unreachable(message): return message
        }
    }
}

/// One paired computer, as Spark remembers it. The token lives in the Keychain.
struct Connection: Codable, Identifiable, Hashable {
    let id: String
    var label: String
    let baseURL: URL
    let pairedAt: Date
}

/// Talks to one computer's `/api/spark` with its bearer token.
struct SparkClient {
    let baseURL: URL
    let token: String
    var session: URLSession = .shared

    private static let decoder = JSONDecoder()
    private static let encoder = JSONEncoder()

    private func request(_ path: String, method: String = "GET", query: [String: String] = [:], body: Data? = nil, timeout: TimeInterval = 20) -> URLRequest {
        var components = URLComponents(url: baseURL.appending(path: "api/spark" + path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { components.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
        var request = URLRequest(url: components.url!)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.timeoutInterval = timeout
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return request
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw SparkError.unreachable("Can't reach your computer. Check that Solla Code is running and Tailscale is on.")
        }
        guard let http = response as? HTTPURLResponse else { throw SparkError.unreachable("No answer from your computer.") }
        if http.statusCode == 401 || http.statusCode == 403 { throw SparkError.signedOut }
        if http.statusCode == 404 { throw SparkError.server("Update Solla Code on your computer to use Spark.") }
        guard (200 ..< 300).contains(http.statusCode) else {
            let message = (try? JSONDecoder().decode([String: String].self, from: data))?["message"]
            throw SparkError.server(message ?? "Your computer couldn't do that (\(http.statusCode)).")
        }
        return data
    }

    func get<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> T {
        try Self.decoder.decode(T.self, from: try await send(request(path, query: query)))
    }

    @discardableResult
    func post<B: Encodable>(_ path: String, _ body: B) async throws -> Data {
        try await send(request(path, method: "POST", body: try Self.encoder.encode(body)))
    }

    func post<B: Encodable, T: Decodable>(_ path: String, _ body: B, as: T.Type) async throws -> T {
        try Self.decoder.decode(T.self, from: try await post(path, body))
    }

    // MARK: Endpoints

    func home() async throws -> SparkHome { try await get("/home") }

    func page(threadId: String, before: String? = nil) async throws -> SparkThreadPage {
        try await get("/threads/\(threadId.urlPathEscaped)", query: before.map { ["before": $0] } ?? [:])
    }

    /// Largest picture this phone downloads; the computer sends nothing bigger.
    static let messageImageMaxBytes = 20 * 1024 * 1024
    /// Largest PDF this phone downloads; matches the host's cap.
    static let messageFileMaxBytes = 50 * 1024 * 1024
    /// Largest website hero image this phone downloads.
    static let linkPreviewImageMaxBytes = 8 * 1024 * 1024

    /// Picture `index` of an agent's reply, or nil when the computer no longer
    /// has it (a screenshot in a temporary folder, say) or it isn't a picture.
    func messageImage(threadId: String, messageId: String, index: Int) async throws -> Data? {
        var request = request("/threads/\(threadId.urlPathEscaped)/messages/\(messageId.urlPathEscaped)/images/\(index)", timeout: 60)
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw SparkError.unreachable("Can't reach your computer.")
        }
        guard let http = response as? HTTPURLResponse else { throw SparkError.unreachable("No answer from your computer.") }
        if http.statusCode == 404 { return nil }
        if http.statusCode == 401 || http.statusCode == 403 { throw SparkError.signedOut }
        guard (200 ..< 300).contains(http.statusCode), data.count <= Self.messageImageMaxBytes else {
            throw SparkError.server("Your computer couldn't send that picture (\(http.statusCode)).")
        }
        return data
    }

    /// Document `index` (PDF) of an agent's reply, or nil when gone or invalid.
    func messageFile(threadId: String, messageId: String, index: Int) async throws -> Data? {
        var request = request("/threads/\(threadId.urlPathEscaped)/messages/\(messageId.urlPathEscaped)/files/\(index)", timeout: 90)
        request.setValue("application/pdf", forHTTPHeaderField: "Accept")
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw SparkError.unreachable("Can't reach your computer.")
        }
        guard let http = response as? HTTPURLResponse else { throw SparkError.unreachable("No answer from your computer.") }
        if http.statusCode == 404 { return nil }
        if http.statusCode == 401 || http.statusCode == 403 { throw SparkError.signedOut }
        guard (200 ..< 300).contains(http.statusCode), data.count <= Self.messageFileMaxBytes else {
            throw SparkError.server("Your computer couldn't send that PDF (\(http.statusCode)).")
        }
        return data
    }

    /// Link preview metadata for link `index` of an agent's reply, or nil when unavailable.
    func linkPreview(threadId: String, messageId: String, index: Int) async throws -> SparkLinkPreview? {
        let request = request("/threads/\(threadId.urlPathEscaped)/messages/\(messageId.urlPathEscaped)/links/\(index)/preview", timeout: 15)
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw SparkError.unreachable("Can't reach your computer.")
        }
        guard let http = response as? HTTPURLResponse else { throw SparkError.unreachable("No answer from your computer.") }
        if http.statusCode == 404 { return nil }
        if http.statusCode == 401 || http.statusCode == 403 { throw SparkError.signedOut }
        guard (200 ..< 300).contains(http.statusCode) else { return nil }
        return try Self.decoder.decode(SparkLinkPreview.self, from: data)
    }

    /// Hero image bytes for link `index` of an agent's reply, or nil when there is none.
    func linkPreviewImage(threadId: String, messageId: String, index: Int) async throws -> Data? {
        var request = request("/threads/\(threadId.urlPathEscaped)/messages/\(messageId.urlPathEscaped)/links/\(index)/image", timeout: 25)
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw SparkError.unreachable("Can't reach your computer.")
        }
        guard let http = response as? HTTPURLResponse else { throw SparkError.unreachable("No answer from your computer.") }
        if http.statusCode == 404 { return nil }
        if http.statusCode == 401 || http.statusCode == 403 { throw SparkError.signedOut }
        guard (200 ..< 300).contains(http.statusCode), data.count <= Self.linkPreviewImageMaxBytes else {
            return nil
        }
        return data
    }

    func team(before: String? = nil) async throws -> SparkTeamPage {
        try await get("/team", query: before.map { ["before": $0] } ?? [:])
    }

    /// `clientId` becomes the message's id, so sending it again after a lost answer delivers it once.
    func send(threadId: String, text: String, mentions: [String], clientId: String, photos: [PhotoDraft] = []) async throws -> SparkSendResult {
        struct Body: Encodable { let text: String; let mentions: [String]; let clientId: String; let attachments: [PhotoDraft.Upload]? }
        let body = Body(text: text, mentions: mentions, clientId: clientId, attachments: photos.isEmpty ? nil : photos.map(\.upload))
        // Photos take a while on a weak cellular signal; words alone stay quick.
        let data = try await send(request(
            "/threads/\(threadId.urlPathEscaped)/messages",
            method: "POST",
            body: try Self.encoder.encode(body),
            timeout: photos.isEmpty ? 20 : 120
        ))
        return try Self.decoder.decode(SparkSendResult.self, from: data)
    }

    func postToTeam(text: String, mentions: [String], clientId: String) async throws -> SparkSendResult {
        struct Body: Encodable { let text: String; let mentions: [String]; let clientId: String }
        return try await post("/team", Body(text: text, mentions: mentions, clientId: clientId), as: SparkSendResult.self)
    }

    func answer(threadId: String, requestId: String, answers: [String: AnswerValue]) async throws {
        struct Body: Encodable { let kind = "question"; let requestId: String; let answers: [String: AnswerValue] }
        try await post("/threads/\(threadId.urlPathEscaped)/respond", Body(requestId: requestId, answers: answers))
    }

    func approve(threadId: String, requestId: String, accept: Bool) async throws {
        struct Body: Encodable { let kind = "approval"; let requestId: String; let decision: String }
        try await post("/threads/\(threadId.urlPathEscaped)/respond", Body(requestId: requestId, decision: accept ? "accept" : "decline"))
    }

    /// Everything waiting on the person on this computer, oldest first.
    func inbox() async throws -> SparkInbox { try await get("/inbox") }

    /// Pauses Agent mode's countdown on a question while the person is on it.
    /// Repeat every few seconds; the computer lets a hold lapse when they stop.
    func hold(threadId: String, requestId: String, holderId: String, held: Bool) async throws {
        struct Body: Encodable { let requestId: String; let holderId: String; let held: Bool }
        try await post("/threads/\(threadId.urlPathEscaped)/hold", Body(requestId: requestId, holderId: holderId, held: held))
    }

    func stop(threadId: String) async throws {
        struct Empty: Encodable {}
        try await post("/threads/\(threadId.urlPathEscaped)/stop", Empty())
    }

    func placeCall(vmAgentId: String, label: String) async throws -> AgentCall {
        struct Body: Encodable { let vmAgentId: String; let label: String }
        return try await post("/calls", Body(vmAgentId: vmAgentId, label: label), as: AgentCall.self)
    }

    func declineCall(_ callId: String) async throws {
        struct Body: Encodable { let callId: String }
        try await post("/calls/decline", Body(callId: callId))
    }

    /// A written answer to a call; it lands in the caller's chat. One per call.
    func replyToCall(_ callId: String, text: String) async throws {
        struct Body: Encodable { let callId: String; let text: String }
        try await post("/calls/reply", Body(callId: callId, text: text))
    }

    func endCall(_ callId: String) async throws {
        struct Body: Encodable { let callId: String }
        try await post("/calls/end", Body(callId: callId))
    }

    func webSession() async throws -> SparkWebSession {
        struct Empty: Encodable {}
        return try await post("/web-session", Empty(), as: SparkWebSession.self)
    }

    func registerDevice(token: String, environment: String, bundleId: String, label: String, preferences: NotificationPreferences) async throws {
        struct Body: Encodable {
            let token: String
            let apnsEnvironment: String
            let bundleId: String
            let label: String
            let preferences: NotificationPreferences
        }
        try await post("/device", Body(token: token, apnsEnvironment: environment, bundleId: bundleId, label: label, preferences: preferences))
    }

    func unregisterDevice() async throws {
        struct Empty: Encodable {}
        try await post("/device/remove", Empty())
    }

    func summarySettings() async throws -> SparkSummarySettings {
        try await get("/summary-settings")
    }

    func updateSummarySettings(enabled: Bool? = nil, maxChars: Int? = nil) async throws -> SparkSummarySettings {
        struct Patch: Encodable {
            let enabled: Bool?
            let maxChars: Int?
        }
        return try await post("/summary-settings", Patch(enabled: enabled, maxChars: maxChars), as: SparkSummarySettings.self)
    }

    /// Ends this phone's pairing on the computer, with its notifications and call screen.
    func signOut() async throws {
        struct Empty: Encodable {}
        try await post("/sign-out", Empty())
    }

    /// The live feed: one event per line until the connection drops.
    func stream() -> AsyncThrowingStream<SparkStreamEvent, Error> {
        var request = request("/stream")
        // The computer writes a heartbeat every 15 s, so silence this long
        // means the path died (a half-open Tailscale link) and the feed restarts.
        request.timeoutInterval = 45
        let session = session
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let (bytes, response) = try await session.bytes(for: request)
                    guard let http = response as? HTTPURLResponse else { throw SparkError.unreachable("No answer") }
                    if http.statusCode == 401 || http.statusCode == 403 { throw SparkError.signedOut }
                    guard http.statusCode == 200 else { throw SparkError.server("Live updates stopped (\(http.statusCode)).") }
                    for try await line in bytes.lines {
                        let trimmed = line.trimmingCharacters(in: .whitespaces)
                        if trimmed.isEmpty { continue }
                        guard let data = trimmed.data(using: .utf8),
                              let event = try? Self.decoder.decode(SparkStreamEvent.self, from: data) else { continue }
                        continuation.yield(event)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

extension String {
    var urlPathEscaped: String {
        addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? self
    }
}
