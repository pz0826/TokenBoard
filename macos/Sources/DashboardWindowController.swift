import AppKit
import WebKit

private final class WeakScriptBridge: NSObject, WKScriptMessageHandler {
    weak var owner: DashboardWindowController?
    init(_ owner: DashboardWindowController) {
        self.owner = owner
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        Task { @MainActor in
            self.owner?.handleScriptMessage(name: message.name, body: message.body)
        }
    }
}

@MainActor
final class DashboardWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow?
    private var webView: WKWebView?
    private let baseURL: URL
    var onWindowClosed: (() -> Void)?

    init(baseURL: URL) {
        self.baseURL = baseURL
        super.init()
    }

    var isVisible: Bool {
        window?.isVisible ?? false
    }

    func show(hash: String? = nil, sessionId: String? = nil) {
        NSApp.setActivationPolicy(.regular)

        if let win = window, let wv = webView {
            if let sid = sessionId, !sid.isEmpty {
                let encoded = encodeJSString(sid)
                wv.evaluateJavaScript("window.__tbNavigate && window.__tbNavigate('session', \(encoded));", completionHandler: nil)
            } else if let hash = hash {
                let encodedTab = encodeJSString(hash)
                wv.evaluateJavaScript("window.__tbNavigate && window.__tbNavigate(\(encodedTab), null);", completionHandler: nil)
            }
            win.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        let debugExtras = ProcessInfo.processInfo.environment["TOKEN_BOARD_DEBUG"] == "1"
        config.preferences.setValue(debugExtras, forKey: "developerExtrasEnabled")

        let bridge = WeakScriptBridge(self)
        config.userContentController.add(bridge, name: "windowDrag")
        config.userContentController.add(bridge, name: "themeChanged")

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = true
        wv.setValue(false, forKey: "drawsBackground")

        // Immersive macOS titlebar: traffic lights float seamlessly inside the left sidebar header
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1380, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.title = "TokenBoard"
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.isMovableByWindowBackground = false
        win.minSize = NSSize(width: 980, height: 640)
        win.isReleasedWhenClosed = false
        win.delegate = self
        win.appearance = NSAppearance(named: .darkAqua)
        win.backgroundColor = NSColor(calibratedRed: 0.035, green: 0.035, blue: 0.043, alpha: 1.0)
        win.contentView = wv
        win.center()
        win.setFrameAutosaveName("TokenBoardMainWindow")

        let suffix: String
        if let sid = sessionId, !sid.isEmpty {
            let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
            let enc = sid.addingPercentEncoding(withAllowedCharacters: allowed) ?? sid
            suffix = "/?native=1#session/\(enc)"
        } else if let hash = hash {
            suffix = "/?native=1#\(hash)"
        } else {
            suffix = "/?native=1"
        }
        if let u = URL(string: baseURL.absoluteString + suffix) {
            wv.load(URLRequest(url: u))
        }

        self.webView = wv
        self.window = win

        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func encodeJSString(_ value: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [value]),
           let json = String(data: data, encoding: .utf8),
           json.count >= 2 {
            return String(json.dropFirst().dropLast())
        }
        return "\"\""
    }

    func handleScriptMessage(name: String, body: Any) {
        guard let win = window else { return }
        if name == "windowDrag" {
            if let evt = NSApp.currentEvent {
                win.performDrag(with: evt)
            }
        } else if name == "themeChanged", let mode = body as? String {
            if mode == "light" {
                win.appearance = NSAppearance(named: .aqua)
                win.backgroundColor = NSColor(calibratedRed: 0.98, green: 0.98, blue: 0.985, alpha: 1.0)
            } else {
                win.appearance = NSAppearance(named: .darkAqua)
                win.backgroundColor = NSColor(calibratedRed: 0.035, green: 0.035, blue: 0.043, alpha: 1.0)
            }
        }
    }

    func reload() {
        webView?.reload()
    }

    func notifyDataSynced() {
        guard isVisible, let wv = webView else { return }
        wv.evaluateJavaScript("window.__tbRefreshData && window.__tbRefreshData();", completionHandler: nil)
    }

    func closeAndReleaseWebView() {
        window?.close()
    }

    func windowWillClose(_ notification: Notification) {
        if let wv = webView {
            wv.configuration.userContentController.removeScriptMessageHandler(forName: "windowDrag")
            wv.configuration.userContentController.removeScriptMessageHandler(forName: "themeChanged")
            wv.stopLoading()
            wv.navigationDelegate = nil
            wv.uiDelegate = nil
            wv.removeFromSuperview()
        }
        webView = nil
        window?.contentView = nil
        window = nil
        NSApp.setActivationPolicy(.accessory)
        onWindowClosed?()
    }

    // Auto-recover if macOS WebKit ever terminates the WebContent process (prevents persistent black screen)
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
            webView.reload()
        }
    }

    private func isDashboardOrigin(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" else { return false }
        guard let host = url.host?.lowercased(), host == "127.0.0.1" || host == "localhost" else { return false }
        return url.port == baseURL.port
    }

    private func isSafeExternalURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return scheme == "http" || scheme == "https"
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if let url = navigationAction.request.url {
            if isDashboardOrigin(url) {
                decisionHandler(.allow)
                return
            }
            if isSafeExternalURL(url) {
                NSWorkspace.shared.open(url)
            }
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url, isSafeExternalURL(url) {
            NSWorkspace.shared.open(url)
        }
        return nil
    }
}
