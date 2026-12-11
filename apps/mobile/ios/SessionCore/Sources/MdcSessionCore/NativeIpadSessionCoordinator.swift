import Foundation

/// Native-only composition root. Its view-facing state and read results never
/// include account identifiers, credentials, Keychain data or provider config.
@MainActor
public final class NativeIpadSessionCoordinator {
    private let control: NativeMdcControlPlane
    private let browserAuthorization = NativeAuthorizationCoordinator()
    private let exchanger: NativeOidcTokenExchange
    private let activation: NativeInstallationActivation
    private let resumeVault: NativeOidcResumeVault
    private var resumeTask: Task<Void, Never>?
    private var checkedStartup = false
    private var nextRefresh: Date?
    private let data: NativeFirebaseDataSession
    private let firebase: NativeFirebaseSession
    private let writer: NativeFirebaseWriteSession?
    private var writeInFlight = false
    private var installation: InstallationSessionResult?
    private var readInFlight = false
    private let expectedDomain: String
    private let expectedClientID: String
    private let expectedAudience: String
    private let expectedRedirect: URL
    private let installationID: String
    private let now: @MainActor () -> Date
    private var generation = UUID()
    private var principalEpoch = UUID()
    private var running = false
    public private(set) var phase: NativeSessionLifecycle.State = .signedOut

    public convenience init(origin: URL, issuer: URL, clientID: String, audience: String, redirect: URL,
                installationID: String, firebase: NativeFirebaseSession, data: NativeFirebaseDataSession,
                writeDriver: (any NativeFirebaseWriteDriver)? = nil) throws {
        guard let domain = issuer.host, issuer.absoluteString == "https://\(domain)/",
              let authorizationOrigin = URL(string: "https://\(domain)") else { throw NativeAuthorizationError.invalidConfiguration }
        _ = try NativeAuthorizationConfiguration(authorizationOrigin: authorizationOrigin, clientID: clientID,
                                                  audience: audience, connection: "google-oauth2", redirect: redirect)
        let control = try NativeMdcControlPlane(origin: origin)
        let keys = try NativeOidcIssuerKeys(issuer: issuer)
        let vault = NativeInstallationVault()
        let resumeVault = try NativeOidcResumeVault(origin: origin.absoluteString, issuer: issuer.absoluteString,
            clientID: clientID, installation: installationID, store: vault)
        let activation = NativeInstallationActivation(control: control, recovery: .init(store: vault), firebase: firebase)
        self.init(control: control,
                  exchanger: NativeOidcTokenExchange { try await keys.verifySignature($0, issuer: $1) },
                  activation: activation, resumeVault: resumeVault, expectedDomain: domain, expectedClientID: clientID,
                  expectedAudience: audience, expectedRedirect: redirect, installationID: installationID,
                  firebase: firebase, data: data, writeDriver: writeDriver)
    }

    /// Fixture injection stays inside SessionCore; App always uses the
    /// configured provider, native SDK and Keychain initializers above.
    init(control: NativeMdcControlPlane, exchanger: NativeOidcTokenExchange, activation: NativeInstallationActivation,
         resumeVault: NativeOidcResumeVault, expectedDomain: String, expectedClientID: String, expectedAudience: String,
         expectedRedirect: URL, installationID: String, firebase: NativeFirebaseSession, data: NativeFirebaseDataSession,
         writeDriver: (any NativeFirebaseWriteDriver)?, now: @escaping @MainActor () -> Date = { Date() }) {
        self.control = control
        self.exchanger = exchanger
        self.activation = activation
        self.resumeVault = resumeVault
        self.data = data
        self.firebase = firebase
        self.writer = writeDriver.map { .init(session: firebase, control: control, driver: $0) }
        self.expectedDomain = expectedDomain
        self.expectedClientID = expectedClientID
        self.expectedAudience = expectedAudience
        self.expectedRedirect = expectedRedirect
        self.installationID = installationID
        self.now = now
    }

    public func signIn(
        selectAccount: Bool = false,
        browser: @MainActor (URL) async throws -> URL
    ) async throws {
        guard !running, !writeInFlight else { throw NativeSessionLifecycle.Failure.busy }
        try Task.checkCancellation()
        // Drop any previous Firebase read access before showing a switch flow.
        try signOut()
        let attempt = generation
        running = true
        phase = .working
        defer { running = false }
        do {
            let config = try await control.authorizationConfiguration(expectedDomain: expectedDomain,
                expectedClientID: expectedClientID, expectedAudience: expectedAudience, expectedRedirect: expectedRedirect)
            try require(attempt)
            let grant = try await browserAuthorization.grant(config, selectAccount: selectAccount, browser: browser)
            try require(attempt)
            let tokens = try await exchanger.exchange(grant)
            try require(attempt)
            try await install(tokens, attempt: attempt, expectedDeviceID: nil)
            try require(attempt)
        } catch {
            if generation == attempt { try? signOut() }
            throw error
        }
    }

    /// Coalesces startup/foreground checks; config-less builds never create
    /// this coordinator. A cleared/absent selection causes no network call.
    public func resumeIfNeeded() async {
        if let resumeTask { await resumeTask.value; return }
        guard !running, !readInFlight, !writeInFlight else { return }
        let due = nextRefresh.map { $0 <= now() } ?? false
        guard !checkedStartup || (phase == .ready && due) else { return }
        checkedStartup = true
        do {
            guard try resumeVault.hasSelection() else { return }
        } catch {
            checkedStartup = false
            return
        }
        let attempt = UUID()
        generation = attempt
        running = true
        phase = .working
        writer?.invalidate()
        data.invalidate()
        installation = nil
        let work = Task { @MainActor [self] in
            defer { running = false }
            do {
                _ = try await control.authorizationConfiguration(expectedDomain: expectedDomain,
                    expectedClientID: expectedClientID, expectedAudience: expectedAudience, expectedRedirect: expectedRedirect)
                try require(attempt)
            } catch {
                // No token has been used: keep it stored across a preflight
                // outage and allow the next foreground/status check to retry.
                if generation == attempt {
                    phase = .signedOut
                    checkedStartup = false
                    try? activation.invalidate()
                }
                return
            }
            do {
                guard let pending = try resumeVault.beginRotation() else { throw NativeOidcResumeVault.Failure.invalid }
                let replacement = try await exchanger.refresh(pending.tokens, now: now())
                try require(attempt)
                // Never retry the old token if the provider committed but
                // the response was lost. Persist the replacement only after
                // backend and Firebase re-prove the same owner and device.
                try await install(replacement, attempt: attempt, expectedDeviceID: pending.deviceID)
            } catch {
                if generation == attempt { try? signOut() }
            }
        }
        resumeTask = work
        await work.value
        resumeTask = nil
    }

    private func install(_ tokens: NativeVerifiedOidcTokens, attempt: UUID, expectedDeviceID: String?) async throws {
        let scope = try NativeInstallationVault.Scope(origin: control.origin.absoluteString,
            issuer: tokens.identity.issuer.absoluteString, clientID: tokens.clientID,
            owner: tokens.identity.mdcUID, installation: installationID)
        try await activation.activate(tokens: tokens, scope: scope, deviceName: "iPad", expectedDeviceID: expectedDeviceID) { [self] installation, device in
            try data.activate(installation: installation, verifiedDevice: device)
            self.installation = installation
        }
        try require(attempt)
        guard let deviceID = installation?.device.id else { throw InstallationSessionError.invalidSession }
        if let expectedDeviceID {
            guard deviceID == expectedDeviceID else { throw InstallationSessionError.invalidSession }
            try resumeVault.finishRotation(tokens, deviceID: deviceID)
        } else { try resumeVault.saveVerified(tokens, deviceID: deviceID) }
        nextRefresh = tokens.expiresAt.addingTimeInterval(-min(60, max(0, tokens.expiresAt.timeIntervalSince(now()) / 5)))
        phase = .ready
    }

    public func signOut() throws {
        generation = UUID()
        principalEpoch = UUID()
        checkedStartup = true
        nextRefresh = nil
        phase = .signedOut
        writer?.invalidate()
        data.invalidate()
        installation = nil
        resumeTask?.cancel()
        browserAuthorization.invalidate()
        do { try resumeVault.clear() }
        catch {
            // Local data remains fenced even when Keychain cleanup fails.
            try? activation.invalidate()
            throw error
        }
        try activation.invalidate()
    }

    public func deliverContexts(_ deliver: @MainActor ([NativeFirebaseContext]) -> Void) async throws {
        try await authorizedRead({ try await self.data.refreshContexts() }, deliver: deliver)
    }

    public func deliverItems(contextID: String, _ deliver: @MainActor ([NativeFirebaseItem]) -> Void) async throws {
        try await authorizedRead({ try await self.data.refreshItems(contextID: contextID) }, deliver: deliver)
    }

    public func suspendWrites() { writer?.invalidate() }

    public func deliverWrite(
        _ command: NativeFirebaseWriteCommand,
        foregroundActive: @MainActor () -> Bool,
        _ acknowledge: @MainActor () -> Void
    ) async throws {
        guard NativeIpadWriteAdmission.permits(bundleOptIn: writer != nil, foregroundActive: foregroundActive()) else {
            throw NativeSessionLifecycle.Failure.stale
        }
        let principal = principalEpoch
        try await requireFreshProtectedSession(principal)
        let attempt = generation
        guard principalEpoch == principal, phase == .ready, let installation, let writer, !readInFlight, !writeInFlight, foregroundActive() else {
            throw NativeSessionLifecycle.Failure.stale
        }
        writeInFlight = true
        defer { writeInFlight = false }
        do {
            _ = try await writer.execute(command, installation: installation)
            try require(attempt)
            guard foregroundActive() else { throw NativeFirebaseWriteSession.Failure.outcomeUnknown }
            acknowledge()
        } catch {
            let failure = error as? NativeFirebaseWriteSession.Failure
            if attempt == generation,
               failure == .authorityRevoked || (failure == .outcomeUnknown && firebase.currentGrant == nil) {
                try? signOut()
            }
            throw error
        }
    }

    private func authorizedRead<T: Sendable>(_ operation: @MainActor () async throws -> T,
                                               deliver: @MainActor (T) -> Void) async throws {
        let principal = principalEpoch
        try await requireFreshProtectedSession(principal)
        let attempt = generation
        guard principalEpoch == principal, phase == .ready, let installation, !readInFlight, !writeInFlight else { throw NativeSessionLifecycle.Failure.stale }
        readInFlight = true
        defer { readInFlight = false }
        do {
            // Grant scope may have changed since activation. No cached
            // data or local offline authority can substitute for this read.
            let bearer = try await firebase.deviceAuthorizationBearer()
            try require(attempt)
            let device = try await control.revalidate(installation: installation, firebaseBearer: bearer)
            try require(attempt)
            try data.activate(installation: installation, verifiedDevice: device)
            let result = try await operation()
            try require(attempt)
            // Confirm scope did not shrink while the cloud read was pending.
            let current = try await control.revalidate(installation: installation, firebaseBearer: bearer)
            try require(attempt)
            guard current.mode == device.mode, current.version == device.version else {
                throw NativeSessionLifecycle.Failure.stale
            }
            // Delivery to WebKit is synchronous on this same actor turn.
            // A sign-out between an async return and its reply cannot leak data.
            deliver(result)
        } catch {
            if attempt == generation {
                data.invalidate()
                if error as? NativeMdcControlPlane.Failure == .denied { try? signOut() }
            }
            throw error
        }
    }

    private func requireFreshProtectedSession(_ principal: UUID) async throws {
        guard principalEpoch == principal, phase == .ready else { throw NativeSessionLifecycle.Failure.stale }
        if let nextRefresh, nextRefresh <= now() { await resumeIfNeeded() }
        // A provider refresh may replace the installation epoch, but a user
        // sign-out or account switch must never replay the queued operation.
        try Task.checkCancellation()
        guard principalEpoch == principal, phase == .ready, let nextRefresh, nextRefresh > now() else {
            throw NativeSessionLifecycle.Failure.stale
        }
    }

    private func require(_ attempt: UUID) throws {
        try Task.checkCancellation()
        guard attempt == generation else { throw CancellationError() }
    }
}
