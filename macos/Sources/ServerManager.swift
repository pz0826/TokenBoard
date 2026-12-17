import AppKit
import Combine
import Foundation

private final class WorkerResultBox: @unchecked Sendable {
    private let lock = NSLock()
    private var resumed = false
    private let cont: CheckedContinuation<(Int32, String), Never>

    init(_ cont: CheckedContinuation<(Int32, String), Never>) {
        self.cont = cont
    }

    func resolve(code: Int32, stderr: String) {
        lock.lock()
        let shouldResume = !resumed
        resumed = true
        lock.unlock()
        if shouldResume {
            cont.resume(returning: (code, stderr))
        }
    }
}

@MainActor
final class TokenBoardStore: ObservableObject {
    @Published var payload: MenubarPayload?
    @Published var serverReady: Bool = false
    @Published var syncing: Bool = false
    @Published var lastError: String?
    @Published var selectedPeriod: PopoverPeriod = .today
    @Published var selectedMetric: PopoverMetric = .tokens

    let port: Int = 4848
    var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }

    private var serverProcess: Process?
    private var ownsProcess: Bool = false
    private var logHandle: FileHandle?
    private var startupTask: Task<Void, Never>?
    private var idleShutdownTimer: Timer?

    private var syncWorkerProcess: Process?
    private var menubarPollTimer: DispatchSourceTimer?
    private var backgroundSyncTimer: DispatchSourceTimer?
    private var backgroundActivity: NSObjectProtocol?
    private var isPowerPaused: Bool = false
    private var powerStateEpoch: UInt64 = 0
    private var lastWakeSyncAt: Date = .distantPast
    private var lastCompletedSyncAt: Date = .distantPast

    private var workspaceObservers: [NSObjectProtocol] = []
    private var distributedObservers: [NSObjectProtocol] = []

    private var lastStatusTokens: String?
    private var lastStatusCost: String?
    private var lastSnapshotSignature: String?

    var onStatusBarUpdate: ((String, String) -> Void)?
    var onDataSynced: (() -> Void)?

    private static let localDateFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "yyyy-MM-dd"
        df.locale = Locale(identifier: "en_US_POSIX")
        return df
    }()

    private var appResourcesDir: String {
        if let resPath = Bundle.main.resourcePath {
            let bundled = resPath + "/app"
            if FileManager.default.fileExists(atPath: bundled + "/server/index.mjs") {
                return bundled
            }
        }
        if let configured = Bundle.main.object(forInfoDictionaryKey: "TokenBoardProjectDir") as? String,
           FileManager.default.fileExists(atPath: configured + "/server/index.mjs") {
            return configured
        }
        return NSHomeDirectory() + "/code/token-board"
    }

    private var dataDir: String {
        if let custom = ProcessInfo.processInfo.environment["TOKEN_BOARD_DATA_DIR"], !custom.isEmpty {
            return custom
        }
        return NSHomeDirectory() + "/Library/Application Support/TokenBoard"
    }

    private var dbPath: String {
        dataDir + "/token-board.sqlite"
    }

    private var idleShutdownDelaySeconds: TimeInterval {
        if let raw = ProcessInfo.processInfo.environment["TOKEN_BOARD_IDLE_SHUTDOWN_SEC"],
           let val = TimeInterval(raw), val >= 2 {
            return val
        }
        return 150.0 // 2.5 minutes grace period after Dashboard closes
    }

    private func resolveNodeBinary() -> String? {
        let fm = FileManager.default
        // 1. Prefer bundled standalone Node runtime inside TokenBoard.app/Contents/Resources/runtime/node
        if let resPath = Bundle.main.resourcePath {
            let bundledNode = resPath + "/runtime/node"
            if fm.isExecutableFile(atPath: bundledNode) {
                return bundledNode
            }
        }
        // 2. Fallback to system Node installs for unbundled local dev builds
        let candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/Applications/ChatGPT.app/Contents/Resources/node",
            NSHomeDirectory() + "/.volta/bin/node",
            NSHomeDirectory() + "/.asdf/shims/node",
        ]
        for c in candidates where fm.isExecutableFile(atPath: c) {
            return c
        }
        return nil
    }

    private func buildNodeEnvironment() -> [String: String] {
        var env = ProcessInfo.processInfo.environment
        // Strip ephemeral proxy/CA variables if launched from an automated CLI/agent session
        if env["ANTIGRAVITY_AGENT"] != nil {
            let ephemeralKeys = [
                "http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY",
                "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE",
                "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH", "AWS_CA_BUNDLE", "GIT_SSL_CAINFO",
                "PIP_CERT", "REQUESTS_CA_BUNDLE",
            ]
            for k in ephemeralKeys { env.removeValue(forKey: k) }
        }
        let extraPath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        env["PATH"] = extraPath + (env["PATH"].map { ":\($0)" } ?? "")
        env["PORT"] = "\(port)"
        env["HOST"] = "127.0.0.1"
        env["HOME"] = NSHomeDirectory()
        env["TOKEN_BOARD_DATA_DIR"] = dataDir
        env["TOKEN_BOARD_WEB_DIR"] = appResourcesDir + "/dist-web"
        return env
    }

    private func todayDateString() -> String {
        Self.localDateFormatter.string(from: Date())
    }

    // MARK: - Lifecycle & Timers

    func start() {
        setupPowerAndLockObservers()
        Task { @MainActor in
            // 1. Instant SQLite read (<1ms, zero Node process!)
            await refreshMenubarFromSQLite(allowRolloverWorker: true)
            // 2. Start 60s menubar reader + 5-min short-lived background sync worker
            startTimers()
            // 3. Kick off a gentle initial incremental sync shortly after boot
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            if !isPowerPaused {
                await triggerSyncNow()
            }
        }
    }

    func stop() {
        stopTimers()
        cancelDashboardServerIdleShutdown()
        removePowerAndLockObservers()

        if let worker = syncWorkerProcess, worker.isRunning {
            worker.terminate()
        }
        syncWorkerProcess = nil

        terminateDashboardServerSynchronously()
    }

    private func startTimers() {
        stopTimers()
        guard !isPowerPaused else { return }

        // Prevent macOS App Nap from suspending periodic 5-min sync timers while no window is visible
        // (still allows normal idle system sleep; released immediately on screen sleep/lock!)
        if backgroundActivity == nil {
            backgroundActivity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiatedAllowingIdleSystemSleep],
                reason: "Periodic TokenBoard 5-minute background sync and menu bar refresh"
            )
        }

        let poll = DispatchSource.makeTimerSource(queue: .main)
        poll.schedule(deadline: .now() + 60.0, repeating: 60.0, leeway: .seconds(5))
        poll.setEventHandler { [weak self] in
            Task { @MainActor in
                await self?.refreshMenubarFromSQLite(allowRolloverWorker: true)
            }
        }
        poll.resume()
        menubarPollTimer = poll

        let sync = DispatchSource.makeTimerSource(queue: .main)
        sync.schedule(deadline: .now() + 300.0, repeating: 300.0, leeway: .seconds(10))
        sync.setEventHandler { [weak self] in
            Task { @MainActor in
                await self?.triggerSyncNow()
            }
        }
        sync.resume()
        backgroundSyncTimer = sync
    }

    private func stopTimers() {
        menubarPollTimer?.cancel()
        menubarPollTimer = nil
        backgroundSyncTimer?.cancel()
        backgroundSyncTimer = nil
        if let act = backgroundActivity {
            ProcessInfo.processInfo.endActivity(act)
            backgroundActivity = nil
        }
    }

    private func ensureTimersAlive(triggerIfStale: Bool) {
        if isPowerPaused || menubarPollTimer == nil || backgroundSyncTimer == nil {
            isPowerPaused = false
            startTimers()
        }
        if triggerIfStale && !syncing && Date().timeIntervalSince(lastCompletedSyncAt) > 300.0 {
            Task { @MainActor in
                await self.triggerSyncNow()
            }
        }
    }

    // MARK: - macOS Sleep / Screen Lock Power Saving

    private func setupPowerAndLockObservers() {
        removePowerAndLockObservers()
        let ws = NSWorkspace.shared.notificationCenter

        let pauseNames: [Notification.Name] = [
            NSWorkspace.screensDidSleepNotification,
            NSWorkspace.willSleepNotification,
        ]
        for name in pauseNames {
            let obs = ws.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.handlePowerPause() }
            }
            workspaceObservers.append(obs)
        }

        let wakeNames: [Notification.Name] = [
            NSWorkspace.screensDidWakeNotification,
            NSWorkspace.didWakeNotification,
        ]
        for name in wakeNames {
            let obs = ws.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.handlePowerResume() }
            }
            workspaceObservers.append(obs)
        }

        let dnc = DistributedNotificationCenter.default()
        let lockObs = dnc.addObserver(
            forName: Notification.Name("com.apple.screenIsLocked"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handlePowerPause() }
        }
        let unlockObs = dnc.addObserver(
            forName: Notification.Name("com.apple.screenIsUnlocked"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handlePowerResume() }
        }
        distributedObservers.append(contentsOf: [lockObs, unlockObs])
    }

    private func removePowerAndLockObservers() {
        let ws = NSWorkspace.shared.notificationCenter
        for obs in workspaceObservers { ws.removeObserver(obs) }
        workspaceObservers.removeAll()

        let dnc = DistributedNotificationCenter.default()
        for obs in distributedObservers { dnc.removeObserver(obs) }
        distributedObservers.removeAll()
    }

    private func handlePowerPause() {
        isPowerPaused = true
        powerStateEpoch &+= 1
        stopTimers()
    }

    private func handlePowerResume() {
        let wasPaused = isPowerPaused
        isPowerPaused = false
        startTimers()
        Task { @MainActor in
            await refreshMenubarFromSQLite(allowRolloverWorker: true)
            // Debounce rapid screensDidWake + didWake + screenIsUnlocked bursts
            if wasPaused || Date().timeIntervalSince(lastWakeSyncAt) > 15 {
                lastWakeSyncAt = Date()
                await triggerSyncNow()
            }
        }
    }

    // MARK: - Direct SQLite Menubar Reader (Tier 2 — Zero Persistent Node!)

    func refreshMenubar() async {
        // User actively opened the menu bar, so screen is awake: self-heal any paused timers first
        ensureTimersAlive(triggerIfStale: false)
        let epoch = powerStateEpoch
        await refreshMenubarFromSQLite(allowRolloverWorker: true)
        // Preserve any screen-lock / sleep pause that occurred while awaiting SQLite/rollover
        guard powerStateEpoch == epoch, !isPowerPaused else { return }
        if !syncing && Date().timeIntervalSince(lastCompletedSyncAt) > 300.0 {
            Task { @MainActor in
                await self.triggerSyncNow()
            }
        }
    }

    private func refreshMenubarFromSQLite(allowRolloverWorker: Bool) async {
        let path = dbPath
        let snapshot = await Task.detached(priority: .utility) {
            SQLiteMenubarReader.readSnapshot(dbPath: path)
        }.value

        let today = todayDateString()
        if let snap = snapshot {
            if snap.generatedDate != today && allowRolloverWorker {
                // Midnight rollover before next 5-min sync: refresh snapshot in ~35ms via --menubar-only
                let ok = await runShortLivedWorker(arguments: ["--menubar-only"], timeoutSeconds: 15)
                if ok {
                    await refreshMenubarFromSQLite(allowRolloverWorker: false)
                    return
                }
            }
            applyMenubarPayload(snap.payload, dataRev: snap.dataRev ?? 0, generatedAt: snap.generatedAt ?? 0)
            return
        }

        // No snapshot yet (first boot): run sync worker once to create DB & snapshot
        if allowRolloverWorker {
            let ok = await runShortLivedWorker(arguments: ["--menubar-only"], timeoutSeconds: 15)
            if ok {
                await refreshMenubarFromSQLite(allowRolloverWorker: false)
                return
            }
        }

        // Fallback if Dashboard server happens to be running
        if serverReady {
            await refreshMenubarViaHttpFallback()
        }
    }

    private func applyMenubarPayload(_ decoded: MenubarPayload, dataRev: Int, generatedAt: Double = 0) {
        if let syncMs = decoded.lastSyncAt, syncMs > 0 {
            let syncDate = Date(timeIntervalSince1970: syncMs / 1000.0)
            if syncDate > lastCompletedSyncAt {
                lastCompletedSyncAt = syncDate
            }
        }
        let curHour = Calendar.current.component(.hour, from: Date())
        let sig = "\(decoded.todayDate):\(curHour):\(dataRev):\(decoded.lastSyncAt ?? 0):\(Int64(generatedAt))"
        if sig != lastSnapshotSignature || payload == nil {
            lastSnapshotSignature = sig
            payload = decoded
        }

        let tokenText = Formatters.compactTokens(decoded.today.tokens)
        let costText = Formatters.compactUsd(decoded.today.costUsd)
        if tokenText != lastStatusTokens || costText != lastStatusCost {
            lastStatusTokens = tokenText
            lastStatusCost = costText
            onStatusBarUpdate?(tokenText, costText)
        }
    }

    private func refreshMenubarViaHttpFallback() async {
        var req = URLRequest(url: baseURL.appendingPathComponent("api/menubar"))
        req.timeoutInterval = 5.0
        req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else { return }
            let decoded = try JSONDecoder().decode(MenubarPayload.self, from: data)
            applyMenubarPayload(decoded, dataRev: -1)
        } catch {}
    }

    // MARK: - Short-Lived Background Sync Worker (`server/sync-worker.mjs`)

    func triggerSyncNow() async {
        guard !syncing else { return }
        syncing = true
        defer { syncing = false }

        let ok = await runShortLivedWorker(arguments: [], timeoutSeconds: 60)
        if ok {
            lastError = nil
            lastCompletedSyncAt = Date()
            await refreshMenubarFromSQLite(allowRolloverWorker: false)
            onDataSynced?()
        }
    }

    private func appendWorkerLog(_ message: String) {
        let logDir = NSHomeDirectory() + "/Library/Logs/TokenBoard"
        let fm = FileManager.default
        try? fm.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        let logPath = logDir + "/worker.log"
        if let attrs = try? fm.attributesOfItem(atPath: logPath),
           let size = attrs[.size] as? NSNumber,
           size.int64Value > 2 * 1024 * 1024 {
            let oldPath = logDir + "/worker.log.old"
            try? fm.removeItem(atPath: oldPath)
            try? fm.moveItem(atPath: logPath, toPath: oldPath)
        }
        if !fm.fileExists(atPath: logPath) {
            fm.createFile(atPath: logPath, contents: nil)
        }
        guard let fh = FileHandle(forWritingAtPath: logPath) else { return }
        defer { try? fh.close() }
        let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(message)\n"
        if let data = line.data(using: .utf8) {
            _ = try? fh.seekToEnd()
            try? fh.write(contentsOf: data)
        }
    }

    private func runShortLivedWorker(arguments extraArgs: [String], timeoutSeconds: TimeInterval) async -> Bool {
        if let existing = syncWorkerProcess, existing.isRunning {
            return false
        }
        guard let nodeBin = resolveNodeBinary() else {
            lastError = "Node.js binary not found"
            return false
        }
        let workerScript = appResourcesDir + "/server/sync-worker.mjs"
        guard FileManager.default.fileExists(atPath: workerScript) else {
            lastError = "Missing server/sync-worker.mjs"
            return false
        }
        try? FileManager.default.createDirectory(atPath: dataDir, withIntermediateDirectories: true)

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        proc.arguments = [workerScript] + extraArgs
        proc.currentDirectoryURL = URL(fileURLWithPath: dataDir)
        proc.environment = buildNodeEnvironment()

        let errPipe = Pipe()
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = errPipe

        self.syncWorkerProcess = proc

        let (exitCode, stderrText): (Int32, String) = await withCheckedContinuation { cont in
            let box = WorkerResultBox(cont)
            let watchdog = DispatchWorkItem {
                if proc.isRunning {
                    proc.terminate()
                    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 2.0) {
                        if proc.isRunning {
                            kill(proc.processIdentifier, SIGKILL)
                        }
                    }
                }
                box.resolve(code: -1, stderr: "Sync worker timed out after \(Int(timeoutSeconds))s")
            }
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeoutSeconds, execute: watchdog)

            proc.terminationHandler = { finished in
                watchdog.cancel()
                let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
                let errStr = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                box.resolve(code: finished.terminationStatus, stderr: errStr)
            }

            do {
                try proc.run()
            } catch {
                watchdog.cancel()
                box.resolve(code: -1, stderr: error.localizedDescription)
            }
        }

        if self.syncWorkerProcess === proc {
            self.syncWorkerProcess = nil
        }

        if exitCode != 0 {
            if !stderrText.isEmpty {
                lastError = "Sync failed: \(stderrText)"
            } else {
                lastError = "Sync worker exited with code \(exitCode)"
            }
            appendWorkerLog("[sync-worker] \(lastError ?? "failed")")
            return false
        }
        return true
    }

    // MARK: - On-Demand Dashboard HTTP Server (starts on open, shuts down 2.5 min after close!)

    func isHealthy() async -> Bool {
        var req = URLRequest(url: baseURL.appendingPathComponent("api/health"))
        req.timeoutInterval = 1.5
        req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            if let http = resp as? HTTPURLResponse, http.statusCode == 200,
               let text = String(data: data, encoding: .utf8),
               text.contains("\"service\":\"tokenboard\"") {
                return true
            }
        } catch {}
        return false
    }

    func cancelDashboardServerIdleShutdown() {
        idleShutdownTimer?.invalidate()
        idleShutdownTimer = nil
    }

    func scheduleDashboardServerIdleShutdown() {
        cancelDashboardServerIdleShutdown()
        guard ownsProcess, serverProcess != nil else { return }
        let delay = idleShutdownDelaySeconds
        let timer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
            Task { @MainActor in
                await self?.stopDashboardServerGracefully()
            }
        }
        timer.tolerance = min(15.0, delay * 0.1)
        idleShutdownTimer = timer
    }

    func stopDashboardServerGracefully() async {
        cancelDashboardServerIdleShutdown()
        guard ownsProcess, let proc = serverProcess else { return }
        ownsProcess = false
        serverProcess = nil
        serverReady = false

        if proc.isRunning {
            proc.terminate()
            for _ in 0..<25 {
                if !proc.isRunning { break }
                try? await Task.sleep(nanoseconds: 80_000_000)
            }
            if proc.isRunning {
                kill(proc.processIdentifier, SIGKILL)
            }
        }
        try? logHandle?.close()
        logHandle = nil
    }

    private func terminateDashboardServerSynchronously() {
        guard ownsProcess, let proc = serverProcess else { return }
        if proc.isRunning {
            proc.terminate()
            let deadline = Date().addingTimeInterval(1.5)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if proc.isRunning {
                kill(proc.processIdentifier, SIGKILL)
            }
        }
        serverProcess = nil
        ownsProcess = false
        serverReady = false
        try? logHandle?.close()
        logHandle = nil
    }

    @discardableResult
    func ensureServerRunning() async -> Bool {
        cancelDashboardServerIdleShutdown()
        ensureTimersAlive(triggerIfStale: false)
        if let existing = startupTask {
            await existing.value
            return serverReady
        }
        let task = Task { @MainActor in
            await self.ensureServerRunningImpl()
        }
        startupTask = task
        await task.value
        startupTask = nil
        return serverReady
    }

    private func openRotatedLogHandle() -> FileHandle? {
        let logDir = NSHomeDirectory() + "/Library/Logs/TokenBoard"
        try? FileManager.default.createDirectory(atPath: logDir, withIntermediateDirectories: true)
        let logPath = logDir + "/server.log"
        let fm = FileManager.default
        if let attrs = try? fm.attributesOfItem(atPath: logPath),
           let size = attrs[.size] as? NSNumber,
           size.int64Value > 2 * 1024 * 1024 {
            let oldPath = logDir + "/server.log.old"
            try? fm.removeItem(atPath: oldPath)
            try? fm.moveItem(atPath: logPath, toPath: oldPath)
        }
        if !fm.fileExists(atPath: logPath) {
            fm.createFile(atPath: logPath, contents: nil)
        }
        let fh = FileHandle(forWritingAtPath: logPath)
        fh?.seekToEndOfFile()
        return fh
    }

    private func ensureServerRunningImpl() async {
        if await isHealthy() {
            serverReady = true
            lastError = nil
            return
        }

        if let existing = serverProcess, existing.isRunning {
            for _ in 0..<40 {
                try? await Task.sleep(nanoseconds: 150_000_000)
                if await isHealthy() {
                    serverReady = true
                    lastError = nil
                    return
                }
                if !existing.isRunning { break }
            }
            if existing.isRunning {
                lastError = "Server still initializing (check ~/Library/Logs/TokenBoard/server.log)"
                return
            }
        }

        guard let nodeBin = resolveNodeBinary() else {
            lastError = "Node.js binary not found"
            return
        }

        let serverScript = appResourcesDir + "/server/index.mjs"
        guard FileManager.default.fileExists(atPath: serverScript) else {
            lastError = "Missing server/index.mjs in \(appResourcesDir)"
            return
        }
        try? FileManager.default.createDirectory(atPath: dataDir, withIntermediateDirectories: true)

        try? logHandle?.close()
        let fh = openRotatedLogHandle()
        self.logHandle = fh

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        // Swift owns the 5-min sync schedule via short-lived sync-worker.mjs!
        proc.arguments = [serverScript, "--no-bg-sync"]
        proc.currentDirectoryURL = URL(fileURLWithPath: dataDir)
        proc.environment = buildNodeEnvironment()

        if let fh = fh {
            proc.standardOutput = fh
            proc.standardError = fh
        }

        proc.terminationHandler = { [weak self] terminated in
            Task { @MainActor in
                guard let self = self else { return }
                if self.serverProcess === terminated {
                    self.serverProcess = nil
                    self.ownsProcess = false
                    self.serverReady = false
                }
            }
        }

        do {
            try proc.run()
            self.serverProcess = proc
            self.ownsProcess = true
        } catch {
            lastError = "Failed to start server: \(error.localizedDescription)"
            return
        }

        // Wait up to 6s for /api/health (typically ready in <120ms now!)
        for _ in 0..<40 {
            try? await Task.sleep(nanoseconds: 150_000_000)
            if await isHealthy() {
                serverReady = true
                lastError = nil
                return
            }
            if !proc.isRunning { break }
        }
        lastError = "Server startup timed out (check ~/Library/Logs/TokenBoard/server.log)"
    }
}
