// Renders Spark's app icon: a low-poly gold four-point spark on warm black, cut
// into lit facets like Solla Code's bolt.
// Run: swift tools/make-icon.swift Spark/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png
import AppKit

struct P3 { var x, y, z: CGFloat }

func sub(_ a: P3, _ b: P3) -> P3 { P3(x: a.x - b.x, y: a.y - b.y, z: a.z - b.z) }
func cross(_ a: P3, _ b: P3) -> P3 { P3(x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x) }
func unit(_ a: P3) -> P3 {
    let l = (a.x * a.x + a.y * a.y + a.z * a.z).squareRoot()
    return P3(x: a.x / l, y: a.y / l, z: a.z / l)
}
func dot(_ a: P3, _ b: P3) -> CGFloat { a.x * b.x + a.y * b.y + a.z * b.z }

/// Solla Code's gold, from deep amber in shadow to pale gold in the light.
let ramp: [(CGFloat, CGFloat, CGFloat)] = [
    (0x9C, 0x50, 0x06), (0xC9, 0x74, 0x0C), (0xEE, 0xA5, 0x22), (0xF8, 0xC4, 0x45), (0xFD, 0xE6, 0x96),
]
func gold(_ t: CGFloat) -> CGColor {
    let t = min(max(t, 0), 1) * CGFloat(ramp.count - 1)
    let i = min(Int(t), ramp.count - 2)
    let f = t - CGFloat(i)
    let a = ramp[i], b = ramp[i + 1]
    return CGColor(
        srgbRed: (a.0 + (b.0 - a.0) * f) / 255,
        green: (a.1 + (b.1 - a.1) * f) / 255,
        blue: (a.2 + (b.2 - a.2) * f) / 255,
        alpha: 1
    )
}

let size: CGFloat = 1024
let output = CommandLine.arguments[1]
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size), pixelsHigh: Int(size), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
let ctx = NSGraphicsContext.current!.cgContext
ctx.setFillColor(CGColor(srgbRed: 0x16 / 255, green: 0x15 / 255, blue: 0x13 / 255, alpha: 1))
ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))

// The spark sits a little above center, like the eye expects. Each arm is a
// low pyramid: a raised spine from the center to the tip, with a ridge point
// along it, so every arm breaks into four facets that catch the light.
let c = CGPoint(x: size / 2, y: size / 2 + 16)
let r: CGFloat = 340
let waist: CGFloat = r * 0.21
let center = P3(x: c.x, y: c.y, z: 150)
// Light from the upper left and in front, as on Solla's bolt.
let light = unit(P3(x: -0.55, y: 0.6, z: 0.75))

var facets: [([P3], CGFloat)] = []
// Arms point up, right, down, left; a small skew keeps them from mirroring exactly.
let arms: [(dx: CGFloat, dy: CGFloat, length: CGFloat, ridge: CGFloat)] = [
    (0, 1, r, 0.42), (1, 0, r, 0.38), (0, -1, r, 0.45), (-1, 0, r, 0.4),
]
for arm in arms {
    let px = -arm.dy, py = arm.dx // perpendicular
    let tip = P3(x: c.x + arm.dx * arm.length, y: c.y + arm.dy * arm.length, z: 0)
    let left = P3(x: c.x + (arm.dx + px) * waist, y: c.y + (arm.dy + py) * waist, z: 0)
    let right = P3(x: c.x + (arm.dx - px) * waist, y: c.y + (arm.dy - py) * waist, z: 0)
    // The ridge leans a touch off the spine so the facets differ in size.
    let along = arm.length * arm.ridge
    let ridge = P3(x: c.x + arm.dx * along + px * 10, y: c.y + arm.dy * along + py * 10, z: 70)
    for tri in [[center, left, ridge], [left, tip, ridge], [center, ridge, right], [ridge, tip, right]] {
        var n = unit(cross(sub(tri[1], tri[0]), sub(tri[2], tri[0])))
        if n.z < 0 { n = P3(x: -n.x, y: -n.y, z: -n.z) }
        facets.append((tri, dot(n, light)))
    }
}

let shades = facets.map(\.1)
let lo = shades.min()!, hi = shades.max()!
for (tri, shade) in facets {
    let t = (shade - lo) / (hi - lo)
    let path = CGMutablePath()
    path.move(to: CGPoint(x: tri[0].x, y: tri[0].y))
    path.addLine(to: CGPoint(x: tri[1].x, y: tri[1].y))
    path.addLine(to: CGPoint(x: tri[2].x, y: tri[2].y))
    path.closeSubpath()
    // A soft gradient across each facet, lighter toward the upper left.
    ctx.saveGState()
    ctx.addPath(path)
    ctx.clip()
    let box = path.boundingBox
    let gradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: [gold(t + 0.08), gold(t - 0.08)] as CFArray, locations: [0, 1])!
    ctx.drawLinearGradient(gradient, start: CGPoint(x: box.minX, y: box.maxY), end: CGPoint(x: box.maxX, y: box.minY), options: [])
    ctx.restoreGState()
    // Fine pale seams between facets, like cut edges catching the light.
    ctx.addPath(path)
    ctx.setStrokeColor(CGColor(srgbRed: 1, green: 0.93, blue: 0.7, alpha: 0.35))
    ctx.setLineWidth(1.5)
    ctx.setLineJoin(.round)
    ctx.strokePath()
}

NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: output))
