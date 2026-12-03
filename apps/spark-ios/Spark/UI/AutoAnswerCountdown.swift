import SwiftUI
import UIKit

/// What a question or approval card does with an answer, so the same card
/// answers in a chat and in Waiting on you.
struct PendingActions {
    /// requestId, answers by question id.
    let answer: (String, [String: AnswerValue]) async -> Void
    /// requestId, accept.
    let approve: (String, Bool) async -> Void
    /// requestId, holderId, held: pauses Agent mode's countdown.
    let hold: (String, String, Bool) async -> Void
}

extension PendingActions {
    @MainActor
    init(thread: ThreadModel) {
        let threadId = thread.threadId
        let client = thread.environment?.client
        self.init(
            answer: { requestId, answers in await thread.answer(requestId, answers: answers) },
            approve: { requestId, accept in await thread.approve(requestId, accept: accept) },
            hold: { requestId, holderId, held in
                try? await client?.hold(threadId: threadId, requestId: requestId, holderId: holderId, held: held)
            }
        )
    }
}

// MARK: Holding

/// Whether the person is on a card. Touch has no hover, so a finger on the
/// card or the keyboard in its text field holds, and so does the quarter
/// minute after the last touch, while they read and think.
struct HoldState: Equatable {
    static let linger: TimeInterval = 15
    var fingerDown = false
    var focused = false
    var lastTouch: Date?

    func isHolding(at now: Date) -> Bool {
        if fingerDown || focused { return true }
        guard let lastTouch else { return false }
        return now.timeIntervalSince(lastTouch) < Self.linger
    }

    mutating func touch(down: Bool, at now: Date) {
        fingerDown = down
        lastTouch = now
    }

    mutating func focus(_ isFocused: Bool, at now: Date) {
        focused = isFocused
        lastTouch = now
    }

    mutating func interacted(at now: Date) {
        lastTouch = now
    }
}

/// When to tell the computer: `held: true` at once and every 3 s while
/// holding (it drops a hold that stops arriving after 8 s), `held: false`
/// once when letting go.
struct HoldHeartbeat: Equatable {
    static let interval: TimeInterval = 3
    private(set) var sentHeld = false
    private(set) var lastSent: Date?

    /// What to send now, if anything.
    mutating func next(holding: Bool, at now: Date) -> Bool? {
        if holding {
            if sentHeld, let lastSent, now.timeIntervalSince(lastSent) < Self.interval - 0.1 { return nil }
            sentHeld = true
            lastSent = now
            return true
        }
        guard sentHeld else { return nil }
        sentHeld = false
        lastSent = now
        return false
    }
}

/// One card's hold on a countdown, with its own id so two cards (or the
/// phone and the computer) hold independently.
@MainActor
@Observable
final class AutoAnswerHold {
    @ObservationIgnored let holderId = UUID().uuidString
    /// For the countdown line: paused here before the computer says so.
    private(set) var holding = false
    @ObservationIgnored private var state = HoldState()
    @ObservationIgnored private var heartbeat = HoldHeartbeat()
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var send: ((Bool) async -> Void)?
    /// Holds only go out while a countdown runs on the card.
    @ObservationIgnored private var enabled = false

    func configure(enabled: Bool, send: @escaping (Bool) async -> Void) {
        self.send = send
        self.enabled = enabled
        update()
    }

    func touch(down: Bool) {
        state.touch(down: down, at: .now)
        update()
    }

    func focus(_ isFocused: Bool) {
        state.focus(isFocused, at: .now)
        update()
    }

    func interacted() {
        state.interacted(at: .now)
        update()
    }

    /// The card left the screen or was answered: let go now.
    func end() {
        loop?.cancel()
        loop = nil
        state = HoldState()
        holding = false
        if let release = heartbeat.next(holding: false, at: .now), let send {
            Task { await send(release) }
        }
    }

    private func update() {
        let now = Date.now
        let isHolding = enabled && state.isHolding(at: now)
        if holding != isHolding { holding = isHolding }
        if loop == nil, isHolding || heartbeat.sentHeld {
            loop = Task { [weak self] in await self?.run() }
        }
    }

    /// Once a second while holding: keep the heartbeat going, and let go
    /// when the linger runs out.
    private func run() async {
        while !Task.isCancelled {
            let now = Date.now
            let isHolding = enabled && state.isHolding(at: now)
            if holding != isHolding { holding = isHolding }
            if let held = heartbeat.next(holding: isHolding, at: now) { await send?(held) }
            if !isHolding { break }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
        }
        loop = nil
    }
}

// MARK: Countdown line

/// "Answering with the recommended choice in 0:27", once a second.
struct AutoAnswerLine: View {
    let autoAnswer: SparkAutoAnswer
    /// This card is holding: shown paused before the computer confirms it.
    let holding: Bool

    var body: some View {
        if autoAnswer.held || holding {
            line(icon: "pause.circle", text: "Paused while you're on it", tint: Palette.secondary)
        } else {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let left = autoAnswer.remaining(at: context.date)
                if left > 0 {
                    line(icon: "timer", text: "Answering with the recommended choice in \(SparkAutoAnswer.format(left))", tint: Palette.goldInk)
                } else {
                    line(icon: "timer", text: "Answering with the recommended choice…", tint: Palette.goldInk)
                }
            }
        }
    }

    private func line(icon: String, text: String, tint: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: icon).font(.spark(13, .medium)).foregroundStyle(tint)
            Text(text).font(.sparkCaption.monospacedDigit()).foregroundStyle(tint)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(text)
    }
}

// MARK: Touch

extension View {
    /// Reports a finger on this view without taking the touch from buttons,
    /// fields or scrolling underneath.
    func onTouch(_ changed: @escaping (Bool) -> Void) -> some View {
        modifier(TouchObserver(changed: changed))
    }
}

private struct TouchObserver: ViewModifier {
    let changed: (Bool) -> Void

    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.gesture(TouchRecognizer(changed: changed))
        } else {
            content.simultaneousGesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in changed(true) }
                    .onEnded { _ in changed(false) }
            )
        }
    }
}

/// A recognizer that only watches: it never recognizes, never cancels or
/// delays touches, so everything under the finger works as before.
@available(iOS 18.0, *)
private struct TouchRecognizer: UIGestureRecognizerRepresentable {
    let changed: (Bool) -> Void

    func makeUIGestureRecognizer(context: Context) -> Watcher {
        let watcher = Watcher()
        watcher.changed = changed
        watcher.delegate = context.coordinator
        return watcher
    }

    func updateUIGestureRecognizer(_ recognizer: Watcher, context: Context) {
        recognizer.changed = changed
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
    }

    final class Watcher: UIGestureRecognizer {
        var changed: ((Bool) -> Void)?
        private var down = 0

        override init(target: Any?, action: Selector?) {
            super.init(target: target, action: action)
            cancelsTouchesInView = false
            delaysTouchesBegan = false
            delaysTouchesEnded = false
        }

        convenience init() { self.init(target: nil, action: nil) }

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            if down == 0 { changed?(true) }
            down += touches.count
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { lift(touches) }
        override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { lift(touches) }

        private func lift(_ touches: Set<UITouch>) {
            down = max(0, down - touches.count)
            if down == 0 {
                changed?(false)
                state = .failed
            }
        }

        override func reset() {
            if down > 0 { changed?(false) }
            down = 0
        }
    }
}
