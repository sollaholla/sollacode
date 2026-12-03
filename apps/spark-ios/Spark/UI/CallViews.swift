import AVFoundation
import SwiftUI
import UIKit
import WebKit

/// An agent ringing you while Spark is open.
struct IncomingCallView: View {
    let presentation: CallPresentation
    @Environment(AppModel.self) private var app

    private var model: EnvironmentModel? { app.environments[presentation.environmentId] }
    private var agent: SparkAgent? { model?.agent(id: presentation.call.vmAgentId) }

    var body: some View {
        VStack(spacing: 0) {
            Spacer()
            AgentOrb(
                agentId: presentation.call.vmAgentId,
                avatarColor: agent?.avatarColor,
                isOrchestrator: agent == nil,
                size: 160
            )
            Text(agent?.name ?? "Orchestrator")
                .font(.spark(32, .semibold))
                .foregroundStyle(Palette.primary)
                .padding(.top, Space.xl)
            Text("is calling")
                .font(.spark(17))
                .foregroundStyle(Palette.secondary)
                .padding(.top, Space.xs)
            // The whole reason, scrolling when long, so the call can be judged unanswered.
            ScrollView {
                Text(presentation.call.context ?? presentation.call.topic ?? reasonText)
                    .font(.sparkBody)
                    .foregroundStyle(Palette.secondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, Space.xxl)
            }
            .frame(maxHeight: 220)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.top, Space.l)
            Spacer()
            HStack {
                CallButton(symbol: "phone.down.fill", label: "Decline", fill: Palette.negative) {
                    app.decline(presentation)
                }
                Spacer()
                CallButton(symbol: "message.fill", label: "Reply", fill: Palette.raised) {
                    app.startReply(presentation)
                }
                Spacer()
                CallButton(symbol: "phone.fill", label: "Answer", fill: Palette.positive) {
                    app.answer(presentation)
                }
            }
            .padding(.horizontal, 48)
            .padding(.bottom, 48)
        }
        .frame(maxWidth: .infinity)
        .background(Palette.background.ignoresSafeArea())
    }

    private var reasonText: String {
        switch presentation.call.reason {
        case "question": return "It has a question for you"
        case "approval": return "It needs your approval"
        case "blocker": return "It's blocked and needs you"
        default: return "It wants to talk"
        }
    }
}

/// Writing back to a call instead of answering it. The ring has already
/// stopped; the reply goes to the caller's chat as your message.
struct CallReplyView: View {
    let presentation: CallPresentation
    @Environment(AppModel.self) private var app
    @State private var text = ""
    @State private var sending = false
    @State private var problem: String?
    @FocusState private var editing: Bool

    static let presets = [
        "Can't talk right now. Write it in the chat and I'll read it.",
        "Go ahead, use your best judgement.",
        "Hold off for now. I'll get back to you.",
        "I'll call you back shortly.",
    ]

    private var agent: SparkAgent? {
        app.environments[presentation.environmentId]?.agent(id: presentation.call.vmAgentId)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Space.l) {
                    if let reason = presentation.call.context ?? presentation.call.topic {
                        Text(reason)
                            .font(.sparkBody)
                            .foregroundStyle(Palette.secondary)
                    }
                    VStack(alignment: .leading, spacing: Space.s) {
                        ForEach(Self.presets, id: \.self) { preset in
                            Button {
                                send(preset)
                            } label: {
                                Text(preset)
                                    .font(.sparkBody)
                                    .foregroundStyle(Palette.primary)
                                    .multilineTextAlignment(.leading)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(Space.m)
                                    .background(Palette.raised, in: RoundedRectangle(cornerRadius: 12))
                            }
                            .buttonStyle(PressStyle())
                            .disabled(sending)
                        }
                    }
                    TextField("Or write your own", text: $text, axis: .vertical)
                        .font(.sparkBody)
                        .lineLimit(2...6)
                        .padding(Space.m)
                        .background(Palette.card, in: RoundedRectangle(cornerRadius: 12))
                        .focused($editing)
                        .disabled(sending)
                    if let problem {
                        Text(problem).font(.sparkCaption).foregroundStyle(Palette.negative)
                    }
                }
                .padding(Space.l)
            }
            .background(Palette.background.ignoresSafeArea())
            .navigationTitle("Reply to \(agent?.name ?? "Orchestrator")")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { app.closeReply() }.disabled(sending)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(sending ? "Sending…" : "Send") { send(text) }
                        .disabled(sending || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }

    private func send(_ value: String) {
        let reply = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !reply.isEmpty, !sending else { return }
        sending = true
        problem = nil
        Task {
            do {
                try await app.sendReply(String(reply.prefix(2_000)))
            } catch {
                problem = error.localizedDescription
            }
            sending = false
        }
    }
}

struct CallButton: View {
    let symbol: String
    let label: String
    let fill: Color
    let action: () -> Void

    var body: some View {
        VStack(spacing: Space.s) {
            Button(action: action) {
                Image(systemName: symbol)
                    .font(.spark(26))
                    .foregroundStyle(.white)
                    .frame(width: 72, height: 72)
                    .background(fill, in: Circle())
            }
            .buttonStyle(PressStyle())
            .accessibilityLabel(label)
            Text(label).font(.sparkCaption).foregroundStyle(Palette.secondary)
        }
    }
}

/// A call on this phone: Solla Code's own call page, which holds the voice
/// session, inside a web view signed in for this computer.
struct CallView: View {
    let presentation: CallPresentation
    @Environment(AppModel.self) private var app
    @State private var url: URL?
    @State private var problem: String?
    @State private var needsMicrophone = false
    @State private var ended = false
    @State private var seenOpen = false
    /// The call page's own background, so no seam shows under the status bar.
    @State private var pageBackground: Color?

    private var model: EnvironmentModel? { app.environments[presentation.environmentId] }

    /// Whether the computer still lists this call as ringing or active.
    private var hostCallOpen: Bool? {
        guard let calls = model?.home?.calls else { return nil }
        return calls.contains { $0.callId == presentation.call.callId && $0.isOpen }
    }

    var body: some View {
        ZStack(alignment: .top) {
            (pageBackground ?? Palette.background).ignoresSafeArea()
            if let url {
                CallWebView(url: url, onBackground: { pageBackground = $0 }) { message in handle(message) }
                    .ignoresSafeArea(edges: .bottom)
            } else if let problem {
                VStack(spacing: Space.m) {
                    Text("The call couldn't start").font(.sparkHeadline).foregroundStyle(Palette.primary)
                    Text(problem).font(.sparkCaption).foregroundStyle(Palette.secondary).multilineTextAlignment(.center)
                    if needsMicrophone, let settings = URL(string: UIApplication.openSettingsURLString) {
                        Button("Open Settings") { UIApplication.shared.open(settings) }
                            .buttonStyle(GoldButtonStyle())
                            .frame(maxWidth: 240)
                            .padding(.top, Space.s)
                    }
                }
                .padding(Space.xxl)
                .frame(maxHeight: .infinity)
            } else {
                ProgressView().frame(maxHeight: .infinity)
            }
            HStack {
                Spacer()
                Button { close() } label: {
                    Text(ended ? "Close" : "End call")
                        .font(.spark(15, .semibold))
                        .foregroundStyle(ended ? Palette.primary : .white)
                        .padding(.horizontal, Space.l)
                        .frame(minHeight: 36)
                        .background(ended ? Palette.raised : Palette.negative, in: Capsule())
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PressStyle())
            }
            .padding(.horizontal, Space.l)
            .padding(.top, Space.s)
        }
        .task { await prepare() }
        .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            // Hands the audio back (music, a podcast) once the call page is gone.
            Task {
                try? await Task.sleep(nanoseconds: 400_000_000)
                try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            }
        }
        // The agent hung up or the call ended elsewhere: offer Close, not End call.
        .onChange(of: hostCallOpen, initial: true) { _, open in
            if open == true { seenOpen = true } else if open == false, seenOpen { ended = true }
        }
    }

    private func prepare() async {
        guard let model else {
            ended = true
            problem = "This computer isn't paired anymore."
            return
        }
        guard await AVAudioApplication.requestRecordPermission() else {
            ended = true
            needsMicrophone = true
            problem = "Allow the microphone for Spark in Settings to talk to your agents."
            return
        }
        // A call talks and listens, out loud; the ring left the session in playback-only mode.
        let audio = AVAudioSession.sharedInstance()
        try? audio.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
        try? audio.setActive(true)
        do {
            try await CallSession.signIn(model: model)
            let answer = presentation.call.direction == .incoming && presentation.call.isRinging
            var components = URLComponents(url: model.connection.baseURL.appending(path: "call/\(presentation.environmentId)/\(presentation.call.callId)"), resolvingAgainstBaseURL: false)!
            components.queryItems = [URLQueryItem(name: "embedded", value: "1")] + (answer ? [URLQueryItem(name: "answer", value: "1")] : [])
            url = components.url
        } catch {
            ended = true
            problem = error.localizedDescription
        }
    }

    private func handle(_ message: CallWebMessage) {
        switch message.event {
        case "released":
            ended = true
            Task {
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                if app.inCall == presentation { app.inCall = nil }
            }
        case "failed":
            ended = true
        default:
            break
        }
    }

    private func close() {
        if !ended, let model {
            let callId = presentation.call.callId
            Task { try? await model.client.endCall(callId) }
        }
        app.inCall = nil
    }
}

/// What the call page tells its host (`AgentCallNativeMessage`).
struct CallWebMessage: Decodable {
    let type: String
    let event: String
    let callId: String
    let detail: String?
}

/// The call page needs this computer's browser session. Each call gets a
/// fresh short one, minted with Spark's token; the computer ends the last one
/// and ends them all when this phone is removed.
enum CallSession {
    @MainActor
    static func signIn(model: EnvironmentModel) async throws {
        let store = WKWebsiteDataStore.default().httpCookieStore
        let host = model.connection.baseURL.host ?? ""
        let session = try await model.client.webSession()
        await forget(host: host)
        var properties: [HTTPCookiePropertyKey: Any] = [
            .name: session.cookieName,
            .value: session.cookieValue,
            .domain: host,
            .path: "/",
            .expires: SparkDate.parse(session.expiresAt),
            HTTPCookiePropertyKey("HttpOnly"): "TRUE",
        ]
        if model.connection.baseURL.scheme == "https" { properties[.secure] = "TRUE" }
        guard let cookie = HTTPCookie(properties: properties) else { throw SparkError.server("Couldn't sign the call screen in.") }
        await store.setCookie(cookie)
    }

    /// Drops the call screen's cookies for a computer, however iOS stored
    /// their domain ("host" or ".host").
    @MainActor
    static func forget(host: String?) async {
        guard let host = host?.lowercased() else { return }
        let store = WKWebsiteDataStore.default().httpCookieStore
        for cookie in await store.allCookies() {
            let domain = cookie.domain.lowercased()
            if domain == host || domain == "." + host { await store.deleteCookie(cookie) }
        }
    }
}

struct CallWebView: UIViewRepresentable {
    let url: URL
    var onBackground: (Color) -> Void = { _ in }
    let onMessage: (CallWebMessage) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onMessage: onMessage, onBackground: onBackground, origin: url) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.websiteDataStore = .default()
        // The page treats a `ReactNativeWebView` as the phone app hosting it:
        // it leaves ringing to the app and reports what happens to the call.
        let bridge = WKUserScript(
            source: "window.ReactNativeWebView = { postMessage: function (m) { window.webkit.messageHandlers.spark.postMessage(m); } };",
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        configuration.userContentController.addUserScript(bridge)
        configuration.userContentController.add(context.coordinator, name: "spark")
        let view = WKWebView(frame: .zero, configuration: configuration)
        // Lets Safari's Web Inspector show why a call request failed on the phone.
        if #available(iOS 16.4, *) { view.isInspectable = true }
        view.isOpaque = false
        view.backgroundColor = .clear
        view.scrollView.backgroundColor = .clear
        view.uiDelegate = context.coordinator
        view.navigationDelegate = context.coordinator
        view.load(URLRequest(url: url))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: "spark")
        view.loadHTMLString("", baseURL: nil)
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate {
        let onMessage: (CallWebMessage) -> Void
        let onBackground: (Color) -> Void
        let origin: URL

        init(onMessage: @escaping (CallWebMessage) -> Void, onBackground: @escaping (Color) -> Void, origin: URL) {
            self.onMessage = onMessage
            self.onBackground = onBackground
            self.origin = origin
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            let script = "getComputedStyle(document.body).backgroundColor"
            webView.evaluateJavaScript(script) { [onBackground] value, _ in
                guard let css = value as? String, let color = Self.color(css) else { return }
                onBackground(color)
            }
        }

        /// `rgb(r, g, b)` or an opaque `rgba(...)`, as `getComputedStyle` reports it.
        static func color(_ css: String) -> Color? {
            let parts = css.drop { $0 != "(" }.dropFirst().prefix { $0 != ")" }
                .split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
            guard parts.count >= 3, parts.count == 3 || parts[3] >= 1 else { return nil }
            return Color(red: parts[0] / 255, green: parts[1] / 255, blue: parts[2] / 255)
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let text = message.body as? String, let data = text.data(using: .utf8),
                  let decoded = try? JSONDecoder().decode(CallWebMessage.self, from: data),
                  decoded.type == "solla-agent-call" else { return }
            onMessage(decoded)
        }

        // Only this computer's own pages get the microphone.
        func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
            decisionHandler(origin.host == self.origin.host ? .grant : .deny)
        }

        // Links away from the call page open in Safari instead of replacing the call.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let target = action.request.url else { return decisionHandler(.cancel) }
            if target.host == origin.host || target.scheme == "about" { return decisionHandler(.allow) }
            UIApplication.shared.open(target)
            decisionHandler(.cancel)
        }
    }
}
