import Foundation
import CoreFoundation
import SwiftUI
import WebKit
import Capacitor
import MdcSessionCore

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        MdcBridgeViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}

final class MdcBridgeViewController: CAPBridgeViewController, WKNavigationDelegate {
    private var capacitorNavigation: (any WKNavigationDelegate)?
    private var nativeBridge: MdcIosBootstrap?

    // Keep an installed iPad on the signed, bundled assets; no Cordova-style
    // persisted external snapshot is authoritative for this renderer.
    override func updateAppLocationIfNeeded() {}

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let trustedFrame = navigationAction.sourceFrame.isMainFrame || webView.url == nil
        let accepted = trustedFrame && navigationAction.targetFrame?.isMainFrame == true &&
            MdcBundledDocument.allows(navigationAction.request.url)
        decisionHandler(accepted ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let accepted = navigationResponse.isForMainFrame && MdcBundledDocument.allows(navigationResponse.response.url)
        decisionHandler(accepted ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        nativeBridge?.documentDidChange()
        capacitorNavigation?.webView?(webView, didStartProvisionalNavigation: navigation)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        capacitorNavigation?.webView?(webView, didFinish: navigation)
    }
    override func capacitorDidLoad() {
        capacitorNavigation = webView?.navigationDelegate
        webView?.navigationDelegate = self
        // A separate WebKit handler keeps the sending frame visible. A
        // Capacitor plug-in call alone does not carry frame provenance.
        let handler = MdcIosBootstrap()
        nativeBridge = handler
        webView?.configuration.userContentController.addScriptMessageHandler(
            handler, contentWorld: .page, name: "mdcIosBootstrap"
        )
    }
}

@MainActor
final class MdcIosBootstrap: NSObject, WKScriptMessageHandlerWithReply {
    private static let writesEnabled = NativeIpadWriteAdmission.bundleOptIn(
        Bundle.main.object(forInfoDictionaryKey: "MdcNativeIpadWritesEnabled")
    )
    private static let workspaceEnabled = UIDevice.current.userInterfaceIdiom == .pad &&
        NativeIpadWriteAdmission.bundleOptIn(Bundle.main.object(forInfoDictionaryKey: "MdcNativeIpadWorkspace"))
    private let coordinator: NativeIpadSessionCoordinator?
    private let workspace: NativeIpadWorkspace?
    private var browser: NativeSystemBrowser?
    private var attachmentPresenter: NativeIpadSharePresenter?
    private var documentEpoch = UUID()
    private var liveIntentEpoch = UUID()
    private var requestedNativeView: NativeIpadLiveView?

    override init() {
        let composition = Self.makeCoordinator(writeEnabled: Self.writesEnabled && !Self.workspaceEnabled,
                                               workspaceEnabled: Self.workspaceEnabled)
        coordinator = composition?.coordinator
        workspace = Self.workspaceEnabled ? composition.map { NativeIpadWorkspace(coordinator: $0.coordinator, sdk: $0.sdk) } : nil
        super.init()
        try? NativeAttachmentDownload.removeAbandonedExports()
        NotificationCenter.default.addObserver(self, selector: #selector(suspendWrites),
            name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(suspendWrites),
            name: UIScene.willDeactivateNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(backgroundWorkspace),
            name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    @objc private func suspendWrites() {
        coordinator?.suspendWrites()
        workspace?.suspend()
        resetLiveDocument()
    }

    @objc private func backgroundWorkspace() { workspace?.enteredBackground() }

    func documentDidChange() {
        workspace?.documentDidChange()
        documentEpoch = UUID()
        resetLiveDocument()
    }

    private func resetLiveDocument() {
        liveIntentEpoch = UUID()
        requestedNativeView = nil
        coordinator?.abandonLiveDocument()
    }

    private func reserveNativeView(_ view: NativeIpadLiveView, coordinator: NativeIpadSessionCoordinator) throws -> UUID {
        if requestedNativeView != view {
            liveIntentEpoch = UUID()
            requestedNativeView = view
        }
        return try coordinator.reserveViewProjection(view)
    }

    private static func makeCoordinator(writeEnabled: Bool, workspaceEnabled: Bool)
        -> (coordinator: NativeIpadSessionCoordinator, sdk: NativeFirebaseSDKAdapter)? {
        let bundle = Bundle.main
        guard let settings = bundle.object(forInfoDictionaryKey: "MdcNativeIpadAuth") as? [String: String],
              Set(settings.keys) == Set(["origin", "issuer", "clientID", "audience", "redirect"]),
              let origin = settings["origin"].flatMap(URL.init(string:)),
              let issuer = settings["issuer"].flatMap(URL.init(string:)),
              let clientID = settings["clientID"], let audience = settings["audience"],
              let redirect = settings["redirect"].flatMap(URL.init(string:)),
              let installation = UIDevice.current.identifierForVendor?.uuidString.lowercased(),
              let sdk = NativeFirebaseSDKAdapter.makeFromBundledConfiguration(workspaceEnabled: workspaceEnabled) else { return nil }
        let firebase = NativeFirebaseSession(driver: sdk)
        let data = NativeFirebaseDataSession(session: firebase, driver: sdk)
        guard let coordinator = try? NativeIpadSessionCoordinator(origin: origin, issuer: issuer, clientID: clientID,
                          audience: audience, redirect: redirect, installationID: installation,
                          firebase: firebase, data: data, writeDriver: writeEnabled ? sdk : nil,
                          attachmentDownloader: try? NativeAttachmentDownload(origin: origin), liveDriver: sdk,
                          workspaceEnabled: workspaceEnabled) else { return nil }
        return (coordinator, sdk)
    }

    private func phasePayload() -> [String: Any] {
        var payload: [String: Any] = ["protocolVersion": 1, "phase": coordinator?.phase.rawValue ?? "unavailable"]
        if let workspace {
            payload["phase"] = workspace.phaseText
            payload["workspace"] = true
            return payload
        }
        if coordinator?.hasAttachmentSharing == true { payload["attachmentSharing"] = true }
        if coordinator?.hasLiveSync == true { payload["liveSync"] = true }
        if Self.workspaceEnabled { payload["workspace"] = true }
        return payload
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        let frame = message.frameInfo
        let origin = frame.securityOrigin
        guard message.name == "mdcIosBootstrap",
              frame.isMainFrame,
              origin.protocol == "capacitor", origin.host == "localhost", origin.port == 0,
              MdcBundledDocument.allows(frame.request.url), MdcBundledDocument.allows(message.webView?.url),
              let request = message.body as? [String: Any], let operation = request["operation"] as? String else {
            replyHandler(nil, "The iPad app bridge is unavailable.")
            return
        }
        if Self.workspaceEnabled && !["workspace", "enableWrites", "bootstrap", "status", "signOut", "signIn"].contains(operation) {
            replyHandler(nil, "Use the authenticated workspace.")
            return
        }
        switch operation {
        case "workspace":
            if Self.workspaceEnabled, workspace == nil, request.count == 2, request["action"] as? String == "uiReady" {
                NativeIpadWorkspace.reportUnavailableReady()
                replyHandler(["protocolVersion": 1], nil)
                return
            }
            guard let workspace, let webView = message.webView, let action = request["action"] as? String else {
                replyHandler(nil, "The iPad workspace is unavailable.")
                return
            }
            Task { @MainActor in
                do { replyHandler(try await workspace.handle(action, request: request, webView: webView), nil) }
                catch is CancellationError { replyHandler(nil, "The iPad operation was cancelled.") }
                catch NativeIpadVoiceCapture.Failure.permissionDenied { replyHandler(nil, "Allow microphone access in Settings to record a voice note.") }
                catch { replyHandler(nil, "The iPad workspace could not complete this operation.") }
            }
        case "enableWrites":
            guard Self.workspaceEnabled, request.count == 1, coordinator != nil, let workspace else {
                replyHandler(nil, "The iPad workspace is unavailable.")
                return
            }
            Task { @MainActor in
                await workspace.resumeSession(force: true)
                replyHandler(phasePayload(), nil)
            }
        case "bootstrap" where request.count == 1:
            replyHandler(["protocolVersion": 1, "authentication": "unavailable"], nil)
        case "status":
            guard request.count == 1 else { replyHandler(nil, "The iPad app bridge is unavailable."); return }
            guard let coordinator else { replyHandler(phasePayload(), nil); return }
            Task { @MainActor in
                if let workspace { await workspace.resumeSession() }
                else { await coordinator.resumeIfNeeded() }
                replyHandler(phasePayload(), nil)
            }
        case "signOut":
            guard request.count == 1 else { replyHandler(nil, "The iPad app bridge is unavailable."); return }
            browser?.cancel()
            do {
                try coordinator?.signOut()
                workspace?.sessionDidChange()
                replyHandler(phasePayload(), nil)
            } catch { replyHandler(nil, "The iPad app could not finish signing out.") }
        case "signIn":
            guard request.count == 2, let value = request["selectAccount"] as? NSNumber,
                  CFGetTypeID(value) == CFBooleanGetTypeID() else {
                replyHandler(nil, "The iPad app bridge is unavailable.")
                return
            }
            guard let coordinator, let window = message.webView?.window, browser == nil else {
                replyHandler(phasePayload(), nil)
                return
            }
            let presenter = NativeSystemBrowser(window: window)
            browser = presenter
            let selectAccount = value.boolValue
            Task { @MainActor [weak self] in
                guard let self else { replyHandler(nil, "The iPad app bridge is unavailable."); return }
                defer { self.browser = nil; self.workspace?.sessionDidChange() }
                do {
                    try await coordinator.signIn(selectAccount: selectAccount) {
                        try await presenter.open($0, selectAccount: selectAccount)
                    }
                    replyHandler(self.phasePayload(), nil)
                } catch is CancellationError {
                    replyHandler(self.phasePayload(), nil)
                } catch {
                    if Self.workspaceEnabled, coordinator.phase == .signedOut, let failure = coordinator.lastSignInFailure {
                        var response = self.phasePayload()
                        switch failure.split(separator: ".").first {
                        case "enrollment", "session-exchange", "revalidate": response["signInIssue"] = "installation"
                        case "firebase-sign-in", "grant-verification", "device-bearer", "data-activation": response["signInIssue"] = "sync"
                        case "resume-vault-storage", "session-reset": response["signInIssue"] = "storage"
                        default: response["signInIssue"] = "login"
                        }
                        replyHandler(response, nil)
                    } else { replyHandler(nil, "The iPad app could not sign in.") }
                }
            }
        case "contexts":
            guard request.count == 1, let coordinator,
                  let reservation = try? reserveNativeView(.contexts, coordinator: coordinator) else {
                replyHandler(nil, "The iPad app data is unavailable.")
                return
            }
            Task { @MainActor in
                do {
                    try await coordinator.deliverContexts(reservation: reservation) { records in
                        replyHandler(["protocolVersion": 1, "contexts": records.map(Self.contextPayload)], nil)
                    }
                } catch { replyHandler(nil, "The iPad app data is unavailable.") }
            }
        case "items":
            guard request.count == 2, let coordinator, let contextID = request["contextId"] as? String,
                  UUID(uuidString: contextID)?.uuidString.lowercased() == contextID,
                  let reservation = try? reserveNativeView(.items(contextID: contextID), coordinator: coordinator) else {
                replyHandler(nil, "The iPad app data is unavailable.")
                return
            }
            let epoch = documentEpoch
            Task { @MainActor in
                do {
                    try await coordinator.deliverItems(contextID: contextID, reservation: reservation) { items in
                        guard documentEpoch == epoch else {
                            coordinator.invalidateDeliveredAttachments()
                            replyHandler(nil, "The iPad app data is unavailable.")
                            return
                        }
                        replyHandler(["protocolVersion": 1, "items": items.map(Self.itemPayload)], nil)
                    }
                } catch { replyHandler(nil, "The iPad app data is unavailable.") }
            }
        case "startLiveView":
            guard let coordinator, let view = Self.liveView(request), requestedNativeView == view,
                  let webView = message.webView, let scene = webView.window?.windowScene,
                  scene.activationState == .foregroundActive else {
                replyHandler(nil, "The iPad live view is unavailable.")
                return
            }
            let document = documentEpoch
            let intent = UUID()
            liveIntentEpoch = intent  // Reserve synchronously; late Tasks cannot replace this.
            let isCurrent: @MainActor @Sendable () -> Bool = { [weak self, weak webView, weak scene] in
                guard let self, let webView, let scene else { return false }
                return self.documentEpoch == document && self.liveIntentEpoch == intent
                    && self.requestedNativeView == view && webView.window?.windowScene === scene
                    && scene.activationState == .foregroundActive && MdcBundledDocument.allows(webView.url)
            }
            Task { @MainActor in
                do {
                    let handle = try await coordinator.startLiveView(view, foregroundActive: isCurrent)
                    guard isCurrent() else {
                        coordinator.stopLiveView(handle)
                        replyHandler(nil, "The iPad live view is unavailable.")
                        return
                    }
                    replyHandler(["protocolVersion": 1, "handle": handle.uuidString.lowercased(),
                                  "freshnessMs": NativeIpadSessionCoordinator.liveFreshnessMilliseconds], nil)
                } catch { replyHandler(nil, "The iPad live view is unavailable.") }
            }
        case "nextLiveChange":
            guard request.count == 2, let coordinator, let handle = Self.liveHandle(request["handle"]) else {
                replyHandler(nil, "The iPad live view is unavailable.")
                return
            }
            Task { @MainActor in
                do {
                    try await coordinator.deliverLiveChange(handle) { event in
                        replyHandler(["protocolVersion": 1, "event": event.rawValue,
                                      "freshnessMs": event == .unavailable ? 0 : NativeIpadSessionCoordinator.liveFreshnessMilliseconds], nil)
                    }
                } catch { replyHandler(nil, "The iPad live view is unavailable.") }
            }
        case "stopLiveView":
            guard request.count == 2, let handle = Self.liveHandle(request["handle"]) else {
                replyHandler(nil, "The iPad live view is unavailable.")
                return
            }
            coordinator?.stopLiveView(handle)
            replyHandler(["protocolVersion": 1, "stopped": true], nil)
        case "shareAttachment":
            guard request.count == 3, let coordinator, coordinator.canRequestAttachmentSharing,
                  let contextID = request["contextId"] as? String, let itemID = request["itemId"] as? String,
                  UUID(uuidString: contextID)?.uuidString.lowercased() == contextID,
                  UUID(uuidString: itemID)?.uuidString.lowercased() == itemID,
                  let webView = message.webView, let scene = webView.window?.windowScene,
                  scene.activationState == .foregroundActive, attachmentPresenter == nil else {
                replyHandler(nil, "The iPad app could not share this attachment.")
                return
            }
            let epoch = documentEpoch
            let presenter = NativeIpadSharePresenter(webView: webView, scene: scene) { [weak self] url in
                self?.documentEpoch == epoch && MdcBundledDocument.allows(url)
            }
            attachmentPresenter = presenter
            Task { @MainActor in
                defer { attachmentPresenter = nil }
                do {
                    let outcome = try await coordinator.shareAttachment(contextID: contextID, itemID: itemID,
                        foregroundActive: { presenter.foregroundActive }) { try await presenter.share($0) }
                    replyHandler(["protocolVersion": 1, "outcome": outcome.rawValue], nil)
                } catch is CancellationError where !presenter.didHandOff {
                    replyHandler(["protocolVersion": 1, "outcome": "cancelled"], nil)
                } catch { replyHandler(nil, "The iPad app could not confirm sharing this attachment.") }
            }
        case "write":
            guard !Self.workspaceEnabled, request.count == 2, let coordinator, let webView = message.webView, let scene = webView.window?.windowScene,
                  NativeIpadWriteAdmission.permits(bundleOptIn: Self.writesEnabled,
                      foregroundActive: webView.window?.windowScene?.activationState == .foregroundActive),
                  let fields = request["command"] as? [String: Any], let command = Self.writeCommand(fields) else {
                replyHandler(nil, "The iPad app could not confirm the write.")
                return
            }
            Task { @MainActor [weak webView, weak scene] in
                do {
                    try await coordinator.deliverWrite(command, foregroundActive: {
                        guard let scene, let webView else { return false }
                        return webView.window?.windowScene === scene && scene.activationState == .foregroundActive &&
                            MdcBundledDocument.allows(webView.url)
                    }) {
                        var result: [String: Any] = ["protocolVersion": 1, "contextId": command.contextID]
                        if let id = command.itemID { result["itemId"] = id }
                        replyHandler(result, nil)
                    }
                } catch { replyHandler(nil, "The iPad app could not confirm the write.") }
            }
        default:
            replyHandler(nil, "The iPad app bridge is unavailable.")
        }
    }
    private static func liveHandle(_ raw: Any?) -> UUID? {
        guard let raw = raw as? String, let handle = UUID(uuidString: raw), handle.uuidString.lowercased() == raw else { return nil }
        return handle
    }

    private static func liveView(_ request: [String: Any]) -> NativeIpadLiveView? {
        switch request["view"] as? String {
        case "contexts" where request.count == 2: return .contexts
        case "items" where request.count == 3:
            guard let id = request["contextId"] as? String, liveHandle(id) != nil else { return nil }
            return .items(contextID: id)
        default: return nil
        }
    }

    private static func writeCommand(_ fields: [String: Any]) -> NativeFirebaseWriteCommand? {
        guard let kind = fields["kind"] as? String, let contextID = fields["contextId"] as? String else { return nil }
        switch kind {
        case "createText" where fields.count == 6:
            guard let itemID = fields["itemId"] as? String, let title = fields["title"] as? String,
                  let text = fields["text"] as? String, let manual = fields["manualTitle"] as? NSNumber,
                  CFGetTypeID(manual) == CFBooleanGetTypeID() else { return nil }
            return .createText(contextID: contextID, itemID: itemID, title: title, text: text, manualTitle: manual.boolValue)
        case "replyText" where fields.count == 4:
            guard let itemID = fields["itemId"] as? String, let text = fields["text"] as? String else { return nil }
            return .replyText(contextID: contextID, itemID: itemID, text: text)
        case "rename" where fields.count == 4:
            guard let expected = fields["expectedTitle"] as? String, let title = fields["title"] as? String else { return nil }
            return .rename(contextID: contextID, expectedTitle: expected, title: title)
        default:
            return nil
        }
    }

    private static func contextPayload(_ record: NativeFirebaseContext) -> [String: Any] {
        ["id": record.id, "title": record.title, "createdAt": record.createdAt, "updatedAt": record.updatedAt]
    }

    private static func itemPayload(_ record: NativeFirebaseItem) -> [String: Any] {
        let content: [String: Any]
        switch record.content {
        case .text(let text): content = ["kind": "text", "text": text]
        case .code(let text): content = ["kind": "code", "text": text]
        case .attachment(let name, let contentType, let size):
            content = ["kind": "attachment", "name": name, "contentType": contentType, "size": size, "shareable": record.ready]
        }
        return ["id": record.id, "contextId": record.contextID, "createdAt": record.createdAt, "content": content]
    }

}

enum MdcBundledDocument {
    static func allows(_ url: URL?) -> Bool {
        guard let url, !CapacitorBridge.isInternalProxyPath(url.path) else { return false }
        return url.scheme == "capacitor" && url.host == "localhost" &&
            url.port == nil && url.user == nil && url.password == nil
    }
}
