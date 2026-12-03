import CryptoKit
import Foundation
import ImageIO
import PDFKit
import UIKit

/// Decoded picture (static or multi-frame animated GIF/WebP/APNG) ready for Spark bubbles and full-screen viewing.
final class DecodedMessageImage: @unchecked Sendable {
    let preview: UIImage
    let animated: UIImage?
    let rawData: Data?

    var isAnimated: Bool { animated != nil }
    var displayImage: UIImage { animated ?? preview }

    init(preview: UIImage, animated: UIImage? = nil, rawData: Data? = nil) {
        self.preview = preview
        self.animated = animated
        self.rawData = rawData
    }
}

/// Pictures, PDFs, and website previews an agent's reply points at, fetched from
/// the computer once and kept on this phone.
struct MessageImageSource {
    let client: SparkClient
    let environmentId: String

    func image(threadId: String, messageId: String, index: Int) async -> MessageImageResult {
        let key = MessageImageCache.key(environmentId: environmentId, messageId: messageId, index: index)
        if let cached = await MessageImageCache.shared.asset(for: key) { return .loaded(cached) }
        do {
            guard let data = try await client.messageImage(threadId: threadId, messageId: messageId, index: index) else {
                return .missing
            }
            guard let decoded = await MessageImageCache.shared.storeAsset(data, for: key) else { return .missing }
            return .loaded(decoded)
        } catch {
            return .failed
        }
    }

    func pdf(threadId: String, messageId: String, index: Int, name: String) async -> MessageFileResult {
        let key = MessageFileCache.key(environmentId: environmentId, messageId: messageId, index: index)
        if let cached = await MessageFileCache.shared.file(for: key, name: name) { return .loaded(cached) }
        do {
            guard let data = try await client.messageFile(threadId: threadId, messageId: messageId, index: index) else {
                return .missing
            }
            guard let stored = await MessageFileCache.shared.store(data, for: key, name: name) else { return .missing }
            return .loaded(stored)
        } catch {
            return .failed
        }
    }

    func linkPreview(threadId: String, messageId: String, index: Int) async -> LoadedLinkPreview? {
        let key = LinkPreviewCache.key(environmentId: environmentId, messageId: messageId, index: index)
        if let cached = await LinkPreviewCache.shared.preview(for: key) { return cached }
        do {
            guard let metadata = try await client.linkPreview(threadId: threadId, messageId: messageId, index: index) else {
                return nil
            }
            var heroImage: UIImage? = nil
            if metadata.hasImage,
               let imageData = try? await client.linkPreviewImage(threadId: threadId, messageId: messageId, index: index)
            {
                heroImage = MessageImageCache.decode(imageData)
            }
            let loaded = LoadedLinkPreview(metadata: metadata, heroImage: heroImage)
            await LinkPreviewCache.shared.store(loaded, for: key)
            return loaded
        } catch {
            return nil
        }
    }
}

enum MessageImageResult {
    case loaded(DecodedMessageImage)
    /// The computer no longer has it, or it isn't a picture.
    case missing
    /// Couldn't reach the computer; worth trying again later.
    case failed
}

struct CachedPDFFile: Sendable {
    let url: URL
    let pageCount: Int
    let byteCount: Int
    let firstPageThumbnail: UIImage?
}

enum MessageFileResult {
    case loaded(CachedPDFFile)
    case missing
    case failed
}

struct LoadedLinkPreview: @unchecked Sendable {
    let metadata: SparkLinkPreview
    let heroImage: UIImage?
}

/// Decoded pictures in memory, and their bytes on disk in Caches (which iOS
/// may empty when space runs low). Bounded both ways, preserving GIF animation.
actor MessageImageCache {
    static let shared = MessageImageCache()

    /// Longest side a static picture is decoded at: sharp full screen, a fraction of a large PNG's memory.
    static let maxPixelSize = 2048
    /// Longest side for animated GIF frames so smooth playback stays light on memory.
    static let maxAnimatedPixelSize = 1024
    /// Cap frames decoded from huge GIFs to keep memory bounded.
    static let maxAnimatedFrames = 120
    private static let diskLimitBytes = 200 * 1024 * 1024

    private let memory = NSCache<NSString, DecodedMessageImage>()
    private let directory: URL
    private var pruned = false

    init() {
        memory.countLimit = 40
        directory = URL.cachesDirectory.appending(path: "spark-message-images", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    static func key(environmentId: String, messageId: String, index: Int) -> String {
        let digest = SHA256.hash(data: Data("\(environmentId)|\(messageId)|\(index)".utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    func asset(for key: String) -> DecodedMessageImage? {
        if let image = memory.object(forKey: key as NSString) { return image }
        let file = directory.appending(path: key)
        guard let data = try? Data(contentsOf: file), let decoded = Self.decodeAsset(data) else { return nil }
        memory.setObject(decoded, forKey: key as NSString)
        return decoded
    }

    func image(for key: String) -> UIImage? {
        asset(for: key)?.displayImage
    }

    /// Keeps the bytes and returns the decoded picture, or nil when they don't decode.
    func storeAsset(_ data: Data, for key: String) -> DecodedMessageImage? {
        guard let decoded = Self.decodeAsset(data) else { return nil }
        memory.setObject(decoded, forKey: key as NSString)
        try? data.write(to: directory.appending(path: key), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        if !pruned {
            pruned = true
            prune()
        }
        return decoded
    }

    func store(_ data: Data, for key: String) -> UIImage? {
        storeAsset(data, for: key)?.displayImage
    }

    /// Drops the oldest files once the folder passes its limit.
    private func prune() {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) else { return }
        let entries = files.compactMap { url -> (URL, Date, Int)? in
            guard let values = try? url.resourceValues(forKeys: Set(keys)) else { return nil }
            return (url, values.contentModificationDate ?? .distantPast, values.fileSize ?? 0)
        }
        var total = entries.reduce(0) { $0 + $1.2 }
        for (url, _, size) in entries.sorted(by: { $0.1 < $1.1 }) where total > Self.diskLimitBytes {
            try? FileManager.default.removeItem(at: url)
            total -= size
        }
    }

    private nonisolated static func frameDelay(source: CGImageSource, index: Int) -> TimeInterval {
        guard let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any] else {
            return 0.1
        }
        let dict =
            (properties[kCGImagePropertyGIFDictionary] as? [CFString: Any]) ??
            (properties[kCGImagePropertyWebPDictionary] as? [CFString: Any]) ??
            (properties[kCGImagePropertyPNGDictionary] as? [CFString: Any])
        let unclamped = (dict?[kCGImagePropertyGIFUnclampedDelayTime] as? Double)
            ?? (dict?[kCGImagePropertyWebPUnclampedDelayTime] as? Double)
            ?? (dict?[kCGImagePropertyAPNGUnclampedDelayTime] as? Double)
        let clamped = (dict?[kCGImagePropertyGIFDelayTime] as? Double)
            ?? (dict?[kCGImagePropertyWebPDelayTime] as? Double)
            ?? (dict?[kCGImagePropertyAPNGDelayTime] as? Double)
        let raw = unclamped ?? clamped ?? 0.1
        return raw < 0.02 ? 0.1 : raw
    }

    /// Decodes both static images (at up to 2048px) and animated GIF/WebP/APNG images cleanly.
    nonisolated static func decodeAsset(_ data: Data) -> DecodedMessageImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        let count = CGImageSourceGetCount(source)
        guard count > 0 else { return nil }

        let staticOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        guard let firstCg = CGImageSourceCreateThumbnailAtIndex(source, 0, staticOptions as CFDictionary) else {
            return nil
        }
        let firstImage = UIImage(cgImage: firstCg)
        guard count > 1 else {
            return DecodedMessageImage(preview: firstImage, animated: nil, rawData: nil)
        }

        let animatedOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxAnimatedPixelSize,
        ]
        let step = max(1, Int(ceil(Double(count) / Double(maxAnimatedFrames))))
        var frames: [UIImage] = []
        var totalDuration: TimeInterval = 0
        var idx = 0
        while idx < count {
            if let cg = CGImageSourceCreateThumbnailAtIndex(source, idx, animatedOptions as CFDictionary) {
                frames.append(UIImage(cgImage: cg))
                totalDuration += frameDelay(source: source, index: idx) * Double(step)
            }
            idx += step
        }
        guard frames.count > 1 else {
            return DecodedMessageImage(preview: firstImage, animated: nil, rawData: nil)
        }
        let animated = UIImage.animatedImage(with: frames, duration: max(totalDuration, 0.2))
        return DecodedMessageImage(preview: firstImage, animated: animated, rawData: data)
    }

    /// Decoded straight to display size, so a 20 MB screenshot never sits in memory whole.
    nonisolated static func decode(_ data: Data) -> UIImage? {
        decodeAsset(data)?.displayImage
    }
}

/// Cached PDF files on disk in Caches so tapping opens immediately in Spark's in-app PDF viewer.
actor MessageFileCache {
    static let shared = MessageFileCache()

    private static let diskLimitBytes = 200 * 1024 * 1024
    private let directory: URL
    private var metadataByKey: [String: CachedPDFFile] = [:]
    private var pruned = false

    init() {
        directory = URL.cachesDirectory.appending(path: "spark-message-files", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    static func key(environmentId: String, messageId: String, index: Int) -> String {
        let digest = SHA256.hash(data: Data("pdf|\(environmentId)|\(messageId)|\(index)".utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private func fileURL(for key: String, name: String) -> URL {
        let safeName = name
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let base = safeName.isEmpty ? "document.pdf" : (safeName.lowercased().hasSuffix(".pdf") ? safeName : "\(safeName).pdf")
        return directory.appending(path: "\(key.prefix(16))-\(base)")
    }

    func file(for key: String, name: String) -> CachedPDFFile? {
        if let cached = metadataByKey[key], FileManager.default.fileExists(atPath: cached.url.path) {
            return cached
        }
        let url = fileURL(for: key, name: name)
        guard FileManager.default.fileExists(atPath: url.path),
              let data = try? Data(contentsOf: url),
              let parsed = Self.inspectPDF(url: url, byteCount: data.count) else {
            return nil
        }
        metadataByKey[key] = parsed
        return parsed
    }

    func store(_ data: Data, for key: String, name: String) -> CachedPDFFile? {
        guard Self.isValidPDFData(data) else { return nil }
        let url = fileURL(for: key, name: name)
        do {
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            return nil
        }
        guard let parsed = Self.inspectPDF(url: url, byteCount: data.count) else {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
        metadataByKey[key] = parsed
        if !pruned {
            pruned = true
            prune()
        }
        return parsed
    }

    nonisolated static func isValidPDFData(_ data: Data) -> Bool {
        guard data.count >= 5 else { return false }
        let header = Data("%PDF-".utf8)
        let prefix = data.prefix(1024)
        return prefix.range(of: header) != nil
    }

    nonisolated static func inspectPDF(url: URL, byteCount: Int) -> CachedPDFFile? {
        guard let document = PDFDocument(url: url), document.pageCount > 0 else { return nil }
        let thumbnail = document.page(at: 0)?.thumbnail(of: CGSize(width: 480, height: 320), for: .mediaBox)
        return CachedPDFFile(
            url: url,
            pageCount: document.pageCount,
            byteCount: byteCount,
            firstPageThumbnail: thumbnail
        )
    }

    private func prune() {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: keys) else { return }
        let entries = files.compactMap { url -> (URL, Date, Int)? in
            guard let values = try? url.resourceValues(forKeys: Set(keys)) else { return nil }
            return (url, values.contentModificationDate ?? .distantPast, values.fileSize ?? 0)
        }
        var total = entries.reduce(0) { $0 + $1.2 }
        for (url, _, size) in entries.sorted(by: { $0.1 < $1.1 }) where total > Self.diskLimitBytes {
            try? FileManager.default.removeItem(at: url)
            total -= size
        }
    }
}

/// In-memory bounded cache of resolved website link previews so scrolling stays instant.
actor LinkPreviewCache {
    static let shared = LinkPreviewCache()
    private static let maxEntries = 80
    private var entries: [String: LoadedLinkPreview] = [:]
    private var order: [String] = []

    static func key(environmentId: String, messageId: String, index: Int) -> String {
        "\(environmentId)|\(messageId)|\(index)"
    }

    func preview(for key: String) -> LoadedLinkPreview? {
        entries[key]
    }

    func store(_ preview: LoadedLinkPreview, for key: String) {
        if entries[key] == nil {
            order.append(key)
        }
        entries[key] = preview
        while order.count > Self.maxEntries {
            let oldest = order.removeFirst()
            entries.removeValue(forKey: oldest)
        }
    }
}
