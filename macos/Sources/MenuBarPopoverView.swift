import SwiftUI
import AppKit
import ServiceManagement

struct VisualEffectBackdrop: NSViewRepresentable {
    var material: NSVisualEffectView.Material = .popover
    var blendingMode: NSVisualEffectView.BlendingMode = .behindWindow

    func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.material = material
        v.blendingMode = blendingMode
        v.state = .active
        v.isEmphasized = true
        return v
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        nsView.material = material
        nsView.blendingMode = blendingMode
    }
}

private func seriesTint(for key: String) -> Color {
    let k = key.lowercased()
    // Harmonic Spread Gemini ladder (Deep Sapphire -> Electric Royal Blue -> Vivid Cyan -> Ice Aqua)
    if k.contains("carbon") { return Color(red: 0.12, green: 0.23, blue: 0.54) } // #1e3a8a
    if k.contains("hydrogen") || k.contains("antigravity") || k.contains("macbook") {
        return Color(red: 0.15, green: 0.39, blue: 0.92) // #2563eb
    }
    if k.contains("neon") { return Color(red: 0.02, green: 0.71, blue: 0.83) } // #06b6d4
    if k.contains("flash") && k.contains("gemini") { return Color(red: 0.40, green: 0.91, blue: 0.98) } // #67e8f9

    // Harmonic Spread GPT ladder (Deep Imperial Violet -> Rich Magenta -> Bright Orchid -> Pink Lavender)
    if k.contains("6.3") { return Color(red: 0.36, green: 0.13, blue: 0.71) } // #5b21b6
    if k.contains("6.2") && k.contains("astra") { return Color(red: 0.64, green: 0.11, blue: 0.69) } // #a21caf
    if k.contains("codex") || k.contains("astra") { return Color(red: 0.49, green: 0.23, blue: 0.93) } // #7c3aed
    if k.contains("6.2") && k.contains("sol") { return Color(red: 0.75, green: 0.52, blue: 0.99) } // #c084fc
    if k.contains("sol") { return Color(red: 0.94, green: 0.67, blue: 0.99) } // #f0abfc

    // Claude / DeepSeek
    if k.contains("claude") { return Color(red: 0.98, green: 0.45, blue: 0.09) } // #f97316
    if k.contains("deepseek") || k.contains("dsh") { return Color(red: 0.06, green: 0.73, blue: 0.51) } // #10b981
    // Stable deterministic palette for arbitrary device/project keys
    let palette: [Color] = [
        Color(red: 0.98, green: 0.45, blue: 0.09), // #f97316
        Color(red: 0.39, green: 0.40, blue: 0.95), // #6366f1
        Color(red: 0.08, green: 0.72, blue: 0.65), // #14b8a6
        Color(red: 0.93, green: 0.28, blue: 0.60), // #ec4899
        Color(red: 0.92, green: 0.70, blue: 0.03), // #eab308
    ]
    let hash = k.unicodeScalars.reduce(0) { ($0 &* 31) &+ Int($1.value) }
    return palette[abs(hash) % palette.count]
}

private func quotaTint(remainingPct: Double) -> Color {
    if remainingPct >= 50 { return Color(red: 0.06, green: 0.73, blue: 0.51) } // Emerald
    if remainingPct >= 20 { return Color(red: 0.96, green: 0.62, blue: 0.04) } // Amber
    return Color(red: 0.94, green: 0.27, blue: 0.27) // Red
}

private struct FrostedCard<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            content()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(Color.primary.opacity(0.055))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.09), lineWidth: 0.75)
        )
    }
}

private struct ActivityBarItem: Identifiable {
    let id: String
    let displayLabel: String
    let tickLabel: String
    let tokens: Double
    let costUsd: Double
    let isHighlighted: Bool
    let isFuture: Bool
}

private struct DynamicActivityChartView: View {
    let payload: MenubarPayload
    let period: PopoverPeriod
    let metric: PopoverMetric
    @State private var hoveredId: String?

    private var headerTitle: String {
        "TIMELINE"
    }

    private var bars: [ActivityBarItem] {
        switch period {
        case .today:
            let hours = payload.hourlyToday ?? []
            let currentHour = hours.first(where: { $0.isCurrent })?.hour ?? Calendar.current.component(.hour, from: Date())
            return hours.map { h in
                ActivityBarItem(
                    id: "h:\(h.hour)",
                    displayLabel: h.shortLabel,
                    tickLabel: h.label,
                    tokens: h.tokens,
                    costUsd: h.costUsd,
                    isHighlighted: h.hour == currentHour,
                    isFuture: h.hour > currentHour
                )
            }
        case .week:
            return payload.daily7.map { d in
                ActivityBarItem(
                    id: "d7:\(d.date)",
                    displayLabel: d.shortDate,
                    tickLabel: d.label,
                    tokens: d.tokens,
                    costUsd: d.costUsd,
                    isHighlighted: d.date == payload.todayDate,
                    isFuture: false
                )
            }
        case .month:
            let days = payload.daily30 ?? payload.daily7
            return days.map { d in
                ActivityBarItem(
                    id: "d30:\(d.date)",
                    displayLabel: d.shortDate,
                    tickLabel: d.shortDate,
                    tokens: d.tokens,
                    costUsd: d.costUsd,
                    isHighlighted: d.date == payload.todayDate,
                    isFuture: false
                )
            }
        }
    }

    private func valueOf(_ item: ActivityBarItem) -> Double {
        metric == .tokens ? item.tokens : item.costUsd
    }

    private func activeItem(in items: [ActivityBarItem]) -> ActivityBarItem? {
        if let hid = hoveredId, let match = items.first(where: { $0.id == hid }) {
            return match
        }
        if let hl = items.first(where: { $0.isHighlighted }) {
            return hl
        }
        return items.last
    }

    var body: some View {
        let items = bars
        let maxVal = max(items.map(valueOf).max() ?? 1, 0.0001)
        let active = activeItem(in: items)
        let barSpacing: CGFloat = period == .week ? 7 : (period == .today ? 2.5 : 2.0)
        let cornerRadius: CGFloat = period == .week ? 4 : 2.5

        VStack(alignment: .leading, spacing: 7) {
            HStack {
                Text(headerTitle)
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .tracking(0.5)
                Spacer()
                if let item = active {
                    Text("\(item.displayLabel) · \(Formatters.tokens(item.tokens)) · \(Formatters.usd(item.costUsd))")
                        .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }

            HStack(alignment: .bottom, spacing: barSpacing) {
                ForEach(items) { item in
                    let val = valueOf(item)
                    let ratio = maxVal > 0 ? max(val > 0 ? 0.08 : 0.03, val / maxVal) : 0.03
                    let isHovered = hoveredId == item.id

                    VStack(spacing: period == .week ? 4 : 0) {
                        ZStack(alignment: .bottom) {
                            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                                .fill(Color.primary.opacity(item.isFuture ? 0.03 : 0.06))
                                .frame(height: 54)

                            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                                .fill(
                                    item.isHighlighted || isHovered
                                        ? Color(red: 0.39, green: 0.40, blue: 0.95)
                                        : Color(red: 0.23, green: 0.51, blue: 0.96).opacity(
                                            val > 0 ? 0.74 : (item.isFuture ? 0.06 : 0.14)
                                        )
                                )
                                .frame(height: max(3, CGFloat(ratio) * 54))
                        }
                        .frame(maxWidth: .infinity)

                        if period == .week {
                            Text(item.tickLabel)
                                .font(.system(size: 9.5, weight: item.isHighlighted ? .bold : .medium))
                                .foregroundStyle(item.isHighlighted ? .primary : .secondary)
                        }
                    }
                    .contentShape(Rectangle())
                    .onHover { inside in
                        hoveredId = inside ? item.id : (hoveredId == item.id ? nil : hoveredId)
                    }
                }
            }

            // Compact x-axis tick labels for Today (24h) and 30D
            if period == .today {
                HStack {
                    Text("00h")
                    Spacer()
                    Text("06h")
                    Spacer()
                    Text("12h")
                    Spacer()
                    Text("18h")
                    Spacer()
                    Text("23h")
                }
                .font(.system(size: 9, weight: .medium).monospacedDigit())
                .foregroundStyle(.tertiary)
            } else if period == .month, let first = items.first, items.count >= 2 {
                let mid = items[items.count / 2]
                HStack {
                    Text(first.tickLabel)
                    Spacer()
                    Text(mid.tickLabel)
                    Spacer()
                    Text("Today")
                        .fontWeight(.semibold)
                        .foregroundStyle(.secondary)
                }
                .font(.system(size: 9, weight: .medium).monospacedDigit())
                .foregroundStyle(.tertiary)
            }
        }
        .onChange(of: period) { _, _ in
            hoveredId = nil
        }
    }
}

private struct RatioRow: View {
    let label: String
    let primaryValue: String
    let secondaryValue: String
    let sharePct: Double
    let color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 3.5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Circle()
                    .fill(color)
                    .frame(width: 7, height: 7)
                Text(label)
                    .font(.system(size: 11.5, weight: .medium))
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 4)
                Text(primaryValue)
                    .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                Text(secondaryValue)
                    .font(.system(size: 10.5).monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.primary.opacity(0.08))
                    Capsule()
                        .fill(color.opacity(0.88))
                        .frame(width: max(3, geo.size.width * CGFloat(min(max(sharePct, 0), 100) / 100.0)))
                }
            }
            .frame(height: 4.5)
        }
    }
}

private struct SessionPreviewRow: View {
    let session: SessionStat
    let metric: PopoverMetric
    let color: Color
    let onTap: () -> Void
    @State private var hovered: Bool = false

    var body: some View {
        let primary = metric == .tokens ? Formatters.tokens(session.tokens) : Formatters.usd(session.costUsd)
        let secondary = metric == .tokens ? Formatters.usd(session.costUsd) : Formatters.tokens(session.tokens)
        let share = metric == .tokens ? session.shareTokensPct : session.shareCostPct

        Button(action: onTap) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Circle()
                        .fill(color)
                        .frame(width: 6.5, height: 6.5)
                    Text(session.title)
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                    Text(primary)
                        .font(.system(size: 11, weight: .semibold).monospacedDigit())
                    Image(systemName: "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(.tertiary)
                }

                HStack(spacing: 4) {
                    Text("\(session.toolLabel) · \(session.device) · \(Formatters.int(session.calls)) turns")
                        .font(.system(size: 9.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                    Text(secondary)
                        .font(.system(size: 9.5).monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                .padding(.leading, 12.5)

                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.primary.opacity(0.07))
                        Capsule()
                            .fill(color.opacity(0.82))
                            .frame(width: max(3, geo.size.width * CGFloat(min(max(share, 0), 100) / 100.0)))
                    }
                }
                .frame(height: 3.5)
                .padding(.leading, 12.5)
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(hovered ? Color.primary.opacity(0.075) : Color.clear)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { inside in
            hovered = inside
        }
    }
}

struct MenuBarPopoverView: View {
    @ObservedObject var store: TokenBoardStore
    let onOpenDashboard: () -> Void
    let onOpenSessions: () -> Void
    let onOpenSession: (String) -> Void
    let onQuit: () -> Void

    @State private var launchAtLogin: Bool = (SMAppService.mainApp.status == .enabled)

    private var period: PopoverPeriod { store.selectedPeriod }
    private var metric: PopoverMetric { store.selectedMetric }

    private var stats: PeriodStats? {
        guard let p = store.payload else { return nil }
        switch period {
        case .today: return p.today
        case .week: return p.week
        case .month: return p.month
        }
    }

    var body: some View {
        ZStack {
            VisualEffectBackdrop(material: .popover, blendingMode: .behindWindow)
                .ignoresSafeArea()

            VStack(spacing: 0) {
                // Header (Gradient TokenBoard wordmark without box icon)
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("TokenBoard")
                            .font(.system(size: 15.5, weight: .heavy))
                            .foregroundStyle(
                                LinearGradient(
                                    colors: [
                                        Color(red: 0.22, green: 0.74, blue: 0.97),
                                        Color(red: 0.39, green: 0.40, blue: 0.95),
                                        Color(red: 0.66, green: 0.33, blue: 0.97),
                                        Color(red: 0.96, green: 0.45, blue: 0.71),
                                    ],
                                    startPoint: .leading,
                                    endPoint: .trailing
                                )
                            )
                        if let p = store.payload {
                            HStack(spacing: 6) {
                                ForEach(p.devicesStatus) { dev in
                                    HStack(spacing: 3) {
                                        Circle()
                                            .fill(dev.ok ? Color.green : Color.red)
                                            .frame(width: 5.5, height: 5.5)
                                        Text(dev.name)
                                            .font(.system(size: 9.5))
                                            .foregroundStyle(.secondary)
                                    }
                                }
                                Text("· \(Formatters.syncClock(p.lastSyncAt))")
                                    .font(.system(size: 9.5).monospacedDigit())
                                    .foregroundStyle(.tertiary)
                            }
                        }
                    }

                    Spacer()

                    Button {
                        Task { await store.triggerSyncNow() }
                    } label: {
                        Image(systemName: store.syncing ? "arrow.triangle.2.circlepath.circle.fill" : "arrow.clockwise")
                            .font(.system(size: 12, weight: .medium))
                            .frame(width: 24, height: 24)
                    }
                    .buttonStyle(.plain)
                    .help("Incremental sync local & Tailscale Hub")
                    .disabled(store.syncing)
                }
                .padding(.horizontal, 14)
                .padding(.top, 12)
                .padding(.bottom, 8)

                // Segmented controls: Period + Metric
                HStack(spacing: 8) {
                    HStack(spacing: 2) {
                        ForEach(PopoverPeriod.allCases) { p in
                            Button {
                                store.selectedPeriod = p
                            } label: {
                                Text(p.rawValue)
                                    .font(.system(size: 11, weight: period == p ? .semibold : .medium))
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 4)
                                    .background(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .fill(period == p ? Color.primary.opacity(0.13) : Color.clear)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(2)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Color.primary.opacity(0.05))
                    )

                    Spacer()

                    HStack(spacing: 2) {
                        ForEach(PopoverMetric.allCases) { m in
                            Button {
                                store.selectedMetric = m
                            } label: {
                                Text(m.rawValue)
                                    .font(.system(size: 11, weight: metric == m ? .semibold : .medium))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .fill(metric == m ? Color.primary.opacity(0.13) : Color.clear)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(2)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(Color.primary.opacity(0.05))
                    )
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 10)

                // Scrollable vertical cards
                ScrollView(.vertical, showsIndicators: false) {
                    VStack(spacing: 9) {
                        if let err = store.lastError {
                            FrostedCard {
                                HStack(spacing: 6) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(.orange)
                                    Text(err)
                                        .font(.system(size: 10.5))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                            }
                        }

                        if let s = stats, let p = store.payload {
                            // Hero summary card
                            FrostedCard {
                                HStack(alignment: .firstTextBaseline) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(metric == .tokens ? "TOTAL TOKENS" : "API EQUIVALENT")
                                            .font(.system(size: 9.5, weight: .semibold))
                                            .foregroundStyle(.secondary)
                                            .tracking(0.5)
                                        Text(metric == .tokens ? Formatters.tokens(s.tokens) : Formatters.usd(s.costUsd))
                                            .font(.system(size: 26, weight: .bold, design: .rounded).monospacedDigit())
                                    }
                                    Spacer()
                                    VStack(alignment: .trailing, spacing: 3) {
                                        Text(metric == .tokens ? Formatters.usd(s.costUsd) : Formatters.tokens(s.tokens))
                                            .font(.system(size: 14, weight: .semibold).monospacedDigit())
                                        Text(String(format: "Cache %.1f%%", s.cacheHitPct))
                                            .font(.system(size: 10, weight: .medium).monospacedDigit())
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(Capsule().fill(Color(red: 0.06, green: 0.73, blue: 0.51).opacity(0.16)))
                                            .foregroundColor(Color(red: 0.20, green: 0.83, blue: 0.60))
                                    }
                                }

                                Text("in \(Formatters.tokens(s.inputTokens)) (\(Formatters.tokens(s.cacheRead)) cached) · out \(Formatters.tokens(s.outputTokens))")
                                    .font(.system(size: 10.5).monospacedDigit())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)

                                HStack(spacing: 10) {
                                    Text("\(Formatters.int(s.calls)) calls · \(Formatters.int(s.sessions)) sessions")
                                    Spacer()
                                    Text("Saved \(Formatters.usd(s.cacheSavedUsd))")
                                }
                                .font(.system(size: 10).monospacedDigit())
                                .foregroundStyle(.tertiary)
                            }

                            // Plan Remaining Quota & Reset Timers (Codex local logs + official agy CLI)
                            let activeQuotas = (p.quotas ?? []).filter { $0.status == "connected" && !$0.windows.isEmpty }
                            if !activeQuotas.isEmpty {
                                FrostedCard {
                                    Text("PLAN QUOTA")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(.secondary)
                                        .tracking(0.5)

                                    ForEach(activeQuotas) { q in
                                        VStack(alignment: .leading, spacing: 5) {
                                            HStack(spacing: 5) {
                                                Text(q.label)
                                                    .font(.system(size: 11.5, weight: .semibold))
                                                if let plan = q.planLabel, !plan.isEmpty {
                                                    Text(plan)
                                                        .font(.system(size: 9.5, weight: .medium))
                                                        .padding(.horizontal, 5.5)
                                                        .padding(.vertical, 1.5)
                                                        .background(Capsule().fill(Color.primary.opacity(0.08)))
                                                        .foregroundStyle(.secondary)
                                                }
                                                Spacer()
                                                if let cred = q.creditsBalance, cred > 0 {
                                                    Text("\(Formatters.int(Int(cred.rounded()))) cr")
                                                        .font(.system(size: 10, weight: .medium).monospacedDigit())
                                                        .foregroundStyle(.secondary)
                                                }
                                            }

                                            ForEach(q.windows.prefix(3)) { w in
                                                let col = quotaTint(remainingPct: w.remainingPct)
                                                let cd = Formatters.resetCountdown(w.resetsAtMs)
                                                VStack(alignment: .leading, spacing: 3) {
                                                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                                                        Text(w.label)
                                                            .font(.system(size: 10.5))
                                                            .foregroundStyle(.secondary)
                                                        Spacer()
                                                        Text(String(format: "%.0f%% left", w.remainingPct))
                                                            .font(.system(size: 11, weight: .semibold).monospacedDigit())
                                                            .foregroundColor(col)
                                                        if !cd.isEmpty {
                                                            Text("· \(cd)")
                                                                .font(.system(size: 10).monospacedDigit())
                                                                .foregroundStyle(.tertiary)
                                                        }
                                                    }
                                                    GeometryReader { geo in
                                                        ZStack(alignment: .leading) {
                                                            Capsule().fill(Color.primary.opacity(0.08))
                                                            if w.remainingPct > 0 {
                                                                Capsule()
                                                                    .fill(col.opacity(0.9))
                                                                    .frame(width: max(3, geo.size.width * CGFloat(min(w.remainingPct, 100) / 100.0)))
                                                            }
                                                        }
                                                    }
                                                    .frame(height: 4.5)
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            // Dynamic Activity Bar Chart (Today hourly / 7D daily / 30D daily)
                            FrostedCard {
                                DynamicActivityChartView(payload: p, period: period, metric: metric)
                            }

                            // By Tool (dynamically sorted by active metric)
                            let sortedTools = s.tools.sorted {
                                metric == .tokens ? $0.tokens > $1.tokens : $0.costUsd > $1.costUsd
                            }
                            if !sortedTools.isEmpty {
                                FrostedCard {
                                    Text("BY TOOL")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(.secondary)
                                        .tracking(0.5)
                                    ForEach(sortedTools) { t in
                                        RatioRow(
                                            label: t.label,
                                            primaryValue: metric == .tokens ? Formatters.tokens(t.tokens) : Formatters.usd(t.costUsd),
                                            secondaryValue: metric == .tokens ? Formatters.usd(t.costUsd) : Formatters.tokens(t.tokens),
                                            sharePct: metric == .tokens ? t.shareTokensPct : t.shareCostPct,
                                            color: seriesTint(for: t.id)
                                        )
                                    }
                                }
                            }

                            // By Device (dynamically sorted by active metric)
                            let sortedDevices = s.devices.sorted {
                                metric == .tokens ? $0.tokens > $1.tokens : $0.costUsd > $1.costUsd
                            }
                            if !sortedDevices.isEmpty {
                                FrostedCard {
                                    Text("BY DEVICE")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(.secondary)
                                        .tracking(0.5)
                                    ForEach(sortedDevices) { d in
                                        RatioRow(
                                            label: d.device,
                                            primaryValue: metric == .tokens ? Formatters.tokens(d.tokens) : Formatters.usd(d.costUsd),
                                            secondaryValue: metric == .tokens ? Formatters.usd(d.costUsd) : Formatters.tokens(d.tokens),
                                            sharePct: metric == .tokens ? d.shareTokensPct : d.shareCostPct,
                                            color: seriesTint(for: d.device)
                                        )
                                    }
                                }
                            }

                            // Top Models (sorted strictly by active metric + accurate share bar!)
                            let sortedModels = s.models.sorted {
                                metric == .tokens ? $0.tokens > $1.tokens : $0.costUsd > $1.costUsd
                            }
                            if !sortedModels.isEmpty {
                                FrostedCard {
                                    Text("TOP MODELS")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(.secondary)
                                        .tracking(0.5)
                                    ForEach(sortedModels.prefix(4)) { m in
                                        RatioRow(
                                            label: m.model,
                                            primaryValue: metric == .tokens ? Formatters.tokens(m.tokens) : Formatters.usd(m.costUsd),
                                            secondaryValue: metric == .tokens ? Formatters.usd(m.costUsd) : Formatters.tokens(m.tokens),
                                            sharePct: metric == .tokens ? m.shareTokensPct : (m.shareCostPct ?? m.shareTokensPct),
                                            color: seriesTint(for: m.model)
                                        )
                                    }
                                }
                            }

                            // Top 5 Sessions (inline preview; clicking opens Turn-by-Turn Detail in Dashboard)
                            let topSessions = (metric == .tokens ? s.sessionsByTokens : s.sessionsByCost) ?? []
                            if !topSessions.isEmpty {
                                FrostedCard {
                                    HStack {
                                        Text("TOP SESSIONS")
                                            .font(.system(size: 10, weight: .semibold))
                                            .foregroundStyle(.secondary)
                                            .tracking(0.5)
                                        Spacer()
                                        Button(action: onOpenSessions) {
                                            Text("View all →")
                                                .font(.system(size: 10, weight: .medium))
                                                .foregroundStyle(.secondary)
                                        }
                                        .buttonStyle(.plain)
                                    }

                                    VStack(spacing: 2) {
                                        ForEach(topSessions.prefix(5)) { sess in
                                            SessionPreviewRow(
                                                session: sess,
                                                metric: metric,
                                                color: seriesTint(for: sess.tool),
                                                onTap: { onOpenSession(sess.sessionId) }
                                            )
                                        }
                                    }
                                    .padding(.horizontal, -4)
                                }
                            }
                        } else if store.lastError == nil {
                            FrostedCard {
                                HStack(spacing: 8) {
                                    ProgressView().controlSize(.small)
                                    Text("Loading TokenBoard data…")
                                        .font(.system(size: 12))
                                        .foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.bottom, 10)
                }

                Divider().opacity(0.45)

                // Footer: full-width Open Dashboard CTA + Launch at login / Quit
                VStack(spacing: 8) {
                    Button(action: onOpenDashboard) {
                        HStack(spacing: 6) {
                            Image(systemName: "macwindow")
                                .font(.system(size: 12, weight: .semibold))
                            Text("Open Dashboard")
                                .font(.system(size: 12.5, weight: .semibold))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 7.5)
                        .background(
                            RoundedRectangle(cornerRadius: 8.5, style: .continuous)
                                .fill(Color(red: 0.39, green: 0.40, blue: 0.95))
                        )
                        .foregroundColor(.white)
                    }
                    .buttonStyle(.plain)

                    HStack {
                        Toggle(isOn: Binding(
                            get: { launchAtLogin },
                            set: { newVal in
                                do {
                                    if newVal {
                                        try SMAppService.mainApp.register()
                                    } else {
                                        try SMAppService.mainApp.unregister()
                                    }
                                    launchAtLogin = (SMAppService.mainApp.status == .enabled)
                                } catch {
                                    launchAtLogin = (SMAppService.mainApp.status == .enabled)
                                }
                            }
                        )) {
                            Text("Launch at login")
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        }
                        .toggleStyle(.checkbox)

                        Spacer()

                        Button(action: onQuit) {
                            Text("Quit")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
        }
        .frame(width: 360, height: 620)
    }
}
