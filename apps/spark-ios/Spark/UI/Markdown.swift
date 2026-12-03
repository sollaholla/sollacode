import SwiftUI

/// Enough Markdown for chat: emphasis, code, links, headings, lists, quotes and
/// fenced code blocks. Agents write a lot of it; Spark shows it calmly.
enum Markdown {
    enum Block: Hashable {
        case text(String)
        case code(String)
    }

    /// Splits text into prose and fenced code blocks.
    static func blocks(_ text: String) -> [Block] {
        var blocks: [Block] = []
        var prose: [String] = []
        var code: [String]?
        var table: [String] = []
        func closeTable() {
            guard !table.isEmpty else { return }
            if !prose.isEmpty { blocks.append(.text(prose.joined(separator: "\n"))) }
            prose = []
            blocks.append(.code(columns(table)))
            table = []
        }
        for line in text.components(separatedBy: "\n") {
            let trimmedLine = line.trimmingCharacters(in: .whitespaces)
            // A Markdown table keeps its columns in a monospaced block; its
            // |---| rule line is noise there.
            if code == nil, trimmedLine.hasPrefix("|") {
                if trimmedLine.range(of: #"^\|[\s:|-]+\|$"#, options: .regularExpression) == nil {
                    table.append(trimmedLine)
                }
                continue
            }
            closeTable()
            if trimmedLine.hasPrefix("```") {
                if let open = code {
                    blocks.append(.code(open.joined(separator: "\n")))
                    code = nil
                } else {
                    if !prose.isEmpty { blocks.append(.text(prose.joined(separator: "\n"))) }
                    prose = []
                    code = []
                }
                continue
            }
            if code != nil { code!.append(line) } else { prose.append(line) }
        }
        closeTable()
        if let open = code { blocks.append(.code(open.joined(separator: "\n"))) }
        if !prose.isEmpty { blocks.append(.text(prose.joined(separator: "\n"))) }
        return blocks.filter {
            if case let .text(value) = $0 { return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            return true
        }
    }

    /// A Markdown table's rows as padded columns, so a monospaced block lines them up.
    static func columns(_ rows: [String]) -> String {
        let cells = rows.map { row -> [String] in
            var inner = Substring(row)
            if inner.hasPrefix("|") { inner = inner.dropFirst() }
            if inner.hasSuffix("|") { inner = inner.dropLast() }
            return inner.split(separator: "|", omittingEmptySubsequences: false)
                .map { $0.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "**", with: "") }
        }
        let count = cells.map(\.count).max() ?? 0
        let widths = (0..<count).map { column in
            cells.map { column < $0.count ? $0[column].count : 0 }.max() ?? 0
        }
        return cells.map { row in
            row.enumerated()
                .map { index, cell in cell.padding(toLength: widths[index], withPad: " ", startingAt: 0) }
                .joined(separator: "  ")
                .replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
        }
        .joined(separator: "\n")
    }

    /// Prose with block markers turned into what they look like, then inline Markdown.
    static func attributed(_ prose: String) -> AttributedString {
        let lines = prose.components(separatedBy: "\n").map { line -> String in
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let match = trimmed.range(of: #"^#{1,6} "#, options: .regularExpression) {
                // Already-bold words inside a heading would cancel the heading's bold.
                let heading = trimmed[match.upperBound...].replacingOccurrences(of: "**", with: "")
                return "**" + heading + "**"
            }
            if let match = trimmed.range(of: #"^[-*] \[( |x|X)\] "#, options: .regularExpression) {
                let indent = String(repeating: "  ", count: (line.count - line.drop(while: { $0 == " " }).count) / 2)
                let done = trimmed[match].lowercased().contains("x")
                return indent + (done ? "☑︎  " : "☐  ") + trimmed[match.upperBound...]
            }
            if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
                let indent = String(repeating: "  ", count: (line.count - line.drop(while: { $0 == " " }).count) / 2)
                return indent + "•  " + trimmed.dropFirst(2)
            }
            if trimmed.hasPrefix("> ") { return "▏" + trimmed.dropFirst(2) }
            if trimmed == "---" || trimmed == "***" { return "" }
            return line
        }
        let source = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let options = AttributedString.MarkdownParsingOptions(
            allowsExtendedAttributes: false,
            interpretedSyntax: .inlineOnlyPreservingWhitespace,
            failurePolicy: .returnPartiallyParsedIfPossible
        )
        var result = (try? AttributedString(markdown: source, options: options)) ?? AttributedString(source)
        linkBareURLs(in: &result)
        highlightMentions(in: &result)
        return result
    }

    /// Web addresses written out plainly become tappable, as they do in Messages.
    static func linkBareURLs(in text: inout AttributedString) {
        let plain = String(text.characters)
        guard plain.contains("http"), let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue) else { return }
        var cursor = text.startIndex
        for match in detector.matches(in: plain, range: NSRange(plain.startIndex..., in: plain)) {
            guard let url = match.url, url.scheme?.hasPrefix("http") == true,
                  let range = Range(match.range, in: plain) else { continue }
            let token = String(plain[range])
            guard let found = text[cursor...].range(of: token) else { continue }
            if text[found].link == nil { text[found].link = url }
            cursor = found.upperBound
        }
    }

    /// `@handle` pings read as names, in the accent, like a mention should.
    static func highlightMentions(in text: inout AttributedString) {
        let plain = String(text.characters)
        guard plain.contains("@"), let regex = try? NSRegularExpression(pattern: #"(?<![\w@.])@[A-Za-z][\w-]*"#) else { return }
        var cursor = text.startIndex
        for match in regex.matches(in: plain, range: NSRange(plain.startIndex..., in: plain)) {
            guard let range = Range(match.range, in: plain) else { continue }
            let token = String(plain[range])
            guard let found = text[cursor...].range(of: token) else { continue }
            text[found].foregroundColor = Palette.goldInk
            text[found].inlinePresentationIntent = .stronglyEmphasized
            cursor = found.upperBound
        }
    }

    /// The opening of a long message, shown until "Show more" is tapped: its
    /// first paragraph, cut to a few lines and a few sentences. Nil when the
    /// whole message is already that short.
    static func preview(_ text: String, maxLines: Int = 5, maxCharacters: Int = 360) -> String? {
        let whole = text.trimmingCharacters(in: .whitespacesAndNewlines)
        var opening = whole
        if let gap = whole.range(of: #"\n[ \t]*\n"#, options: .regularExpression) {
            opening = String(whole[..<gap.lowerBound])
        }
        let lines = opening.components(separatedBy: "\n")
        if lines.count > maxLines {
            opening = lines.prefix(maxLines).joined(separator: "\n")
        }
        if opening.count > maxCharacters {
            let cut = opening.prefix(maxCharacters)
            let word = cut.lastIndex(where: \.isWhitespace) ?? cut.endIndex
            opening = String(cut[..<word]).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
        }
        opening = opening.trimmingCharacters(in: .whitespacesAndNewlines)
        return opening == whole || opening.isEmpty ? nil : opening
    }

    /// One line of plain text for previews and notifications.
    static func plain(_ text: String) -> String {
        var value = text.replacingOccurrences(of: #"```[\s\S]*?```"#, with: "[code]", options: .regularExpression)
        value = value.replacingOccurrences(of: #"\[([^\]]+)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
        value = value.replacingOccurrences(of: #"[*_`#>]+"#, with: "", options: .regularExpression)
        value = value.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        return value.trimmingCharacters(in: .whitespaces)
    }
}

/// A message's words, with a press-and-hold menu: Reply, Copy, and, when the
/// computer summarized a long update, the full message or the summary. A
/// message longer than a paragraph opens folded, with "Show more" in line.
struct MessageBody: View {
    let message: SparkMessage
    var font: Font = .sparkBody
    var color: Color = Palette.primary
    /// Draws the words as a bubble (yours when true); nil leaves them bare.
    var bubble: Bool?
    var onReply: ((String) -> Void)?
    @State private var expanded: Bool

    init(
        message: SparkMessage,
        font: Font = .sparkBody,
        color: Color = Palette.primary,
        bubble: Bool? = nil,
        startsExpanded: Bool = false,
        onReply: ((String) -> Void)? = nil
    ) {
        self.message = message
        self.font = font
        self.color = color
        self.bubble = bubble
        self.onReply = onReply
        _expanded = State(initialValue: startsExpanded)
    }

    private var shown: String {
        guard let summary = message.shownSummary, !expanded else { return message.text }
        return summary
    }

    /// Whether a long message shows past its opening paragraph. Separate from
    /// `expanded`, which picks the summary or the full message.
    @State private var showsMore = false

    var body: some View {
        framed {
            FoldableText(text: shown, showsMore: $showsMore, font: font, color: color, selectable: false)
        }
        .contextMenu {
            if message.shownSummary != nil {
                Button {
                    withAnimation(.snappy(duration: 0.2)) {
                        expanded.toggle()
                        // Asking for the full message means reading all of it.
                        showsMore = expanded
                    }
                } label: {
                    Label(expanded ? "Show summary" : "Show full message", systemImage: expanded ? "text.line.first.and.arrowtriangle.forward" : "text.alignleft")
                }
            }
            if let onReply {
                Button { onReply(shown) } label: { Label("Reply", systemImage: "arrowshape.turn.up.left") }
            }
            Button {
                UIPasteboard.general.string = shown
            } label: {
                Label("Copy", systemImage: "doc.on.doc")
            }
        }
        .accessibilityActions {
            if message.shownSummary != nil {
                Button(expanded ? "Show summary" : "Show full message") {
                    expanded.toggle()
                    showsMore = expanded
                }
            }
            if let onReply { Button("Reply") { onReply(shown) } }
        }
    }

    @ViewBuilder
    private func framed(@ViewBuilder _ words: () -> some View) -> some View {
        let words = words()
        if let bubble {
            words
                .modifier(Bubble(mine: bubble))
                .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: 18, style: .continuous))
        } else {
            words
        }
    }
}

/// Words that open folded to their first paragraph when longer than that,
/// with "Show more" in line to read the rest.
struct FoldableText: View {
    let text: String
    @Binding var showsMore: Bool
    var font: Font = .sparkBody
    var color: Color = Palette.primary
    var selectable = true

    var body: some View {
        let opening = Markdown.preview(text)
        VStack(alignment: .leading, spacing: Space.s) {
            MarkdownText(text: showsMore ? text : (opening ?? text), font: font, color: color, selectable: selectable)
            if opening != nil {
                Button(showsMore ? "Show less" : "Show more") {
                    withAnimation(.snappy(duration: 0.2)) { showsMore.toggle() }
                }
                .font(.spark(14, .semibold))
                .foregroundStyle(Palette.goldInk)
                .buttonStyle(.plain)
                .accessibilityHidden(true)
            }
        }
        .accessibilityActions {
            if opening != nil {
                Button(showsMore ? "Show less" : "Show more") { showsMore.toggle() }
            }
        }
    }
}

/// A reply's opening: the quoted words as a Markdown quote, then room to type.
enum ReplyQuote {
    static func make(_ text: String, limit: Int = 140) -> String {
        let plain = Markdown.plain(text)
        let clipped = plain.count <= limit ? plain : String(plain.prefix(limit - 1)).trimmingCharacters(in: .whitespaces) + "…"
        return "> " + clipped + "\n\n"
    }
}

struct MarkdownText: View {
    let text: String
    var font: Font = .sparkBody
    var color: Color = Palette.primary
    /// Off where a press-and-hold menu offers Copy instead.
    var selectable = true

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s) {
            ForEach(Array(Markdown.blocks(text).enumerated()), id: \.offset) { _, block in
                switch block {
                case let .text(prose):
                    selectableIfAsked(
                        Text(Markdown.attributed(prose))
                            .font(font)
                            .foregroundStyle(color)
                            .lineSpacing(3)
                            .fixedSize(horizontal: false, vertical: true)
                    )
                case let .code(code):
                    ScrollView(.horizontal, showsIndicators: false) {
                        selectableIfAsked(
                            Text(code)
                                .font(.spark(13, design: .monospaced))
                                .foregroundStyle(Palette.primary)
                        )
                        .padding(Space.m)
                    }
                    .background(Palette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Palette.hairline))
                }
            }
        }
        .tint(Palette.goldInk)
    }

    @ViewBuilder
    private func selectableIfAsked(_ text: some View) -> some View {
        if selectable { text.textSelection(.enabled) } else { text }
    }
}
