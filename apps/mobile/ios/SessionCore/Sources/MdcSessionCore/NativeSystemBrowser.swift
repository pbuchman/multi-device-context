#if os(iOS)
import AuthenticationServices
import Foundation
import UIKit

/// Native-only browser presentation. Opt in from a visible active scene;
/// not registered as a renderer command and not enabled by the scaffold.
@MainActor
public final class NativeSystemBrowser: NSObject, ASWebAuthenticationPresentationContextProviding {
    private typealias Reply = CheckedContinuation<URL, any Error>
    private var active: (id: UUID, session: ASWebAuthenticationSession, reply: Reply, timeout: Task<Void, Never>)?
    private let window: UIWindow

    public init(window: UIWindow) {
        self.window = window
    }

    public enum Failure: Error { case busy, presentationUnavailable, failed }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }

    public func open(_ url: URL, selectAccount: Bool = false) async throws -> URL {
        try Task.checkCancellation()
        guard active == nil else { throw Failure.busy }
        guard !window.isHidden, window.windowScene?.activationState == .foregroundActive else {
            throw Failure.presentationUnavailable
        }
        let id = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (reply: Reply) in
                guard !Task.isCancelled else { reply.resume(throwing: CancellationError()); return }
                let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "com.multidevicecontext.ipad") { [weak self] callback, error in
                    let result: Result<URL, any Error>
                    if let authError = error as? ASWebAuthenticationSessionError, authError.code == .canceledLogin {
                        result = .failure(CancellationError())
                    } else if error == nil, let callback { result = .success(callback) }
                    else { result = .failure(Failure.failed) }
                    Task { @MainActor [weak self] in self?.finish(id, result: result) }
                }
                session.presentationContextProvider = self
                session.prefersEphemeralWebBrowserSession = selectAccount
                let timeout = Task { @MainActor [weak self] in
                    do { try await Task.sleep(for: .seconds(600)) }
                    catch { return }
                    self?.finish(id, result: .failure(Failure.failed), cancelSession: true)
                }
                active = (id, session, reply, timeout)
                if !session.start() { finish(id, result: .failure(Failure.presentationUnavailable), cancelSession: true) }
            }
        } onCancel: { [weak self] in
            Task { @MainActor [weak self] in self?.finish(id, result: .failure(CancellationError()), cancelSession: true) }
        }
    }

    public func cancel() {
        if let id = active?.id { finish(id, result: .failure(CancellationError()), cancelSession: true) }
    }

    private func finish(_ id: UUID, result: Result<URL, any Error>, cancelSession: Bool = false) {
        guard let attempt = active, attempt.id == id else { return }
        active = nil
        attempt.timeout.cancel()
        if cancelSession { attempt.session.cancel() }
        attempt.reply.resume(with: result)
    }
}
#endif
