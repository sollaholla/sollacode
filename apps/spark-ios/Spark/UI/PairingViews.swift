import AVFoundation
import SwiftUI
import UIKit

struct RootView: View {
    @Environment(AppModel.self) private var app
    @State private var coordinator = PairingCoordinator.shared

    var body: some View {
        @Bindable var app = app
        Group {
            if app.connections.isEmpty {
                WelcomeView()
            } else {
                HomeView()
            }
        }
        .tint(Palette.goldInk)
        .background(Palette.background.ignoresSafeArea())
        .sheet(item: Binding(
            get: { coordinator.pending.map(PendingPairing.init) },
            set: { if $0 == nil { coordinator.pending = nil } }
        )) { pending in
            PairingSheet(initialLink: pending.link)
        }
        .sheet(item: $app.sheet) { sheet in
            switch sheet {
            case .settings:
                SettingsView()
            case .pairing:
                PairingSheet(initialLink: nil)
            case let .agent(environmentId, vmAgentId):
                if let model = app.environments[environmentId], let agent = model.agent(id: vmAgentId) {
                    AgentSheet(agent: agent, model: model)
                }
            }
        }
        .task {
            #if DEBUG
            await DebugLaunch.run(app)
            #endif
        }
        // One cover for a call from ring to hang-up: answering swaps what it
        // shows instead of closing one cover and opening another.
        .fullScreenCover(item: Binding(
            get: { app.callScreen },
            set: { if $0 == nil { app.ringing = nil; app.replying = nil; app.inCall = nil } }
        )) { screen in
            switch screen {
            case let .ringing(presentation): IncomingCallView(presentation: presentation)
            case let .replying(presentation): CallReplyView(presentation: presentation)
            case let .inCall(presentation): CallView(presentation: presentation)
            }
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility3)
    }
}

private struct PendingPairing: Identifiable {
    let link: PairingLink
    var id: String { link.host.absoluteString + link.token }
}

/// First launch: what Spark is and the one thing to do.
struct WelcomeView: View {
    @State private var pairing = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Spacer()
            SparkMark(size: 44)
            Text("Spark")
                .font(.spark(40, .semibold))
                .foregroundStyle(Palette.primary)
                .padding(.top, Space.xl)
            Text("Text, ping and take calls from the agents on your computer, without the rest of Solla Code.")
                .font(.spark(18))
                .foregroundStyle(Palette.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, Space.m)
            VStack(alignment: .leading, spacing: Space.m) {
                StepLine(number: 1, text: "On your computer, open Solla Code › Settings › Spark")
                StepLine(number: 2, text: "Choose Show pairing code")
                StepLine(number: 3, text: "Scan it here")
            }
            .padding(.top, 40)
            Spacer()
            Button("Scan code") { pairing = true }
                .buttonStyle(GoldButtonStyle())
        }
        .padding(.horizontal, Space.xl)
        .padding(.bottom, Space.l)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .background(Palette.background.ignoresSafeArea())
        .sheet(isPresented: $pairing) { PairingSheet(initialLink: nil) }
    }
}

private struct StepLine: View {
    let number: Int
    let text: String
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Space.m) {
            Text("\(number)")
                .font(.sparkMeta)
                .foregroundStyle(Palette.muted)
                .frame(width: 16, alignment: .leading)
            Text(text).font(.sparkBody).foregroundStyle(Palette.primary)
        }
    }
}

/// Spark's mark: a four-point spark in gold. Flat, one color.
struct SparkMark: View {
    var size: CGFloat = 24
    var body: some View {
        SparkShape().fill(Palette.gold).frame(width: size, height: size)
    }
}

struct SparkShape: Shape {
    func path(in rect: CGRect) -> Path {
        let c = CGPoint(x: rect.midX, y: rect.midY)
        let r = min(rect.width, rect.height) / 2
        let waist = r * 0.2
        var path = Path()
        let points: [CGPoint] = [
            CGPoint(x: c.x, y: c.y - r),
            CGPoint(x: c.x + waist, y: c.y - waist),
            CGPoint(x: c.x + r, y: c.y),
            CGPoint(x: c.x + waist, y: c.y + waist),
            CGPoint(x: c.x, y: c.y + r),
            CGPoint(x: c.x - waist, y: c.y + waist),
            CGPoint(x: c.x - r, y: c.y),
            CGPoint(x: c.x - waist, y: c.y - waist),
        ]
        path.move(to: points[0])
        for point in points.dropFirst() { path.addLine(to: point) }
        path.closeSubpath()
        return path
    }
}

/// Scan or paste a pairing code, then pair.
struct PairingSheet: View {
    let initialLink: PairingLink?
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var pairing = false
    @State private var error: String?
    @State private var cameraDenied = false

    var body: some View {
        NavigationStack {
            VStack(spacing: Space.l) {
                ZStack {
                    if cameraDenied {
                        VStack(spacing: Space.s) {
                            Image(systemName: "camera").font(.spark(22)).foregroundStyle(Palette.muted)
                            Text("Allow the camera for Spark in iOS Settings, or paste the link instead.")
                                .font(.sparkCaption).foregroundStyle(Palette.secondary).multilineTextAlignment(.center)
                        }
                        .padding(Space.xl)
                    } else {
                        QRScanner { value in
                            guard !pairing, let link = PairingLink.parse(value) else { return }
                            pair(link)
                        } denied: {
                            cameraDenied = true
                        }
                    }
                    if pairing {
                        Color.black.opacity(0.5)
                        ProgressView().tint(.white)
                    }
                }
                .frame(maxWidth: .infinity)
                .aspectRatio(1, contentMode: .fit)
                .background(Palette.card)
                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Palette.hairline))

                Text("Point the camera at the code in Solla Code › Settings › Spark. It works once, for five minutes.")
                    .font(.sparkCaption)
                    .foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if let error {
                    Text(error)
                        .font(.sparkCaption)
                        .foregroundStyle(Palette.negative)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                Spacer()
                Button("Paste link") {
                    guard let text = UIPasteboard.general.string, let link = PairingLink.parse(text) else {
                        error = "The clipboard doesn't hold a Spark pairing link."
                        return
                    }
                    pair(link)
                }
                .buttonStyle(QuietButtonStyle())
                .disabled(pairing)
            }
            .padding(Space.xl)
            .background(Palette.background.ignoresSafeArea())
            .navigationTitle("Connect a computer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        .onAppear { if let initialLink { pair(initialLink) } }
    }

    private func pair(_ link: PairingLink) {
        pairing = true
        error = nil
        Task {
            do {
                try await app.pair(link)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                AppDelegate.requestNotifications()
                dismiss()
            } catch {
                self.error = error.localizedDescription
                pairing = false
            }
        }
    }
}

/// A camera preview that reports the first QR code it reads.
struct QRScanner: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    let denied: () -> Void

    func makeUIViewController(context: Context) -> ScannerController {
        let controller = ScannerController()
        controller.onCode = onCode
        controller.denied = denied
        return controller
    }

    func updateUIViewController(_ controller: ScannerController, context: Context) {}

    final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
        var onCode: ((String) -> Void)?
        var denied: (() -> Void)?
        private let session = AVCaptureSession()
        private var preview: AVCaptureVideoPreviewLayer?

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .black
            switch AVCaptureDevice.authorizationStatus(for: .video) {
            case .authorized: configure()
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .video) { granted in
                    DispatchQueue.main.async { granted ? self.configure() : self.denied?() }
                }
            default: denied?()
            }
        }

        private func configure() {
            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device),
                  session.canAddInput(input) else { return }
            session.addInput(input)
            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else { return }
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)
            output.metadataObjectTypes = [.qr]
            let layer = AVCaptureVideoPreviewLayer(session: session)
            layer.videoGravity = .resizeAspectFill
            view.layer.addSublayer(layer)
            preview = layer
            DispatchQueue.global(qos: .userInitiated).async { self.session.startRunning() }
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            preview?.frame = view.bounds
        }

        override func viewWillDisappear(_ animated: Bool) {
            super.viewWillDisappear(animated)
            if session.isRunning { DispatchQueue.global(qos: .userInitiated).async { self.session.stopRunning() } }
        }

        func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
            guard let code = objects.compactMap({ ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }).first else { return }
            onCode?(code)
        }
    }
}
