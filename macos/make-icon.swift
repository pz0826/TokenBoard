import AppKit
import Foundation

// Renders a crisp macOS squircle app icon for TokenBoard at 1024x1024 PNG
let outPath = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "AppIcon-1024.png"
let size: CGFloat = 1024

let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: Int(size),
    pixelsHigh: Int(size),
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
)!

NSGraphicsContext.saveGraphicsState()
let ctx = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.current = ctx
let cg = ctx.cgContext
cg.setAllowsAntialiasing(true)
cg.setShouldAntialias(true)

// macOS icon safe inset (~100px margin on 1024 canvas for authentic Apple dock sizing)
let inset: CGFloat = 100
let rect = CGRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
let radius: CGFloat = 188
let squircle = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)

// Subtle drop shadow
cg.saveGState()
cg.setShadow(offset: CGSize(width: 0, height: -18), blur: 36, color: NSColor(white: 0, alpha: 0.35).cgColor)
cg.addPath(squircle)
cg.setFillColor(NSColor(calibratedRed: 0.28, green: 0.27, blue: 0.85, alpha: 1).cgColor)
cg.fillPath()
cg.restoreGState()

// Rich indigo-to-cobalt gradient inside squircle
cg.saveGState()
cg.addPath(squircle)
cg.clip()

let cs = CGColorSpaceCreateDeviceRGB()
let gradColors = [
    NSColor(calibratedRed: 0.43, green: 0.42, blue: 0.98, alpha: 1.0).cgColor, // #6e6bfa
    NSColor(calibratedRed: 0.31, green: 0.27, blue: 0.90, alpha: 1.0).cgColor, // #4f46e5
    NSColor(calibratedRed: 0.19, green: 0.18, blue: 0.58, alpha: 1.0).cgColor, // #312e94
] as CFArray
let gradient = CGGradient(colorsSpace: cs, colors: gradColors, locations: [0.0, 0.55, 1.0])!
cg.drawLinearGradient(
    gradient,
    start: CGPoint(x: rect.minX, y: rect.maxY),
    end: CGPoint(x: rect.maxX, y: rect.minY),
    options: []
)

// Subtle radial glow top-left
let glowColors = [
    NSColor(calibratedRed: 0.72, green: 0.78, blue: 1.0, alpha: 0.26).cgColor,
    NSColor(calibratedRed: 0.72, green: 0.78, blue: 1.0, alpha: 0.0).cgColor,
] as CFArray
let glow = CGGradient(colorsSpace: cs, colors: glowColors, locations: [0.0, 1.0])!
cg.drawRadialGradient(
    glow,
    startCenter: CGPoint(x: rect.minX + 180, y: rect.maxY - 120),
    startRadius: 0,
    endCenter: CGPoint(x: rect.minX + 180, y: rect.maxY - 120),
    endRadius: 560,
    options: [.drawsBeforeStartLocation]
)

// Crisp geometric "T" + 3 minimal rising analytics bars below
// Top bar of T
let topBar = CGPath(roundedRect: CGRect(x: 280, y: 632, width: 464, height: 108), cornerWidth: 44, cornerHeight: 44, transform: nil)
// Vertical stem of T
let stem = CGPath(roundedRect: CGRect(x: 458, y: 274, width: 108, height: 400), cornerWidth: 44, cornerHeight: 44, transform: nil)

cg.setShadow(offset: CGSize(width: 0, height: -10), blur: 24, color: NSColor(white: 0, alpha: 0.25).cgColor)
cg.setFillColor(NSColor.white.cgColor)
cg.addPath(topBar)
cg.addPath(stem)
cg.fillPath()

// Subtle translucent side accent bars (minimalist data-dashboard motif)
cg.setShadow(offset: .zero, blur: 0, color: nil)
let leftBar = CGPath(roundedRect: CGRect(x: 312, y: 274, width: 82, height: 184), cornerWidth: 32, cornerHeight: 32, transform: nil)
let rightBar = CGPath(roundedRect: CGRect(x: 630, y: 274, width: 82, height: 268), cornerWidth: 32, cornerHeight: 32, transform: nil)
cg.setFillColor(NSColor(calibratedRed: 0.65, green: 0.88, blue: 1.0, alpha: 0.62).cgColor)
cg.addPath(leftBar)
cg.fillPath()
cg.setFillColor(NSColor(calibratedRed: 0.78, green: 0.85, blue: 1.0, alpha: 0.78).cgColor)
cg.addPath(rightBar)
cg.fillPath()

// Subtle inner rim highlight
cg.addPath(squircle)
cg.setStrokeColor(NSColor(white: 1.0, alpha: 0.20).cgColor)
cg.setLineWidth(6)
cg.strokePath()

cg.restoreGState()
NSGraphicsContext.restoreGraphicsState()

let png1024 = rep.representation(using: .png, properties: [:])!
let outURL = URL(fileURLWithPath: outPath)

if outPath.hasSuffix(".icns") {
    let baseImg = NSImage(size: NSSize(width: size, height: size))
    baseImg.addRepresentation(rep)

    func resizedPng(_ px: Int) -> Data {
        if px == Int(size) { return png1024 }
        let r = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: px,
            pixelsHigh: px,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        )!
        NSGraphicsContext.saveGraphicsState()
        let c = NSGraphicsContext(bitmapImageRep: r)!
        c.imageInterpolation = .high
        NSGraphicsContext.current = c
        baseImg.draw(in: NSRect(x: 0, y: 0, width: px, height: px), from: .zero, operation: .copy, fraction: 1.0)
        NSGraphicsContext.restoreGraphicsState()
        return r.representation(using: .png, properties: [:])!
    }

    let entries: [(String, Int)] = [
        ("icp4", 16),
        ("icp5", 32),
        ("ic11", 32),
        ("icp6", 64),
        ("ic12", 64),
        ("ic07", 128),
        ("ic13", 256),
        ("ic08", 256),
        ("ic14", 512),
        ("ic09", 512),
        ("ic10", 1024),
    ]

    var body = Data()
    for (tag, px) in entries {
        let png = resizedPng(px)
        body.append(contentsOf: tag.utf8)
        var chunkLen = UInt32(8 + png.count).bigEndian
        withUnsafeBytes(of: &chunkLen) { body.append(contentsOf: $0) }
        body.append(png)
    }

    var icns = Data()
    icns.append(contentsOf: "icns".utf8)
    var totalLen = UInt32(8 + body.count).bigEndian
    withUnsafeBytes(of: &totalLen) { icns.append(contentsOf: $0) }
    icns.append(body)
    try icns.write(to: outURL)
    print("Rendered ICNS -> \(outPath) (\(icns.count) bytes)")
} else {
    try png1024.write(to: outURL)
    print("Rendered icon -> \(outPath)")
}
