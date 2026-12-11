import MdcSessionCore
import UIKit
import WebKit

/// Presents no picker until the staged native file and exact originating
/// document's scene are still available. Handles one coordinated export.
@MainActor
final class NativeIpadSharePresenter: NSObject, UIAdaptivePresentationControllerDelegate {
    private struct Active {
        let id: UUID
        let controller: UIActivityViewController
        let file: NativeAttachmentStagedFile
        let result: CheckedContinuation<NativeAttachmentShareOutcome, any Error>
        let timeout: Task<Void, Never>
    }

    private weak var webView: WKWebView?
    private weak var scene: UIWindowScene?
    private let documentAllowed: @MainActor (URL?) -> Bool
    private var active: Active?
    private(set) var didHandOff = false

    init(webView: WKWebView, scene: UIWindowScene, documentAllowed: @escaping @MainActor (URL?) -> Bool) {
        self.webView = webView
        self.scene = scene
        self.documentAllowed = documentAllowed
    }

    var foregroundActive: Bool {
        guard let webView, let scene else { return false }
        return webView.window?.windowScene === scene && scene.activationState == .foregroundActive &&
            !webView.bounds.isEmpty && documentAllowed(webView.url)
    }

    func share(_ file: NativeAttachmentStagedFile) async throws -> NativeAttachmentShareOutcome {
        try Task.checkCancellation()
        guard active == nil else { throw NativeAttachmentDownload.Failure.unavailable }
        let id = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (reply: CheckedContinuation<NativeAttachmentShareOutcome, any Error>) in
                guard !Task.isCancelled, foregroundActive, let webView,
                      let root = webView.window?.rootViewController, root.presentedViewController == nil,
                      !root.isBeingDismissed else {
                    reply.resume(throwing: NativeAttachmentDownload.Failure.unavailable)
                    return
                }
                do { try file.requireShareable() }
                catch { reply.resume(throwing: NativeAttachmentDownload.Failure.unavailable); return }
                let controller = UIActivityViewController(activityItems: [file.url], applicationActivities: nil)
                controller.modalPresentationStyle = .popover
                guard let popover = controller.popoverPresentationController else {
                    reply.resume(throwing: NativeAttachmentDownload.Failure.unavailable)
                    return
                }
                popover.sourceView = webView
                popover.sourceRect = CGRect(
                    x: webView.bounds.midX, y: webView.bounds.midY, width: 1, height: 1
                )
                controller.presentationController?.delegate = self
                controller.completionWithItemsHandler = { [weak self] _, completed, _, error in
                    let outcome: Result<NativeAttachmentShareOutcome, any Error> =
                        error == nil ? .success(completed ? .completed : .cancelled) : .failure(NativeAttachmentDownload.Failure.unavailable)
                    Task { @MainActor [weak self] in self?.finish(id, outcome: outcome, dismiss: false) }
                }
                do { try file.requireShareable() }
                catch { reply.resume(throwing: NativeAttachmentDownload.Failure.unavailable); return }
                let timeout = Task { @MainActor [weak self] in
                    do { try await Task.sleep(for: .seconds(120)) }
                    catch { return }
                    self?.finish(id, outcome: .failure(NativeAttachmentDownload.Failure.unavailable), dismiss: true)
                }
                active = .init(id: id, controller: controller, file: file, result: reply, timeout: timeout)
                didHandOff = true
                root.present(controller, animated: true)
            }
        } onCancel: { [weak self] in
            Task { @MainActor [weak self] in self?.finish(id, outcome: .failure(NativeAttachmentDownload.Failure.unavailable), dismiss: true) }
        }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard let active, presentationController.presentedViewController === active.controller else { return }
        finish(active.id, outcome: .success(.cancelled), dismiss: false)
    }

    private func finish(_ id: UUID, outcome: Result<NativeAttachmentShareOutcome, any Error>, dismiss: Bool) {
        guard let operation = active, operation.id == id else { return }
        active = nil
        operation.timeout.cancel()
        operation.controller.completionWithItemsHandler = nil
        if dismiss { operation.controller.dismiss(animated: false) }
        do {
            try operation.file.cleanup()
            operation.result.resume(with: outcome)
        } catch { operation.result.resume(throwing: NativeAttachmentDownload.Failure.unavailable) }
    }
}
