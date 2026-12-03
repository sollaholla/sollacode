import UIKit

/// A photo picked for a message, already shrunk to a JPEG the computer accepts.
struct PhotoDraft: Identifiable, Hashable {
    let id: String
    let jpeg: Data
    var name: String { "photo-\(id.prefix(8)).jpg" }

    /// The computer refuses images of 2 MB or more; this leaves room under that.
    static let maxBytes = 1_900_000
    /// What a photo aims for: on a weak cellular signal every byte goes up
    /// slowly, and an agent reads a 1600 px screenshot as well as a larger one.
    static let targetBytes = 600_000
    /// Photos on a message, as the computer allows.
    static let maxCount = 4

    /// Shrinks a picked or captured image to a JPEG under `maxBytes`, or nil
    /// when the data is not an image.
    static func make(from data: Data, id: String = UUID().uuidString) -> PhotoDraft? {
        guard let image = UIImage(data: data) else { return nil }
        return make(from: image, id: id)
    }

    static func make(from image: UIImage, id: String = UUID().uuidString) -> PhotoDraft? {
        var side: CGFloat = 1600
        var fallback: Data?
        while side >= 512 {
            let scaled = image.scaled(toLongestSide: side)
            for quality in [0.72, 0.6, 0.5] as [CGFloat] {
                guard let jpeg = scaled.jpegData(compressionQuality: quality) else { continue }
                if jpeg.count <= targetBytes { return PhotoDraft(id: id, jpeg: jpeg) }
                if fallback == nil, jpeg.count <= maxBytes { fallback = jpeg }
            }
            side *= 0.8
        }
        // A photo too detailed to reach the target still goes, as long as the computer takes it.
        return fallback.map { PhotoDraft(id: id, jpeg: $0) }
    }

    /// What the computer's send route takes for one photo.
    var upload: Upload {
        Upload(name: name, sizeBytes: jpeg.count, dataUrl: "data:image/jpeg;base64," + jpeg.base64EncodedString())
    }

    struct Upload: Encodable {
        var type = "image"
        let name: String
        var mimeType = "image/jpeg"
        let sizeBytes: Int
        let dataUrl: String
    }
}

extension UIImage {
    /// The image drawn at most `side` points on its longest edge, upright, at scale 1.
    func scaled(toLongestSide side: CGFloat) -> UIImage {
        let longest = max(size.width, size.height)
        let factor = longest > side ? side / longest : 1
        let target = CGSize(width: (size.width * factor).rounded(), height: (size.height * factor).rounded())
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: target, format: format).image { _ in
            draw(in: CGRect(origin: .zero, size: target))
        }
    }
}
