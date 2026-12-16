import AppKit
import SwiftUI
import ServiceManagement

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSPopoverDelegate {
    private let store = TokenBoardStore()
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var dashboardController: DashboardWindowController!
    private var eventMonitor: Any?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Prevent duplicate instances: if another TokenBoard is running, activate it and exit
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: Bundle.main.bundleIdentifier ?? "com.tokenboard.desktop")
        if running.count > 1 {
            for app in running where app != NSRunningApplication.current {
                app.activate(options: [.activateAllWindows])
            }
            NSApp.terminate(nil)
            return
        }

        setupMainMenu()

        dashboardController = DashboardWindowController(baseURL: store.baseURL)
        dashboardController.onWindowClosed = { [weak self] in
            self?.store.scheduleDashboardServerIdleShutdown()
        }
        setupStatusBar()
        setupPopover()

        store.onStatusBarUpdate = { [weak self] tokenText, costText in
            self?.updateStatusDisplay(tokens: tokenText, cost: costText)
        }
        store.onDataSynced = { [weak self] in
            self?.dashboardController.notifyDataSynced()
        }
        store.start()

        let launchQuietly = CommandLine.arguments.contains("--background")
        if launchQuietly {
            NSApp.setActivationPolicy(.accessory)
        } else {
            openDashboard(hash: "overview")
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openDashboard(hash: nil)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let monitor = eventMonitor {
            NSEvent.removeMonitor(monitor)
            eventMonitor = nil
        }
        store.stop()
    }

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        guard let button = statusItem.button else { return }
        button.imagePosition = .imageOnly
        button.title = ""
        button.image = renderStatusBarImage(tokens: "…", cost: "$0.00")
        button.target = self
        button.action = #selector(statusItemClicked(_:))
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
    }

    private func updateStatusDisplay(tokens: String, cost: String) {
        guard let button = statusItem?.button else { return }
        button.image = renderStatusBarImage(tokens: tokens, cost: cost)
        button.toolTip = "TokenBoard Today · \(tokens) tokens · \(cost)"
    }

    /// Renders a crisp Retina template image containing:
    /// - Left: custom geometric "T" flanked by two rising accent bars (matching TokenBoard.app icon)
    /// - Right: stacked 2-line monospaced readout (top = Today's Tokens, bottom = Today's API Cost)
    private func renderStatusBarImage(tokens: String, cost: String) -> NSImage {
        let topAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .semibold),
            .foregroundColor: NSColor.black,
        ]
        let botAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .semibold),
            .foregroundColor: NSColor.black,
        ]

        let topStr = NSAttributedString(string: tokens, attributes: topAttrs)
        let botStr = NSAttributedString(string: cost, attributes: botAttrs)
        let textW = max(topStr.size().width, botStr.size().width)

        let iconAreaW: CGFloat = 16.0
        let gap: CGFloat = 4.5
        let rightPad: CGFloat = 1.5
        let totalW = ceil(iconAreaW + gap + textW + rightPad)
        let totalH: CGFloat = 24.0

        let img = NSImage(size: NSSize(width: totalW, height: totalH), flipped: false) { _ in
            guard let cg = NSGraphicsContext.current?.cgContext else { return false }
            cg.setAllowsAntialiasing(true)
            cg.setShouldAntialias(true)

            // Custom T + 2 side bars motif matching AppIcon.icns (vertically centered in 24pt menu bar)
            cg.setFillColor(NSColor.black.cgColor)
            let topBar = CGPath(roundedRect: CGRect(x: 1.0, y: 16.0, width: 14.0, height: 3.1), cornerWidth: 1.35, cornerHeight: 1.35, transform: nil)
            let stem = CGPath(roundedRect: CGRect(x: 6.4, y: 4.8, width: 3.2, height: 12.0), cornerWidth: 1.35, cornerHeight: 1.35, transform: nil)
            cg.addPath(topBar)
            cg.addPath(stem)
            cg.fillPath()

            // Left shorter accent bar
            cg.setFillColor(NSColor.black.withAlphaComponent(0.58).cgColor)
            let leftBar = CGPath(roundedRect: CGRect(x: 1.8, y: 4.8, width: 2.6, height: 5.7), cornerWidth: 1.05, cornerHeight: 1.05, transform: nil)
            cg.addPath(leftBar)
            cg.fillPath()

            // Right taller accent bar
            cg.setFillColor(NSColor.black.withAlphaComponent(0.78).cgColor)
            let rightBar = CGPath(roundedRect: CGRect(x: 11.6, y: 4.8, width: 2.6, height: 8.4), cornerWidth: 1.05, cornerHeight: 1.05, transform: nil)
            cg.addPath(rightBar)
            cg.fillPath()

            // Dual-line stacked text vertically centered in 24pt macOS menu bar
            let textX = iconAreaW + gap
            topStr.draw(at: NSPoint(x: textX, y: 10.35))
            botStr.draw(at: NSPoint(x: textX, y: 0.3))
            return true
        }
        img.isTemplate = true
        return img
    }

    private func setupPopover() {
        popover = NSPopover()
        popover.contentSize = NSSize(width: 360, height: 620)
        popover.behavior = .transient
        popover.animates = true
        popover.delegate = self
    }

    private func ensurePopoverContent() {
        guard popover.contentViewController == nil else { return }
        let contentView = MenuBarPopoverView(
            store: store,
            onOpenDashboard: { [weak self] in
                self?.closePopover()
                self?.openDashboard(hash: "overview")
            },
            onOpenSessions: { [weak self] in
                self?.closePopover()
                self?.openDashboard(hash: "sessions")
            },
            onOpenSession: { [weak self] sessionId in
                self?.closePopover()
                self?.openDashboard(hash: nil, sessionId: sessionId)
            },
            onQuit: {
                NSApp.terminate(nil)
            }
        )
        popover.contentViewController = NSHostingController(rootView: contentView)
    }

    @objc private func statusItemClicked(_ sender: Any?) {
        guard let event = NSApp.currentEvent else {
            togglePopover()
            return
        }
        if event.type == .rightMouseUp || event.modifierFlags.contains(.control) {
            showContextMenu()
        } else {
            togglePopover()
        }
    }

    private func togglePopover() {
        if popover.isShown {
            closePopover()
        } else if let button = statusItem.button {
            ensurePopoverContent()
            Task { @MainActor in
                await store.refreshMenubar()
            }
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            popover.contentViewController?.view.window?.makeKey()
            startClickOutsideMonitor()
        }
    }

    private func closePopover() {
        popover.performClose(nil)
        stopClickOutsideMonitor()
    }

    func popoverDidClose(_ notification: Notification) {
        stopClickOutsideMonitor()
        // Lazily release SwiftUI hosting controller while closed (selectedPeriod & selectedMetric persist on store!)
        popover.contentViewController = nil
    }

    private func startClickOutsideMonitor() {
        stopClickOutsideMonitor()
        eventMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            if self?.popover.isShown == true {
                self?.closePopover()
            }
        }
    }

    private func stopClickOutsideMonitor() {
        if let monitor = eventMonitor {
            NSEvent.removeMonitor(monitor)
            eventMonitor = nil
        }
    }

    private func showContextMenu() {
        closePopover()
        let menu = NSMenu()
        menu.addItem(withTitle: "Open Dashboard", action: #selector(menuOpenDashboard), keyEquivalent: "o")
        menu.addItem(withTitle: "Open Sessions", action: #selector(menuOpenSessions), keyEquivalent: "")
        menu.addItem(withTitle: "Sync Now", action: #selector(menuSyncNow), keyEquivalent: "r")
        menu.addItem(.separator())
        let loginItem = NSMenuItem(title: "Launch at Login", action: #selector(menuToggleLogin), keyEquivalent: "")
        loginItem.state = (SMAppService.mainApp.status == .enabled) ? .on : .off
        menu.addItem(loginItem)
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit TokenBoard", action: #selector(menuQuit), keyEquivalent: "q")
        for item in menu.items { item.target = self }
        statusItem.menu = menu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
    }

    private func openDashboard(hash: String?, sessionId: String? = nil) {
        store.cancelDashboardServerIdleShutdown()
        Task { @MainActor in
            let ready = await store.ensureServerRunning()
            if ready {
                dashboardController.show(hash: hash, sessionId: sessionId)
            } else {
                let alert = NSAlert()
                alert.alertStyle = .warning
                alert.messageText = "TokenBoard Server Unavailable"
                alert.informativeText = store.lastError ?? "Failed to start local TokenBoard server. Check ~/Library/Logs/TokenBoard/server.log."
                alert.runModal()
            }
        }
    }

    @objc private func menuOpenDashboard() { openDashboard(hash: "overview") }
    @objc private func menuOpenSessions() { openDashboard(hash: "sessions") }
    @objc private func menuSyncNow() { Task { await store.triggerSyncNow() } }
    @objc private func menuReload() { dashboardController.reload() }
    @objc private func menuQuit() { NSApp.terminate(nil) }

    @objc private func menuToggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
            } else {
                try SMAppService.mainApp.register()
            }
        } catch {}
    }

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // App Menu
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "TokenBoard")
        appMenu.addItem(withTitle: "About TokenBoard", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide TokenBoard", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit TokenBoard", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        // Edit Menu (enables Cmd+C/V/X/A inside WKWebView inputs)
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        // View Menu
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        let reloadItem = NSMenuItem(title: "Reload Dashboard", action: #selector(menuReload), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        // Window Menu
        let winItem = NSMenuItem()
        let winMenu = NSMenu(title: "Window")
        winMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winItem.submenu = winMenu
        mainMenu.addItem(winItem)

        NSApp.mainMenu = mainMenu
    }
}
