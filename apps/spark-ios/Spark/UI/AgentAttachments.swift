import PDFKit
import SafariServices
import SwiftUI
import UIKit

/// PDF documents referenced in an agent's reply, rendered as rounded Messages-style
/// attachment cards that open right inside Spark's built-in PDF preview viewer.
struct AgentFiles: View {
    let message: SparkMessage
    let files: [SparkMessageFile]
    let source: MessageImageSource

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(files.enumerated()), id: \.offset) { index, file in
                if file.kind == .pdf {
                    AgentPDFCard(message: message, index: index, name: file.name, source: source)
                }
            }
        }
    }
}

private struct AgentPDFCard: View {
    let message: SparkMessage
    let index: Int
    let name: String
    let source: MessageImageSource
    @State private var state: Load = .loading
    @State private var attempt = 0
    @State private var viewing = false

    private enum Load {
        case loading
        case loaded(CachedPDFFile)
        case missing
        case failed
    }

    private func subtitle(for pdf: CachedPDFFile) -> String {
        let pages = pdf.pageCount == 1 ? "1 page" : "\(pdf.pageCount) pages"
        let size = ByteCountFormatter.string(fromByteCount: Int64(pdf.byteCount), countStyle: .file)
        return "PDF · \(pages) · \(size)"
    }

    var body: some View {
        Group {
            switch state {
            case .loading:
                HStack(spacing: 10) {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Palette.raised)
                        .frame(width: 40, height: 40)
                        .overlay(ProgressView().controlSize(.small))
                    VStack(alignment: .leading, spacing: 2) {
                        Text(name)
                            .font(.spark(14, .semibold))
                            .foregroundStyle(Palette.primary)
                            .lineLimit(1)
                        Text("Loading PDF…")
                            .font(.spark(12))
                            .foregroundStyle(Palette.muted)
                    }
                    Spacer(minLength: 0)
                }
                .padding(10)
                .frame(maxWidth: 256, alignment: .leading)
                .background(Palette.card, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Palette.hairline))
                .accessibilityLabel("Loading PDF, \(name)")
            case let .loaded(pdf):
                Button { viewing = true } label: {
                    VStack(alignment: .leading, spacing: 0) {
                        if let thumb = pdf.firstPageThumbnail {
                            ZStack(alignment: .bottomTrailing) {
                                Color.white
                                    .frame(maxWidth: .infinity)
                                    .frame(height: 148)
                                    .overlay(
                                        Image(uiImage: thumb)
                                            .resizable()
                                            .scaledToFit()
                                            .padding(6)
                                    )
                                    .clipped()
                                if pdf.pageCount > 1 {
                                    Text("\(pdf.pageCount) pages")
                                        .font(.spark(11, .semibold))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(Color.black.opacity(0.65), in: Capsule())
                                        .padding(8)
                                }
                            }
                            Rectangle().fill(Palette.hairline).frame(height: 1)
                        }
                        HStack(spacing: 10) {
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(Palette.negative.opacity(0.14))
                                .frame(width: 36, height: 36)
                                .overlay(
                                    Image(systemName: "doc.richtext.fill")
                                        .font(.spark(16, .semibold))
                                        .foregroundStyle(Palette.negative)
                                )
                            VStack(alignment: .leading, spacing: 2) {
                                Text(name)
                                    .font(.spark(14, .semibold))
                                    .foregroundStyle(Palette.primary)
                                    .lineLimit(1)
                                Text(subtitle(for: pdf))
                                    .font(.spark(12))
                                    .foregroundStyle(Palette.secondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(10)
                    }
                    .frame(width: 248, alignment: .leading)
                    .background(Palette.card, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Palette.hairline))
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel("PDF, \(name), \(subtitle(for: pdf))")
                .accessibilityHint("Opens PDF preview in Spark")
                .fullScreenCover(isPresented: $viewing) {
                    SparkPDFViewer(file: pdf, name: name)
                }
            case .missing:
                EmptyView()
            case .failed:
                Button { attempt += 1 } label: {
                    Label("Couldn't load \(name). Tap to retry.", systemImage: "arrow.clockwise")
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
            switch await source.pdf(threadId: message.threadId, messageId: message.id, index: index, name: name) {
            case let .loaded(pdf): state = .loaded(pdf)
            case .missing: state = .missing
            case .failed: state = .failed
            }
        }
    }
}

/// In-app PDF preview viewer right inside Spark, matching Solla Code's preview
/// experience with continuous scroll, pinch zoom, live page indicator, and share.
struct SparkPDFViewer: View {
    let file: CachedPDFFile
    let name: String
    @Environment(\.dismiss) private var dismiss
    @State private var currentPage = 1

    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                PDFKitView(url: file.url, currentPage: $currentPage)
                    .ignoresSafeArea(edges: .bottom)
                if file.pageCount > 1 {
                    Text("\(currentPage) of \(file.pageCount)")
                        .font(.spark(12, .semibold).monospacedDigit())
                        .foregroundStyle(Palette.primary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(.ultraThinMaterial, in: Capsule())
                        .overlay(Capsule().stroke(Palette.hairline))
                        .padding(.bottom, 16)
                        .allowsHitTesting(false)
                }
            }
            .background(Palette.background.ignoresSafeArea())
            .navigationTitle(name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    ShareLink(item: file.url, preview: SharePreview(name))
                }
            }
        }
    }
}

/// Native PDFKit canvas wrapped for SwiftUI with continuous vertical pages and pinch zoom.
private struct PDFKitView: UIViewRepresentable {
    let url: URL
    @Binding var currentPage: Int

    func makeCoordinator() -> Coordinator {
        Coordinator(currentPage: $currentPage)
    }

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.displaysPageBreaks = true
        view.backgroundColor = UIColor.secondarySystemBackground
        if let document = PDFDocument(url: url) {
            view.document = document
        }
        NotificationCenter.default.addObserver(
            context.coordinator,
            selector: #selector(Coordinator.pageChanged(_:)),
            name: .PDFViewPageChanged,
            object: view
        )
        return view
    }

    func updateUIView(_ uiView: PDFView, context: Context) {
        if uiView.document?.documentURL != url, let document = PDFDocument(url: url) {
            uiView.document = document
        }
    }

    static func dismantleUIView(_ uiView: PDFView, coordinator: Coordinator) {
        NotificationCenter.default.removeObserver(coordinator, name: .PDFViewPageChanged, object: uiView)
    }

    final class Coordinator: NSObject {
        @Binding var currentPage: Int

        init(currentPage: Binding<Int>) {
            _currentPage = currentPage
        }

        @objc func pageChanged(_ notification: Notification) {
            guard let pdfView = notification.object as? PDFView,
                  let page = pdfView.currentPage,
                  let document = pdfView.document else { return }
            let pageIndex = document.index(for: page) + 1
            if pageIndex >= 1 {
                Task { @MainActor in
                    self.currentPage = pageIndex
                }
            }
        }
    }
}

/// Referenced websites shown like iOS Messages link bubbles: a rounded compact
/// card with the page's hero image on top when available, collapsing neatly to a
/// small rounded card when there is no hero image.
struct AgentLinks: View {
    let message: SparkMessage
    let links: [SparkMessageLink]
    let source: MessageImageSource

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(links.enumerated()), id: \.offset) { index, link in
                AgentLinkCard(message: message, index: index, link: link, source: source)
            }
        }
    }
}

private struct AgentLinkCard: View {
    let message: SparkMessage
    let index: Int
    let link: SparkMessageLink
    let source: MessageImageSource
    @State private var preview: LoadedLinkPreview? = nil
    @State private var openingBrowser = false
    @Environment(\.openURL) private var openURL

    private var targetURL: URL? { URL(string: link.url) }

    private var displayTitle: String {
        if let title = preview?.metadata.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        if let label = link.label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return label
        }
        return link.host
    }

    private var displaySubtitle: String {
        if let siteName = preview?.metadata.siteName?.trimmingCharacters(in: .whitespacesAndNewlines),
           !siteName.isEmpty,
           siteName.caseInsensitiveCompare(displayTitle) != .orderedSame,
           siteName.caseInsensitiveCompare(link.host) != .orderedSame
        {
            return "\(siteName) · \(link.host)"
        }
        return link.host
    }

    var body: some View {
        Button {
            if targetURL != nil {
                openingBrowser = true
            }
        } label: {
            if let heroImage = preview?.heroImage {
                VStack(alignment: .leading, spacing: 0) {
                    Image(uiImage: heroImage)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 256, height: 136)
                        .clipped()
                    Rectangle().fill(Palette.hairline).frame(height: 1)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(displayTitle)
                            .font(.spark(14, .semibold))
                            .foregroundStyle(Palette.primary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        Text(displaySubtitle)
                            .font(.spark(12))
                            .foregroundStyle(Palette.secondary)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                }
                .frame(width: 256, alignment: .leading)
                .background(Palette.card, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Palette.hairline))
            } else {
                // Collapsed Messages-style compact rounded box when no hero image is present.
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(displayTitle)
                            .font(.spark(14, .semibold))
                            .foregroundStyle(Palette.primary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        Text(displaySubtitle)
                            .font(.spark(12))
                            .foregroundStyle(Palette.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(Palette.raised)
                        .frame(width: 38, height: 38)
                        .overlay(
                            Image(systemName: "safari")
                                .font(.spark(17, .medium))
                                .foregroundStyle(Palette.secondary)
                        )
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: 256, alignment: .leading)
                .background(Palette.card, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Palette.hairline))
            }
        }
        .buttonStyle(PressStyle())
        .contextMenu {
            if let url = targetURL {
                Button { openingBrowser = true } label: { Label("Open", systemImage: "safari") }
                Button { openURL(url) } label: { Label("Open in Safari", systemImage: "arrow.up.right.square") }
            }
            Button { UIPasteboard.general.string = link.url } label: { Label("Copy Link", systemImage: "doc.on.doc") }
        }
        .accessibilityLabel("\(displayTitle), \(link.host)")
        .accessibilityHint("Opens website preview in Spark")
        .sheet(isPresented: $openingBrowser) {
            if let url = targetURL {
                InAppSafariView(url: url)
                    .ignoresSafeArea()
            }
        }
        .task(id: link.url) {
            preview = await source.linkPreview(threadId: message.threadId, messageId: message.id, index: index)
        }
    }
}

/// In-app web viewer for referenced URLs so tapping a link card stays inside Spark.
struct InAppSafariView: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let controller = SFSafariViewController(url: url)
        controller.preferredControlTintColor = UIColor(Palette.goldInk)
        return controller
    }

    func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}
