import CryptoKit
import Foundation

enum NativeSignInStage: String {
    case configuration, browser, oidc, enrollment, revalidate
    case sessionReset = "session-reset"
    case sessionExchange = "session-exchange"
    case firebaseSignIn = "firebase-sign-in"
    case grantVerification = "grant-verification"
    case deviceBearer = "device-bearer"
    case dataActivation = "data-activation"
    case profile
    case resumeVaultStorage = "resume-vault-storage"

    func failureCode(for error: Error) -> String {
        rawValue + "." + Self.category(for: error)
    }

    private static func category(for error: Error) -> String {
        // Only these literal labels may cross into a view-facing diagnostic.
        switch error {
        case is CancellationError: return "cancelled"
        case let failure as NativeMdcControlPlane.Failure:
            switch failure {
            case .invalidOrigin, .invalidRequest: return "invalid-request"
            case .invalidResponse: return "invalid-response"
            case .unavailable: return "unavailable"
            case .denied: return "denied"
            case .retryLater: return "retry-later"
            }
        case let failure as NativeAuthorizationError:
            switch failure {
            case .invalidConfiguration: return "invalid-configuration"
            case .busy: return "busy"
            case .randomUnavailable: return "unavailable"
            case .expired, .noPending: return "stale"
            case .invalidCallback: return "invalid-callback"
            case .authorizationDenied: return "denied"
            }
        case let failure as NativeOidcTokenExchange.Failure:
            switch failure {
            case .reusedGrant: return "stale"
            case .unavailable: return "unavailable"
            case .invalidResponse: return "invalid-response"
            case .reauthenticate: return "reauthenticate"
            }
        case is NativeIDTokenError, is NativeOidcIssuerKeys.Failure: return "verification-failed"
        case let failure as NativeFirebaseSession.Failure:
            switch failure {
            case .busy: return "busy"
            case .unavailable: return "unavailable"
            case .invalidGrant: return "invalid-grant"
            case .stale: return "stale"
            }
        case let failure as NativeSessionLifecycle.Failure: return failure == .busy ? "busy" : "stale"
        case let failure as NativeInstallationRecovery.Failure: return failure == .busy ? "busy" : "invalid-record"
        case let failure as NativeInstallationVault.Failure:
            switch failure {
            case .invalidScope: return "invalid-scope"
            case .invalidRecord: return "invalid-record"
            case .keychain: return "storage-failed"
            }
        case let failure as NativeOidcResumeVault.Failure:
            return failure == .uncertainRotation ? "uncertain-rotation" : "invalid-record"
        case let failure as NativeFirebaseDataSession.Failure:
            switch failure {
            case .unavailable: return "unavailable"
            case .invalidScope: return "invalid-scope"
            case .invalidRecord, .oversized: return "invalid-record"
            case .stale: return "stale"
            }
        case let failure as InstallationSessionError:
            return failure == .invalidEnrollment ? "invalid-enrollment" : "invalid-session"
        case let failure as URLError: return failure.code == .cancelled ? "cancelled" : "network-failed"
        default: return "failed"
        }
    }
}

/// Wires verified native OIDC, installation recovery and Firebase. The UI can
/// ask for state, never for a token, proof, provider metadata or account ID.
@MainActor
final class NativeInstallationActivation {
    private let control: NativeMdcControlPlane
    private let recovery: NativeInstallationRecovery
    private let firebase: any NativeFirebaseSessionSignIn & NativeFirebaseDeviceAuthorization
    private let lifecycle = NativeSessionLifecycle()
    private var running = false

    var state: NativeSessionLifecycle.State { lifecycle.state }

    init(control: NativeMdcControlPlane, recovery: NativeInstallationRecovery,
         firebase: any NativeFirebaseSessionSignIn & NativeFirebaseDeviceAuthorization) {
        self.control = control
        self.recovery = recovery
        self.firebase = firebase
    }

    func activate(
        tokens: NativeVerifiedOidcTokens, scope: NativeInstallationVault.Scope, deviceName: String, expectedDeviceID: String? = nil,
        workspace: Bool = false,
        onStage: @MainActor (NativeSignInStage) -> Void = { _ in },
        onEnrollmentFingerprint: @MainActor (String) -> Void = { _ in },
        publish: @MainActor (InstallationSessionResult, InstallationDevice) throws -> Void
    ) async throws {
        onStage(.enrollment)
        guard !running else { throw NativeSessionLifecycle.Failure.busy }
        guard scope.matches(tokens: tokens, apiOrigin: control.origin) else { throw InstallationSessionError.invalidSession }
        let attempt = try lifecycle.begin()
        running = true
        defer { running = false }
        do {
            let proof = try await recovery.proof(scope: scope, deviceName: deviceName, expectedDeviceID: expectedDeviceID, check: { try lifecycle.check(attempt) }) { operationID, originalName, replay in
                try await control.enroll(name: originalName, operationID: operationID, bearer: tokens.accessToken, recovery: replay)
            }
            try lifecycle.check(attempt)
            let digest = SHA256.hash(data: Data(proof.deviceId.lowercased().utf8))
            onEnrollmentFingerprint(digest.prefix(12).map { String(format: "%02x", $0) }.joined())
            onStage(.sessionExchange)
            let installation = try await control.exchange(owner: tokens.identity.mdcUID, proof: proof, bearer: tokens.accessToken, workspace: workspace)
            try lifecycle.check(attempt)
            onStage(.firebaseSignIn)
            let signed: FirebaseVerifiedGrant
            do { signed = try await firebase.signIn(customToken: installation.customToken) }
            catch {
                if error as? NativeFirebaseSession.Failure == .invalidGrant { onStage(.grantVerification) }
                throw error
            }
            try lifecycle.check(attempt)
            onStage(.grantVerification)
            try installation.requireSignedFirebaseGrant(uid: signed.uid, mdcDeviceId: signed.mdcDeviceId)
            onStage(.deviceBearer)
            let firebaseBearer = try await firebase.deviceAuthorizationBearer()
            try lifecycle.check(attempt)
            onStage(.revalidate)
            let device = try await control.revalidate(installation: installation, firebaseBearer: firebaseBearer)
            try lifecycle.complete(attempt) {
                onStage(.dataActivation)
                try publish(installation, device)
            }
        } catch {
            // No replacement activation is permitted until this SDK task has
            // finished. Remove any late SDK login before releasing that slot.
            lifecycle.cancel(attempt)
            try? firebase.signOut()
            throw error
        }
    }

    func invalidate() throws {
        lifecycle.invalidate()
        try firebase.signOut()
    }
}
