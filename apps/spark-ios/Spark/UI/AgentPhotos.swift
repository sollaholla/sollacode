import SwiftUI
import UIKit

/// The pictures (including animated GIFs) an agent's reply points at, shown as
/// Messages shows a photo someone sent you: on their side, at a readable size,
/// full screen on a tap.
struct AgentPhotos: View {
    let message: SparkMessage
    let images: [SparkMessageImage]
    let source: MessageImageSource

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(images.enumerated()), id: \.offset) { index, image in
                AgentPhoto(message: message, index: index, name: image.name, source: source)
            }
        }
    }
}

private struct AgentPhoto: View {
    let message: SparkMessage
    let index: Int
    let name: String
    let source: MessageImageSource
    @State private var state: Load = .loading
    @State private var attempt = 0
    @State private var viewing = false

    private enum Load {
        case loading
        case loaded(DecodedMessageImage)
        case missing
        case failed
    }

    var body: some View {
        Group {
            switch state {
            case .loading:
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(Palette.raised)
                    .frame(width: 200, height: 150)
                    .overlay(ProgressView())
                    .accessibilityLabel("Loading photo")
            case let .loaded(decoded):
                let aspect = max(decoded.preview.size.width, 1) / max(decoded.preview.size.height, 1)
                Button { viewing = true } label: {
                    Group {
                        if let animated = decoded.animated {
                            AnimatedUIImageView(image: animated)
                                .aspectRatio(aspect, contentMode: .fit)
                        } else {
                            Image(uiImage: decoded.preview)
                                .resizable()
                                .scaledToFit()
                        }
                    }
                    .frame(maxWidth: 240, maxHeight: 300)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(alignment: .bottomLeading) {
                        if decoded.isAnimated {
                            Text("GIF")
                                .font(.spark(11, .bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color.black.opacity(0.65), in: Capsule())
                                .padding(8)
                        }
                    }
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Palette.hairline))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(decoded.isAnimated ? "GIF, \(name)" : "Photo, \(name)")
                .accessibilityHint("Opens it full screen")
                .fullScreenCover(isPresented: $viewing) {
                    PhotoViewer(decoded: decoded, name: name)
                }
            case .missing:
                // Gone from the computer: the reply's words still name it.
                EmptyView()
            case .failed:
                Button { attempt += 1 } label: {
                    Label("Couldn't load photo. Tap to retry.", systemImage: "arrow.clockwise")
                        .font(.spark(14, .medium))
                        .foregroundStyle(Palette.secondary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(Palette.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Palette.hairline))
                }
                .buttonStyle(PressStyle())
            }
        }
        .task(id: attempt) {
            state = .loading
            switch await source.image(threadId: message.threadId, messageId: message.id, index: index) {
            case let .loaded(decoded): state = .loaded(decoded)
            case .missing: state = .missing
            case .failed: state = .failed
            }
        }
    }
}

/// UIImageView bridge so animated GIF/WebP/APNG UIImages play smoothly inside SwiftUI.
struct AnimatedUIImageView: UIViewRepresentable {
    let image: UIImage

    func makeUIView(context: Context) -> UIImageView {
        let view = UIImageView(image: image)
        view.contentMode = .scaleAspectFit
        view.clipsToBounds = true
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
        view.setContentHuggingPriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.defaultLow, for: .vertical)
        return view
    }

    func updateUIView(_ uiView: UIImageView, context: Context) {
        if uiView.image !== image {
            uiView.image = image
        }
    }
}

/// One picture (static or animated GIF) on black, pinch or double-tap to zoom, with a way to share or save it.
struct PhotoViewer: View {
    let decoded: DecodedMessageImage
    let name: String
    @Environment(\.dismiss) private var dismiss
    @State private var scale: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1

    init(decoded: DecodedMessageImage, name: String) {
        self.decoded = decoded
        self.name = name
    }

    init(image: UIImage, name: String) {
        self.decoded = DecodedMessageImage(preview: image)
        self.name = name
    }

    var body: some View {
        NavigationStack {
            Group {
                if let animated = decoded.animated {
                    AnimatedUIImageView(image: animated)
                        .aspectRatio(
                            max(decoded.preview.size.width, 1) / max(decoded.preview.size.height, 1),
                            contentMode: .fit
                        )
                } else {
                    Image(uiImage: decoded.preview)
                        .resizable()
                        .scaledToFit()
                }
            }
            .scaleEffect(min(max(scale * pinch, 1), 6))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color.black.ignoresSafeArea())
            .gesture(
                MagnifyGesture()
                    .updating($pinch) { value, state, _ in state = value.magnification }
                    .onEnded { value in scale = min(max(scale * value.magnification, 1), 6) }
            )
            .onTapGesture(count: 2) {
                withAnimation(.snappy(duration: 0.2)) { scale = scale > 1 ? 1 : 2.5 }
            }
            .accessibilityLabel(decoded.isAnimated ? "GIF, \(name)" : "Photo, \(name)")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    ShareLink(
                        item: Image(uiImage: decoded.preview),
                        preview: SharePreview(name, image: Image(uiImage: decoded.preview))
                    )
                }
            }
            .toolbarBackground(.black, for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .navigationTitle(name)
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}
