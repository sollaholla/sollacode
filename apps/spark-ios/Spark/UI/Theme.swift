import SwiftUI
import UIKit

/// Spark's palette: warm neutrals like a workshop after dark, and Solla's
/// gold as the one accent. Surfaces stay neutral; the agents' orbs carry the
/// color.
enum Palette {
    private static func dynamic(_ dark: UInt32, _ light: UInt32) -> Color {
        Color(UIColor { traits in
            UIColor(hex: traits.userInterfaceStyle == .dark ? dark : light)
        })
    }

    static let rail = dynamic(0x12110F, 0xEFE9DF)
    static let background = dynamic(0x161513, 0xF7F4EE)
    static let card = dynamic(0x1C1A18, 0xFDFBF7)
    static let raised = dynamic(0x262421, 0xEFE9DF)
    /// Your own text bubbles: a warm tint that keeps body text at full contrast.
    static let mine = dynamic(0x3A3020, 0xF2E5C7)
    static let primary = dynamic(0xEFE9DE, 0x1F1B16)
    static let secondary = dynamic(0xAAA398, 0x5E554A)
    static let muted = dynamic(0x8A847A, 0x6B6257)
    static let hairline = Color(UIColor { traits in
        UIColor(hex: traits.userInterfaceStyle == .dark ? 0xEFE9DE : 0x1F1B16).withAlphaComponent(0.08)
    })
    /// Solla gold. As a fill it carries dark text; as text on light surfaces it darkens.
    static let gold = Color(UIColor(hex: 0xD9A93A))
    static let goldInk = dynamic(0xD9A93A, 0x86610F)
    static let onGold = Color(UIColor(hex: 0x161513))
    static let negative = dynamic(0xE5484D, 0xDC2626)
    static let positive = dynamic(0x4CC38A, 0x16A34A)
}

extension UIColor {
    convenience init(hex: UInt32) {
        self.init(
            red: CGFloat((hex >> 16) & 0xFF) / 255,
            green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255,
            alpha: 1
        )
    }
}

/// Spacing on a 4 pt grid.
enum Space {
    static let xs: CGFloat = 4
    static let s: CGFloat = 8
    static let m: CGFloat = 12
    static let l: CGFloat = 16
    static let xl: CGFloat = 24
    static let xxl: CGFloat = 32
}

/// Every size follows the reader's text size setting: a design size picks
/// the nearest iOS text style, which scales from there.
extension Font {
    static let sparkTitle = spark(28, .semibold)
    static let sparkHeadline = spark(17, .semibold)
    static let sparkBody = spark(16)
    static let sparkName = spark(15, .semibold)
    static let sparkCaption = spark(13)
    static let sparkMeta = spark(12).monospacedDigit()

    static func spark(_ size: CGFloat, _ weight: Font.Weight = .regular, design: Font.Design = .default) -> Font {
        .system(textStyle(for: size), design: design, weight: weight)
    }

    static func textStyle(for size: CGFloat) -> Font.TextStyle {
        switch size {
        case 30...: return .largeTitle
        case 26 ..< 30: return .title
        case 21 ..< 26: return .title2
        case 19 ..< 21: return .title3
        case 17 ..< 19: return .body
        case 16 ..< 17: return .callout
        case 14 ..< 16: return .subheadline
        case 13 ..< 14: return .footnote
        case 12 ..< 13: return .caption
        default: return .caption2
        }
    }
}

/// A press that settles a little, for custom tappable surfaces.
struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .opacity(configuration.isPressed ? 0.85 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// The primary action: gold with dark text; a quiet surface while it can't be used.
struct GoldButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        GoldButtonBody(configuration: configuration)
    }

    private struct GoldButtonBody: View {
        let configuration: Configuration
        @Environment(\.isEnabled) private var enabled
        var body: some View {
            configuration.label
                .font(.spark(16, .semibold))
                .foregroundStyle(enabled ? Palette.onGold : Palette.muted)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(enabled ? Palette.gold : Palette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .scaleEffect(configuration.isPressed ? 0.98 : 1)
                .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
        }
    }
}

/// A secondary action on the raised surface with a hairline.
struct QuietButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.spark(16, .medium))
            .foregroundStyle(Palette.primary)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(Palette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .opacity(configuration.isPressed ? 0.85 : 1)
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Palette.hairline))
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
