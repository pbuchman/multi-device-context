import Foundation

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
        publish: @MainActor (InstallationSessionResult, InstallationDevice) throws -> Void
    ) async throws {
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
            let installation = try await control.exchange(owner: tokens.identity.mdcUID, proof: proof, bearer: tokens.accessToken, workspace: workspace)
            try lifecycle.check(attempt)
            let signed = try await firebase.signIn(customToken: installation.customToken)
            try lifecycle.check(attempt)
            try installation.requireSignedFirebaseGrant(uid: signed.uid, mdcDeviceId: signed.mdcDeviceId)
            let firebaseBearer = try await firebase.deviceAuthorizationBearer()
            try lifecycle.check(attempt)
            let device = try await control.revalidate(installation: installation, firebaseBearer: firebaseBearer)
            try lifecycle.complete(attempt) { try publish(installation, device) }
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
