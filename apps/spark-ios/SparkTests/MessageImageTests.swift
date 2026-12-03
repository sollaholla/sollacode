import ImageIO
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import Spark

final class MessageImageTests: XCTestCase {
    func testDecodesLargePicturesAtDisplaySize() throws {
        let big = UIGraphicsImageRenderer(size: CGSize(width: 4000, height: 1000), format: {
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            return format
        }()).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 4000, height: 1000))
        }
        let image = try XCTUnwrap(MessageImageCache.decode(try XCTUnwrap(big.pngData())))
        XCTAssertEqual(image.cgImage?.width, MessageImageCache.maxPixelSize)
        XCTAssertEqual(image.cgImage?.height, MessageImageCache.maxPixelSize / 4)
    }

    func testDecodesAnimatedGIFPreservingMultipleFrames() throws {
        let data = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(data, UTType.gif.identifier as CFString, 2, nil))
        let gifProps = [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]] as CFDictionary
        CGImageDestinationSetProperties(dest, gifProps)
        for color in [UIColor.systemBlue, UIColor.systemOrange] {
            let frame = UIGraphicsImageRenderer(size: CGSize(width: 64, height: 64)).image { ctx in
                color.setFill()
                ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
            }
            let frameProps = [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: 0.15]] as CFDictionary
            CGImageDestinationAddImage(dest, try XCTUnwrap(frame.cgImage), frameProps)
        }
        XCTAssertTrue(CGImageDestinationFinalize(dest))

        let decoded = try XCTUnwrap(MessageImageCache.decodeAsset(data as Data))
        XCTAssertTrue(decoded.isAnimated)
        XCTAssertEqual(decoded.animated?.images?.count, 2)
    }

    func testRefusesBytesThatAreNotAPicture() {
        XCTAssertNil(MessageImageCache.decode(Data("<script>alert(1)</script>".utf8)))
    }

    func testValidatesAndInspectsPDFData() throws {
        let renderer = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 300, height: 400))
        let pdfData = renderer.pdfData { ctx in
            ctx.beginPage()
            ("Page 1" as NSString).draw(at: CGPoint(x: 20, y: 20), withAttributes: [.font: UIFont.systemFont(ofSize: 16)])
            ctx.beginPage()
            ("Page 2" as NSString).draw(at: CGPoint(x: 20, y: 20), withAttributes: [.font: UIFont.systemFont(ofSize: 16)])
        }
        XCTAssertTrue(MessageFileCache.isValidPDFData(pdfData))
        XCTAssertFalse(MessageFileCache.isValidPDFData(Data("<html>nope</html>".utf8)))

        let tempURL = FileManager.default.temporaryDirectory.appending(path: "spark-test-\(UUID().uuidString).pdf")
        defer { try? FileManager.default.removeItem(at: tempURL) }
        try pdfData.write(to: tempURL)
        let inspected = try XCTUnwrap(MessageFileCache.inspectPDF(url: tempURL, byteCount: pdfData.count))
        XCTAssertEqual(inspected.pageCount, 2)
        XCTAssertNotNil(inspected.firstPageThumbnail)
    }

    func testAPictureOnlyReplyPreviewsAsPhotos() throws {
        let json = """
        {"id":"m","threadId":"t","author":{"kind":"agent","name":"Ivy","threadId":"t","vmAgentId":"ivy","avatarColor":null},
         "text":"","createdAt":"2026-11-19T15:00:00.000Z","streaming":false,"images":[{"name":"a.png"},{"name":"b.png"}]}
        """
        let message = try JSONDecoder().decode(SparkMessage.self, from: Data(json.utf8))
        XCTAssertEqual(message.images?.map(\.name), ["a.png", "b.png"])
        XCTAssertEqual(message.previewText, "2 photos")
    }

    func testDecodesFilesAndLinksAndPreviewsThem() throws {
        let pdfJson = """
        {"id":"m1","threadId":"t","author":{"kind":"agent","name":"Ivy","threadId":"t","vmAgentId":"ivy","avatarColor":null},
         "text":"","createdAt":"2026-11-19T15:00:00.000Z","streaming":false,
         "files":[{"kind":"pdf","name":"summary.pdf"}],
         "links":[{"url":"https://example.com/docs","host":"example.com","label":"Docs"}]}
        """
        let pdfMessage = try JSONDecoder().decode(SparkMessage.self, from: Data(pdfJson.utf8))
        XCTAssertEqual(pdfMessage.files?.map(\.name), ["summary.pdf"])
        XCTAssertEqual(pdfMessage.links?.first?.host, "example.com")
        XCTAssertEqual(pdfMessage.previewText, "summary.pdf")

        let linkOnlyJson = """
        {"id":"m2","threadId":"t","author":{"kind":"agent","name":"Ivy","threadId":"t","vmAgentId":"ivy","avatarColor":null},
         "text":"","createdAt":"2026-11-19T15:00:00.000Z","streaming":false,
         "links":[{"url":"https://example.com/docs","host":"example.com"}]}
        """
        let linkOnly = try JSONDecoder().decode(SparkMessage.self, from: Data(linkOnlyJson.utf8))
        XCTAssertEqual(linkOnly.previewText, "example.com")
    }

    func testKeysDifferPerComputerMessageAndPosition() {
        let key = MessageImageCache.key(environmentId: "e", messageId: "m", index: 0)
        XCTAssertNotEqual(key, MessageImageCache.key(environmentId: "e", messageId: "m", index: 1))
        XCTAssertNotEqual(key, MessageImageCache.key(environmentId: "f", messageId: "m", index: 0))
        XCTAssertEqual(key.count, 64)
    }
}
