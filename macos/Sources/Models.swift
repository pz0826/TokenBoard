import Foundation

struct MenubarPayload: Decodable, Sendable {
    let todayDate: String
    let today: PeriodStats
    let week: PeriodStats
    let month: PeriodStats
    let hourlyToday: [HourPoint]?
    let daily7: [DayPoint]
    let daily30: [DayPoint]?
    let devicesStatus: [DeviceSyncStatus]
    let hubOk: Bool?
    let quotas: [QuotaProvider]?
    let lastSyncAt: Double?
}

struct QuotaWindow: Decodable, Identifiable, Sendable {
    var id: String { bucketId ?? label }
    let bucketId: String?
    let label: String
    let usedPct: Double
    let remainingPct: Double
    let resetsAtMs: Double?
}

struct QuotaProvider: Decodable, Identifiable, Sendable {
    var id: String { provider }
    let provider: String
    let label: String
    let status: String
    let planLabel: String?
    let windows: [QuotaWindow]
    let creditsBalance: Double?
    let observedAtMs: Double?
}

struct PeriodStats: Decodable, Sendable {
    let start: String
    let end: String
    let tokens: Double
    let inputTokens: Double
    let cacheRead: Double
    let outputTokens: Double
    let costUsd: Double
    let cacheHitPct: Double
    let cacheSavedUsd: Double
    let calls: Int
    let sessions: Int
    let activeDays: Int
    let tools: [ToolStat]
    let devices: [DeviceStat]
    let models: [ModelStat]
    let sessionsByTokens: [SessionStat]?
    let sessionsByCost: [SessionStat]?
}

struct ToolStat: Decodable, Identifiable, Sendable {
    let id: String
    let label: String
    let calls: Int
    let tokens: Double
    let costUsd: Double
    let shareTokensPct: Double
    let shareCostPct: Double
}

struct DeviceStat: Decodable, Identifiable, Sendable {
    var id: String { device }
    let device: String
    let calls: Int
    let tokens: Double
    let costUsd: Double
    let shareTokensPct: Double
    let shareCostPct: Double
}

struct ModelStat: Decodable, Identifiable, Sendable {
    var id: String { model }
    let model: String
    let calls: Int
    let tokens: Double
    let costUsd: Double
    let shareTokensPct: Double
    let shareCostPct: Double?
}

struct SessionStat: Decodable, Identifiable, Sendable {
    var id: String { sessionId }
    let sessionId: String
    let title: String
    let device: String
    let tool: String
    let toolLabel: String
    let project: String
    let calls: Int
    let tokens: Double
    let costUsd: Double
    let shareTokensPct: Double
    let shareCostPct: Double
}

struct HourPoint: Decodable, Identifiable, Sendable {
    var id: Int { hour }
    let hour: Int
    let label: String
    let shortLabel: String
    let tokens: Double
    let costUsd: Double
    let calls: Int
    let isCurrent: Bool
}

struct DayPoint: Decodable, Identifiable, Sendable {
    var id: String { date }
    let date: String
    let label: String
    let shortDate: String
    let tokens: Double
    let costUsd: Double
    let calls: Int
}

struct DeviceSyncStatus: Decodable, Identifiable, Sendable {
    var id: String { name }
    let name: String
    let ok: Bool
    let scannedFiles: Int
}

enum PopoverPeriod: String, CaseIterable, Identifiable {
    case today = "Today"
    case week = "7D"
    case month = "30D"
    var id: String { rawValue }
}

enum PopoverMetric: String, CaseIterable, Identifiable {
    case tokens = "Tokens"
    case cost = "Cost"
    var id: String { rawValue }
}

@MainActor
enum Formatters {
    private static let usdDecimalFormatter: NumberFormatter = {
        let nf = NumberFormatter()
        nf.numberStyle = .decimal
        nf.minimumFractionDigits = 2
        nf.maximumFractionDigits = 2
        return nf
    }()

    private static let intDecimalFormatter: NumberFormatter = {
        let nf = NumberFormatter()
        nf.numberStyle = .decimal
        return nf
    }()

    private static let clockFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "HH:mm"
        return df
    }()

    static func tokens(_ n: Double) -> String {
        guard n.isFinite, n > 0 else { return "0" }
        if n >= 1e9 { return String(format: "%.2fB", n / 1e9) }
        if n >= 1e6 { return String(format: n >= 100e6 ? "%.1fM" : "%.2fM", n / 1e6) }
        if n >= 1e3 { return String(format: n >= 100e3 ? "%.0fK" : "%.1fK", n / 1e3) }
        return String(format: "%.0f", n)
    }

    static func compactTokens(_ n: Double) -> String {
        guard n.isFinite, n > 0 else { return "0" }
        if n >= 1e9 { return String(format: "%.1fB", n / 1e9) }
        if n >= 1e6 { return String(format: n >= 100e6 ? "%.0fM" : "%.1fM", n / 1e6) }
        if n >= 1e3 { return String(format: "%.0fK", n / 1e3) }
        return String(format: "%.0f", n)
    }

    static func usd(_ n: Double) -> String {
        guard n.isFinite, n > 0 else { return "$0.00" }
        if n >= 1000 {
            return "$" + (usdDecimalFormatter.string(from: NSNumber(value: n)) ?? String(format: "%.2f", n))
        }
        if n >= 1 { return String(format: "$%.2f", n) }
        if n >= 0.01 { return String(format: "$%.3f", n) }
        return String(format: "$%.4f", n)
    }

    static func compactUsd(_ n: Double) -> String {
        guard n.isFinite, n > 0 else { return "$0.00" }
        if n >= 1000 { return String(format: "$%.1fk", n / 1000) }
        if n >= 100 { return String(format: "$%.1f", n) }
        return String(format: "$%.2f", n)
    }

    static func int(_ n: Int) -> String {
        intDecimalFormatter.string(from: NSNumber(value: n)) ?? "\(n)"
    }

    static func syncClock(_ ms: Double?) -> String {
        guard let ms = ms, ms > 0 else { return "—" }
        let dt = Date(timeIntervalSince1970: ms / 1000.0)
        return clockFormatter.string(from: dt)
    }

    static func resetCountdown(_ ms: Double?) -> String {
        guard let ms = ms, ms > 0 else { return "" }
        let diff = Int((ms / 1000.0) - Date().timeIntervalSince1970)
        if diff <= 0 { return "Resetting" }
        let days = diff / 86400
        let hours = (diff % 86400) / 3600
        let mins = (diff % 3600) / 60
        if days > 0 { return "\(days)d \(hours)h" }
        if hours > 0 { return "\(hours)h \(mins)m" }
        return "\(max(1, mins))m"
    }
}
