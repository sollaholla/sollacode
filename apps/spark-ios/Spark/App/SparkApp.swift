import AVFoundation
import SwiftUI
import UIKit
import UserNotifications

@main
struct SparkApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var scenePhase
    private let app = AppModel.shared

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .onOpenURL { url in
                    guard let link = PairingLink.parse(url.absoluteString) else { return }
                    PairingCoordinator.shared.pending = link
                }
        }
        .onChange(of: scenePhase) { _, phase in
            // Control Center or a call banner only makes Spark inactive; the
            // live feed keeps running until Spark is really in the background.
            switch phase {
            case .active:
                app.setActive(true)
                UNUserNotificationCenter.current().setBadgeCount(0)
            case .background:
                app.setActive(false)
            default:
                break
            }
        }
    }
}

/// A pairing code that arrived as a link (camera app, another app) waits here for the UI.
@MainActor
@Observable
final class PairingCoordinator {
    static let shared = PairingCoordinator()
    var pending: PairingLink?
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    static let replyCategory = "SPARK_REPLY"
    static let callCategory = "SPARK_CALL"

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        #if DEBUG
        DemoHost.registerIfAsked()
        #endif
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let reply = UNTextInputNotificationAction(identifier: "reply", title: "Reply", options: [], textInputButtonTitle: "Send", textInputPlaceholder: "Message")
        let answer = UNNotificationAction(identifier: "answer", title: "Answer", options: [.foreground])
        let decline = UNNotificationAction(identifier: "decline", title: "Decline", options: [.destructive])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: Self.replyCategory, actions: [reply], intentIdentifiers: []),
            UNNotificationCategory(identifier: Self.callCategory, actions: [answer, decline], intentIdentifiers: []),
        ])
        Task { @MainActor in
            guard AppModel.shared.pushEnabled, !AppModel.shared.connections.isEmpty else { return }
            Self.requestNotifications()
        }
        return true
    }

    /// Asks once for permission and registers with Apple; the token reaches every paired computer.
    @MainActor
    static func requestNotifications() {
        guard AppModel.shared.pushEnabled else {
            AppModel.shared.pushStatus = "This build of Spark can't receive notifications."
            return
        }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge, .timeSensitive]) { granted, _ in
            Task { @MainActor in
                if granted {
                    UIApplication.shared.registerForRemoteNotifications()
                } else {
                    AppModel.shared.pushStatus = "Notifications are off for Spark in iOS Settings."
                }
            }
        }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in AppModel.shared.didRegister(token: token) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in AppModel.shared.pushStatus = "Apple didn't register this phone: \(error.localizedDescription)" }
    }

    // Foreground: no banner for the channel on screen, and calls ring in the app instead.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let info = SparkNotificationInfo(notification.request.content.userInfo)
        return await MainActor.run {
            if info?.kind == "call" || info?.kind == "call-ended" { return [] }
            if let info, let threadId = info.threadId, let environmentId = info.environmentId,
               AppModel.shared.visibleRoute == .channel(environmentId: environmentId, threadId: threadId) {
                return []
            }
            return [.banner, .sound, .list]
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let info = SparkNotificationInfo(response.notification.request.content.userInfo) else { return }
        await MainActor.run { _ = AppModel.shared }
        let app = await MainActor.run { AppModel.shared }
        switch response.actionIdentifier {
        case "reply":
            guard let text = (response as? UNTextInputNotificationResponse)?.userText
                .trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty,
                let environmentId = info.environmentId else { return }
            let threadId = await info.resolvedThreadId(in: app, loading: true)
            let client = await MainActor.run { app.environments[environmentId]?.client }
            do {
                guard let client, let threadId else { throw SparkError.server("Spark couldn't find that chat.") }
                _ = try await client.send(threadId: threadId, text: text, mentions: [], clientId: UUID().uuidString)
            } catch {
                await Self.replyNotSent(text, info: info, threadId: threadId, error: error)
            }
        case "decline":
            guard let environmentId = info.environmentId, let callId = info.callId else { return }
            let client = await MainActor.run { app.environments[environmentId]?.client }
            try? await client?.declineCall(callId)
        default:
            await info.open(in: app, answering: response.actionIdentifier == "answer")
        }
    }

    /// A reply typed on a notification that didn't reach the computer: keep
    /// it as the channel's draft and say so, rather than losing it.
    @MainActor
    static func replyNotSent(_ text: String, info: SparkNotificationInfo, threadId: String?, error: Error) async {
        if let environmentId = info.environmentId, let threadId {
            AppModel.shared.setDraft(text, environmentId: environmentId, threadId: threadId)
        }
        let content = UNMutableNotificationContent()
        content.title = "Reply not sent"
        content.body = "\(error.localizedDescription) It's waiting in the chat to send again."
        content.sound = .default
        var spark: [String: Any] = ["kind": "agent"]
        if let environmentId = info.environmentId { spark["environmentId"] = environmentId }
        if let threadId { spark["threadId"] = threadId }
        content.userInfo = ["spark": spark]
        try? await UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: "spark-not-sent-\(UUID().uuidString)", content: content, trigger: nil)
        )
    }
}

/// The `spark` dictionary a notification carries.
struct SparkNotificationInfo {
    let kind: String
    let environmentId: String?
    let threadId: String?
    let vmAgentId: String?
    let callId: String?
    /// The question or approval a `request` is about, when the computer says.
    let requestId: String?

    init?(_ userInfo: [AnyHashable: Any]) {
        guard let spark = userInfo["spark"] as? [String: Any], let kind = spark["kind"] as? String else { return nil }
        self.kind = kind
        environmentId = spark["environmentId"] as? String
        threadId = spark["threadId"] as? String
        vmAgentId = spark["vmAgentId"] as? String
        callId = spark["callId"] as? String
        requestId = spark["requestId"] as? String
    }

    /// The chat a notification is about. An agent notification from an older
    /// computer names only the agent, which needs the agent list: on a cold
    /// launch that isn't loaded yet, so `loading` fetches it.
    @MainActor
    func resolvedThreadId(in app: AppModel, loading: Bool = false) async -> String? {
        if let threadId { return threadId }
        guard let environmentId, let vmAgentId, let model = app.environments[environmentId] else { return nil }
        if model.agent(id: vmAgentId) == nil, loading { await model.refreshHome() }
        return model.agent(id: vmAgentId)?.threadId
    }

    @MainActor
    func open(in app: AppModel, answering: Bool) async {
        guard let environmentId, let model = app.environments[environmentId] else { return }
        if let callId, kind == "call" {
            let call = model.home?.calls.first { $0.callId == callId }
            if let call, call.isRinging {
                let presentation = CallPresentation(environmentId: environmentId, call: call)
                if answering { app.answer(presentation) } else { app.presentRinging(presentation) }
                return
            }
            if answering {
                // The phone was asleep: answer what the host says is ringing once it loads.
                Task {
                    await model.refreshHome()
                    if let call = model.home?.calls.first(where: { $0.callId == callId && $0.isRinging }) {
                        app.answer(CallPresentation(environmentId: environmentId, call: call))
                    }
                }
            }
        }
        // A question or approval, from an agent or any chat: answer it in
        // Waiting on you, on that item when it is still waiting.
        // An older computer without the inbox opens the chat as before.
        if kind == "request" {
            if !model.inbox.loaded { await model.inbox.refresh() }
            if model.inbox.loaded {
                app.openInbox(environmentId: environmentId, threadId: threadId, requestId: requestId)
                return
            }
        }
        if let threadId = await resolvedThreadId(in: app, loading: true) {
            app.open(.channel(environmentId: environmentId, threadId: threadId))
        }
    }
}

/// Rings while an agent is calling and Spark is open, like a phone: the
/// ring follows the silent switch and the phone vibrates either way.
@MainActor
final class Ringer {
    static let shared = Ringer()
    private var player: AVAudioPlayer?
    private var ringTask: Task<Void, Never>?

    func start() {
        guard ringTask == nil else { return }
        if let url = Bundle.main.url(forResource: "spark-ring", withExtension: "caf") {
            try? AVAudioSession.sharedInstance().setCategory(.soloAmbient, mode: .default)
            try? AVAudioSession.sharedInstance().setActive(true)
            player = try? AVAudioPlayer(contentsOf: url)
            player?.numberOfLoops = -1
            player?.play()
        }
        ringTask = Task { [weak self] in
            // Vibrates every two seconds, then gives up after 45 like a missed call.
            for _ in 0 ..< 23 {
                AudioServicesPlaySystemSound(kSystemSoundID_Vibrate)
                try? await Task.sleep(nanoseconds: 2 * 1_000_000_000)
                if Task.isCancelled { return }
            }
            self?.stop()
        }
    }

    func stop() {
        ringTask?.cancel()
        ringTask = nil
        guard player != nil else { return }
        player?.stop()
        player = nil
        // Lets music or a podcast the ring interrupted carry on.
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
