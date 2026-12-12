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
    private let attachmentDownloader: NativeAttachmentDownload?
    private let liveDriver: (any NativeIpadLiveDriver)?
    private let live: NativeIpadLiveInvalidation
    private var requestedView: NativeIpadLiveView?
    private struct DeliveredReadGrant: Equatable {
        let generation: UUID
        let deviceID: String
        let version: Int
        let mode: InstallationDevice.Mode
    }
    private var deliveredView: NativeIpadLiveView?
    private var deliveredReadGrant: DeliveredReadGrant?
    private var viewEpoch = UUID()
    private var projectionEpoch = UUID()
    public static let liveFreshnessMilliseconds = 12_000
    private var attachmentTask: Task<NativeAttachmentShareOutcome, any Error>?
    private var activeAttachmentFile: NativeAttachmentStagedFile?
    private var deliveredAttachments: [String: NativeFirebaseItem] = [:]
    private var deliveredPolicy: (version: Int, mode: InstallationDevice.Mode)?
    private var writeInFlight = false
    private var installation: InstallationSessionResult?
    private var readInFlight = false
    private let workspaceEnabled: Bool
    private var workspaceEpoch = UUID()
    private var workspaceDevice: InstallationDevice?
    private var workspaceAccountPresentation: NativeIpadWorkspaceAccount?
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
    /// Static stage and category labels for the most recent failed attempt.
    public private(set) var lastSignInFailure: String?
    /// A short digest of the enrolled device ID for native device matching.
    public private(set) var lastEnrollmentFingerprint: String?
    public var canRequestAttachmentSharing: Bool {
        guard attachmentDownloader != nil, phase == .ready, let installation, let grant = firebase.currentGrant else { return false }
        return grant.uid == installation.uid && grant.mdcDeviceId == installation.device.id
    }

    public var hasAttachmentSharing: Bool {
        canRequestAttachmentSharing && (nextRefresh.map { $0 > now() } ?? false)
    }

    public convenience init(origin: URL, issuer: URL, clientID: String, audience: String, redirect: URL,
                installationID: String, firebase: NativeFirebaseSession, data: NativeFirebaseDataSession,
                writeDriver: (any NativeFirebaseWriteDriver)? = nil, attachmentDownloader: NativeAttachmentDownload? = nil,
                liveDriver: (any NativeIpadLiveDriver)? = nil, workspaceEnabled: Bool = false) throws {
        guard let domain = issuer.host, issuer.absoluteString == "https://\(domain)/",
              let authorizationOrigin = URL(string: "https://\(domain)") else { throw NativeAuthorizationError.invalidConfiguration }
        _ = try NativeAuthorizationConfiguration(authorizationOrigin: authorizationOrigin, clientID: clientID,
                                                  audience: audience, connection: "google-oauth2", redirect: redirect)
        let control = try NativeMdcControlPlane(origin: origin)
        let keys = try NativeOidcIssuerKeys(issuer: issuer)
        let vault = NativeInstallationVault()
        let scopedInstallation = Self.installationNamespace(installationID, workspace: workspaceEnabled)
        let resumeVault = try NativeOidcResumeVault(origin: origin.absoluteString, issuer: issuer.absoluteString,
            clientID: clientID, installation: scopedInstallation, store: vault)
        let activation = NativeInstallationActivation(control: control, recovery: .init(store: vault), firebase: firebase)
        self.init(control: control,
                  exchanger: NativeOidcTokenExchange { try await keys.verifySignature($0, issuer: $1) },
                  activation: activation, resumeVault: resumeVault, expectedDomain: domain, expectedClientID: clientID,
                  expectedAudience: audience, expectedRedirect: redirect, installationID: scopedInstallation,
                  firebase: firebase, data: data, writeDriver: writeDriver, attachmentDownloader: attachmentDownloader, liveDriver: liveDriver,
                  workspaceEnabled: workspaceEnabled)
    }

    static func installationNamespace(_ id: String, workspace: Bool) -> String {
        workspace ? "workspace-v1." + id : id
    }

    /// Fixture injection stays inside SessionCore; App always uses the
    /// configured provider, native SDK and Keychain initializers above.
    init(control: NativeMdcControlPlane, exchanger: NativeOidcTokenExchange, activation: NativeInstallationActivation,
         resumeVault: NativeOidcResumeVault, expectedDomain: String, expectedClientID: String, expectedAudience: String,
         expectedRedirect: URL, installationID: String, firebase: NativeFirebaseSession, data: NativeFirebaseDataSession,
         writeDriver: (any NativeFirebaseWriteDriver)?, attachmentDownloader: NativeAttachmentDownload? = nil,
         liveDriver: (any NativeIpadLiveDriver)? = nil, fixtureWriter: NativeFirebaseWriteSession? = nil,
         liveInvalidation: NativeIpadLiveInvalidation? = nil, workspaceEnabled: Bool = false, now: @escaping @MainActor () -> Date = { Date() }) {
        self.control = control
        self.exchanger = exchanger
        self.activation = activation
        self.resumeVault = resumeVault
        self.data = data
        self.firebase = firebase
        self.attachmentDownloader = attachmentDownloader
        self.liveDriver = liveDriver
        self.live = liveInvalidation ?? NativeIpadLiveInvalidation()
        self.writer = fixtureWriter ?? writeDriver.map { .init(session: firebase, control: control, driver: $0) }
        self.workspaceEnabled = workspaceEnabled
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
        clearSignInDiagnostics()
        // Drop any previous Firebase read access before showing a switch flow.
        do {
            try Task.checkCancellation()
            try resetSession()
        } catch {
            lastSignInFailure = NativeSignInStage.sessionReset.failureCode(for: error)
            throw error
        }
        let attempt = generation
        running = true
        phase = .working
        defer { running = false }
        var stage = NativeSignInStage.configuration
        do {
            let config = try await control.authorizationConfiguration(expectedDomain: expectedDomain,
                expectedClientID: expectedClientID, expectedAudience: expectedAudience, expectedRedirect: expectedRedirect)
            try require(attempt)
            stage = .browser
            let grant = try await browserAuthorization.grant(config, selectAccount: selectAccount, browser: browser)
            try require(attempt)
            stage = .oidc
            let tokens = try await exchanger.exchange(grant)
            try require(attempt)
            guard !workspaceEnabled || tokens.identity.workspaceAccount != nil else {
                throw NativeIDTokenError.invalidClaims
            }
            try await install(tokens, attempt: attempt, expectedDeviceID: nil) { stage = $0 }
            try require(attempt)
        } catch {
            if generation == attempt {
                lastSignInFailure = stage.failureCode(for: error)
                try? resetSession()
            }
            throw error
        }
    }

    /// Coalesces startup/foreground checks; config-less builds never create
    /// this coordinator. A cleared/absent selection causes no network call.
    public func resumeIfNeeded(force: Bool = false) async {
        if let resumeTask { await resumeTask.value; return }
        guard !running, !readInFlight, !writeInFlight, attachmentTask == nil, !workspaceInFlight else { return }
        let due = nextRefresh.map { $0 <= now() } ?? false
        guard !checkedStartup || (phase == .ready && (due || force)) else { return }
        checkedStartup = true
        do {
            guard try resumeVault.hasSelection() else { return }
        } catch {
            lastSignInFailure = NativeSignInStage.resumeVaultStorage.failureCode(for: error)
            checkedStartup = false
            return
        }
        clearSignInDiagnostics()
        let attempt = UUID()
        generation = attempt
        running = true
        phase = .working
        workspaceAccountPresentation = nil
        live.stopAll()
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
                    lastSignInFailure = NativeSignInStage.configuration.failureCode(for: error)
                    phase = .signedOut
                    checkedStartup = false
                    try? activation.invalidate()
                }
                return
            }
            var stage = NativeSignInStage.resumeVaultStorage
            do {
                guard let pending = try resumeVault.beginRotation() else { throw NativeOidcResumeVault.Failure.invalid }
                stage = .oidc
                let replacement = try await exchanger.refresh(pending.tokens, now: now())
                try require(attempt)
                // Never retry the old token if the provider committed but
                // the response was lost. Persist the replacement only after
                // backend and Firebase re-prove the same owner and device.
                try await install(replacement, attempt: attempt, expectedDeviceID: pending.deviceID) { stage = $0 }
            } catch {
                if generation == attempt {
                    lastSignInFailure = stage.failureCode(for: error)
                    try? resetSession()
                }
            }
        }
        resumeTask = work
        await work.value
        resumeTask = nil
    }

    private func install(_ tokens: NativeVerifiedOidcTokens, attempt: UUID, expectedDeviceID: String?,
                         onStage: @MainActor (NativeSignInStage) -> Void) async throws {
        onStage(.enrollment)
        let scope = try NativeInstallationVault.Scope(origin: control.origin.absoluteString,
            issuer: tokens.identity.issuer.absoluteString, clientID: tokens.clientID,
            owner: tokens.identity.mdcUID, installation: installationID)
        try await activation.activate(tokens: tokens, scope: scope, deviceName: "iPad", expectedDeviceID: expectedDeviceID,
            workspace: workspaceEnabled, onStage: onStage, onEnrollmentFingerprint: { [self] fingerprint in
                if generation == attempt { lastEnrollmentFingerprint = fingerprint }
            }) { [self] installation, device in
            discardStaleDeliveredAttachments(for: device)
            try data.activate(installation: installation, verifiedDevice: device)
            updateWorkspaceDevice(device)
            if installation.workspace != true { workspaceEpoch = UUID() }
            self.installation = installation
        }
        try require(attempt)
        var restoredAccount: NativeIpadWorkspaceAccount?
        if workspaceEnabled, expectedDeviceID != nil, tokens.identity.workspaceAccount == nil {
            onStage(.profile)
            restoredAccount = try await exchanger.restoreWorkspaceAccount(tokens)
            try require(attempt)
            guard let installation, let grant = firebase.currentGrant else { throw InstallationSessionError.invalidSession }
            try installation.requireSignedFirebaseGrant(uid: grant.uid, mdcDeviceId: grant.mdcDeviceId)
        }
        onStage(.resumeVaultStorage)
        guard let deviceID = installation?.device.id else { throw InstallationSessionError.invalidSession }
        if let expectedDeviceID {
            guard deviceID == expectedDeviceID else { throw InstallationSessionError.invalidSession }
            try resumeVault.finishRotation(tokens, deviceID: deviceID, restoredAccount: restoredAccount)
        } else { try resumeVault.saveVerified(tokens, deviceID: deviceID) }
        if workspaceEnabled {
            workspaceAccountPresentation = tokens.identity.workspaceAccount ?? restoredAccount
        }
        nextRefresh = tokens.expiresAt.addingTimeInterval(-min(60, max(0, tokens.expiresAt.timeIntervalSince(now()) / 5)))
        lastSignInFailure = nil
        phase = .ready
    }

    public func signOut() throws {
        clearSignInDiagnostics()
        try resetSession()
    }

    private func clearSignInDiagnostics() {
        lastSignInFailure = nil
        lastEnrollmentFingerprint = nil
    }

    private func resetSession() throws {
        generation = UUID()
        principalEpoch = UUID()
        workspaceEpoch = UUID()
        workspaceDevice = nil
        workspaceAccountPresentation = nil
        checkedStartup = true
        nextRefresh = nil
        phase = .signedOut
        abandonLiveDocument()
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

    private var workspaceInFlight = false

    private func updateWorkspaceDevice(_ device: InstallationDevice) {
        guard workspaceEnabled else { return }
        if let prior = workspaceDevice, prior.id != device.id || prior.mode != device.mode {
            workspaceEpoch = UUID()
        }
        workspaceDevice = device
    }

    private var verifiedWorkspaceGrant: FirebaseVerifiedGrant? {
        guard workspaceEnabled, phase == .ready, let installation,
              let grant = firebase.currentGrant, grant.uid == installation.uid,
              grant.mdcDeviceId == installation.device.id else { return nil }
        return grant
    }

    public var workspaceAccount: NativeIpadWorkspaceAccount? {
        guard verifiedWorkspaceGrant != nil else { return nil }
        return workspaceAccountPresentation
    }

    /// Matches the same authenticated owner across native asynchronous work. Keep within native code.
    public var workspaceOwnerFingerprint: String? {
        verifiedWorkspaceGrant.map { nativeFirebaseWriteDigest("mdc-ipad-account-v1\0" + $0.uid) }
    }

    public var workspaceScope: NativeIpadWorkspaceScope? {
        guard installation?.workspace == true, let grant = verifiedWorkspaceGrant,
              let workspaceDevice, grant.mdcDeviceId == workspaceDevice.id else { return nil }
        // Do not expose pending replies or drafts from a wider grant after a downgrade.
        // The old partition remains intact until its original mode is restored.
        return .init(partition: nativeFirebaseWriteDigest([control.origin.absoluteString, grant.uid, grant.mdcDeviceId,
                                                           workspaceDevice.mode.rawValue].joined(separator: "\0")),
                     device: workspaceDevice, epoch: workspaceEpoch)
    }

    public func permitsContinuingWorkspaceVoice(_ scope: NativeIpadWorkspaceScope) -> Bool {
        workspaceEnabled && phase != .signedOut && workspaceEpoch == scope.epoch
    }

    public var workspaceInstallation: InstallationDevice? {
        workspaceEnabled && phase == .ready ? workspaceDevice : nil
    }

    public var workspaceAccessURL: URL {
        let path = control.origin.appendingPathComponent("access")
        guard let id = workspaceInstallation?.id, var url = URLComponents(url: path, resolvingAgainstBaseURL: false) else { return path }
        url.queryItems = [.init(name: "device", value: id)]
        return url.url ?? path
    }

    public func deliverWorkspaceContexts(_ deliver: @MainActor ([NativeFirebaseContext]) throws -> Void) async throws {
        try await authorizedRead({ try await self.data.refreshContexts() }) { records, _ in try deliver(records) }
    }

    /// The bearer never crosses the native API call closure or a renderer boundary.
    public func withWorkspaceAuthority<T: Sendable>(
        scope: NativeIpadWorkspaceScope,
        foregroundActive: @escaping @MainActor @Sendable () -> Bool,
        _ work: @MainActor (NativeIpadWorkspaceAuthority) async throws -> T
    ) async throws -> T {
        let principal = principalEpoch
        try await requireFreshProtectedSession(principal)
        let attempt = generation
        guard !workspaceInFlight, phase == .ready, let installation, let current = workspaceScope,
              current.epoch == scope.epoch, current.partition == scope.partition,
              let grant = firebase.currentGrant, foregroundActive() else { throw NativeSessionLifecycle.Failure.stale }
        workspaceInFlight = true
        defer { workspaceInFlight = false }
        let requireCurrent: @MainActor @Sendable () throws -> Void = { [weak self] in
            guard let self, self.workspaceScope?.epoch == scope.epoch, self.principalEpoch == principal,
                  self.generation == attempt, foregroundActive(), !Task.isCancelled else { throw CancellationError() }
        }
        do {
            let bearer = try await firebase.deviceAuthorizationBearer()
            try requireCurrent()
            let device = try await control.revalidate(installation: installation, firebaseBearer: bearer)
            try requireCurrent()
            updateWorkspaceDevice(device)
            guard device.mode == current.device.mode else { throw NativeSessionLifecycle.Failure.stale }
            let authority = NativeIpadWorkspaceAuthority(uid: grant.uid, device: device, origin: control.origin,
                                                         bearer: bearer, requireCurrent: requireCurrent)
            let result = try await work(authority)
            try requireCurrent()
            return result
        } catch {
            if attempt == generation, error as? NativeMdcControlPlane.Failure == .denied { try? signOut() }
            throw error
        }
    }

    public var hasLiveSync: Bool {
        liveDriver != nil && phase == .ready && installation != nil && firebase.currentGrant != nil
            && (nextRefresh.map { $0 > now() } ?? false)
    }

    /// The bridge reserves synchronously before creating an async Task.
    /// Even a newer read rejected for overlap invalidates an older reply.
    public func reserveViewProjection(_ view: NativeIpadLiveView) throws -> UUID {
        if case let .items(id) = view, !NativeFirebaseIdentifiers.uuid(id) { throw NativeSessionLifecycle.Failure.stale }
        if requestedView == view, attachmentTask != nil {
            // A routine refresh is not navigation. Never cancel Share
            // merely because the same view asked for current data.
            throw NativeSessionLifecycle.Failure.busy
        }
        if requestedView != view {
            requestedView = view
            deliveredView = nil
            deliveredReadGrant = nil
            viewEpoch = UUID()
            live.stopAll()
        }
        projectionEpoch = UUID()
        replaceAttachmentProjection()
        return projectionEpoch
    }

    private func requireProjection(_ id: UUID, view: NativeIpadLiveView) throws {
        guard projectionEpoch == id, requestedView == view else { throw NativeSessionLifecycle.Failure.stale }
    }

    public func deliverContexts(
        reservation: UUID? = nil, _ deliver: @MainActor ([NativeFirebaseContext]) -> Void
    ) async throws {
        let view = NativeIpadLiveView.contexts
        let expected = try reservation ?? reserveViewProjection(view)
        try requireProjection(expected, view: view)
        try await authorizedRead({ try await self.data.refreshContexts() }) { records, policy in
            try requireProjection(expected, view: view)
            recordDeliveredView(view, policy: policy)
            deliver(records)
        }
    }

    public func deliverItems(
        contextID: String, reservation: UUID? = nil, _ deliver: @MainActor ([NativeFirebaseItem]) -> Void
    ) async throws {
        let view = NativeIpadLiveView.items(contextID: contextID)
        let expected = try reservation ?? reserveViewProjection(view)
        try requireProjection(expected, view: view)
        try await authorizedRead({ try await self.data.refreshItems(contextID: contextID) }) { items, policy in
            try requireProjection(expected, view: view)
            recordDeliveredView(view, policy: policy)
            deliveredPolicy = (policy.version, policy.mode)
            deliveredAttachments = Dictionary(uniqueKeysWithValues: items.compactMap { item in
                guard item.ready, case .attachment = item.content else { return nil }
                return (item.id, item)
            })
            deliver(items)
        }
    }

    private func recordDeliveredView(_ view: NativeIpadLiveView, policy: InstallationDevice) {
        deliveredView = view
        deliveredReadGrant = .init(generation: generation, deviceID: policy.id, version: policy.version, mode: policy.mode)
    }

    public func abandonLiveDocument() {
        requestedView = nil
        deliveredView = nil
        deliveredReadGrant = nil
        viewEpoch = UUID()
        projectionEpoch = UUID()
        live.stopAll()
        replaceAttachmentProjection()
    }

    public func stopLiveView(_ handle: UUID) { live.stop(handle) }

    public func startLiveView(
        _ view: NativeIpadLiveView, foregroundActive: @escaping @MainActor @Sendable () -> Bool
    ) async throws -> UUID {
        guard hasLiveSync, let liveDriver, let installation, let grant = firebase.currentGrant,
              requestedView == view, deliveredView == view, let readGrant = deliveredReadGrant,
              readGrant.generation == generation, readGrant.deviceID == grant.mdcDeviceId, foregroundActive() else {
            throw NativeIpadLiveInvalidation.Failure.unavailable
        }
        let epoch = viewEpoch
        let attempt = generation
        let isCurrent: @MainActor @Sendable () -> Bool = { [weak self] in
            guard let self else { return false }
            return self.generation == attempt && self.viewEpoch == epoch && self.deliveredView == view
                && self.deliveredReadGrant == readGrant && self.firebase.currentGrant == grant
                && self.hasLiveSync && foregroundActive()
        }
        return try await live.start(isCurrent: isCurrent, mayPublishChanges: { [weak self] in
            guard let self else { return false }
            // The signal itself contains no data. While Share is active,
            // let the renderer hide stale rows and defer its typed reload.
            return !self.writeInFlight && !self.readInFlight
        }, authorize: { [weak self] in
            guard let self, isCurrent() else { throw NativeIpadLiveInvalidation.Failure.unavailable }
            do {
                let bearer = try await self.firebase.deviceAuthorizationBearer()
                guard isCurrent() else { throw NativeIpadLiveInvalidation.Failure.unavailable }
                let device = try await self.control.revalidate(installation: installation, firebaseBearer: bearer)
                guard isCurrent() else { throw NativeIpadLiveInvalidation.Failure.unavailable }
                guard device.id == readGrant.deviceID, device.version == readGrant.version, device.mode == readGrant.mode else {
                    // Rendered bytes are anchored to the typed GET, not the
                    // first listener response. Refuse even a successful new
                    // policy until the renderer has done a fresh typed read.
                    self.deliveredView = nil
                    self.deliveredReadGrant = nil
                    self.invalidateDeliveredAttachments()
                    self.suspendAttachmentSharing()
                    throw NativeIpadLiveInvalidation.Failure.unavailable
                }
                let scope = Self.makeLiveScope(grant, mode: device.mode, isCurrent: isCurrent)
                try await liveDriver.validateParent(scope: scope, view: view)
                try scope.requireCurrent()
            } catch {
                if self.generation == attempt, self.viewEpoch == epoch,
                   error as? NativeMdcControlPlane.Failure == .denied ||
                   error as? NativeFirebaseSession.Failure == .invalidGrant {
                    try? self.signOut()
                }
                throw error
            }
        }, onInvalidated: { [weak self] in
            guard let self, self.generation == attempt, self.viewEpoch == epoch else { return }
            self.invalidateDeliveredAttachments()
            self.suspendAttachmentSharing()
        }) { emit in
            guard isCurrent() else { throw NativeIpadLiveInvalidation.Failure.unavailable }
            let scope = Self.makeLiveScope(grant, mode: readGrant.mode, isCurrent: isCurrent)
            return try await liveDriver.listen(scope: scope, view: view, emit: emit)
        }
    }

    private static func makeLiveScope(
        _ grant: FirebaseVerifiedGrant, mode: InstallationDevice.Mode,
        isCurrent: @escaping @MainActor @Sendable () -> Bool
    ) -> NativeIpadLiveScope {
        NativeIpadLiveScope(grant: grant, mode: mode) {
            try Task.checkCancellation()
            guard isCurrent() else { throw NativeIpadLiveInvalidation.Failure.unavailable }
        }
    }

    public func deliverLiveChange(_ handle: UUID, _ deliver: @MainActor (NativeIpadLiveEvent) -> Void) async throws {
        let event = try await live.next(handle)
        // The generation, trusted current scene and freshness must survive
        // the suspension between native lease validation and WebKit delivery.
        guard live.canDeliver(handle) else { deliver(.unavailable); return }
        if event == .changed, readInFlight || writeInFlight {
            live.deferChange(handle)
            deliver(.idle)
        } else { deliver(event) }
    }

    private func replaceAttachmentProjection() {
        invalidateDeliveredAttachments()
        suspendAttachmentSharing()
    }

    public func invalidateDeliveredAttachments() {
        deliveredAttachments.removeAll()
        deliveredPolicy = nil
    }

    private func discardStaleDeliveredAttachments(for device: InstallationDevice) {
        if let deliveredPolicy, deliveredPolicy.version != device.version || deliveredPolicy.mode != device.mode {
            invalidateDeliveredAttachments()
        }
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
        guard principalEpoch == principal, phase == .ready, let installation, let writer, !readInFlight, !writeInFlight, attachmentTask == nil, foregroundActive() else {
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

    public func suspendAttachmentSharing() {
        attachmentTask?.cancel()
        try? activeAttachmentFile?.cleanup()
    }

    /// The attachment URL is handed only to the same foreground native
    /// presenter and never returned as data from the renderer bridge.
    public func shareAttachment(
        contextID: String, itemID: String,
        foregroundActive: @escaping @MainActor () -> Bool,
        present: @escaping @MainActor (NativeAttachmentStagedFile) async throws -> NativeAttachmentShareOutcome
    ) async throws -> NativeAttachmentShareOutcome {
        guard NativeFirebaseIdentifiers.uuid(contextID), NativeFirebaseIdentifiers.uuid(itemID),
              canRequestAttachmentSharing, let attachmentDownloader, foregroundActive() else { throw NativeAttachmentDownload.Failure.unavailable }
        guard let delivered = deliveredAttachments[itemID], delivered.contextID == contextID else {
            throw NativeAttachmentDownload.Failure.denied
        }
        let principal = principalEpoch
        try await requireFreshProtectedSession(principal)
        guard principalEpoch == principal, let installation, phase == .ready, attachmentTask == nil,
              !readInFlight, !writeInFlight, foregroundActive() else { throw NativeAttachmentDownload.Failure.unavailable }
        let attempt = generation
        let work = Task { @MainActor [self] in
            defer {
                try? activeAttachmentFile?.cleanup()
                activeAttachmentFile = nil
            }
            do {
                try require(attempt)
                guard foregroundActive() else { throw NativeAttachmentDownload.Failure.unavailable }
                let bearer = try await firebase.deviceAuthorizationBearer()
                try require(attempt)
                let before = try await control.revalidate(installation: installation, firebaseBearer: bearer)
                try require(attempt)
                discardStaleDeliveredAttachments(for: before)
                guard deliveredAttachments[itemID] == delivered else { throw NativeAttachmentDownload.Failure.denied }
                try data.activate(installation: installation, verifiedDevice: before)
                let attachment = try await visibleAttachment(contextID: contextID, itemID: itemID, attempt: attempt)
                guard attachment == delivered, deliveredAttachments[itemID] == delivered, foregroundActive() else {
                    throw NativeAttachmentDownload.Failure.denied
                }
                let staged = try await attachmentDownloader.download(item: attachment, bearer: bearer)
                activeAttachmentFile = staged
                try require(attempt)
                guard foregroundActive() else { throw NativeAttachmentDownload.Failure.unavailable }
                // Refetch the exact typed record and comparable authority
                // after the transfer. No stale renderer metadata qualifies.
                let currentBearer = try await firebase.deviceAuthorizationBearer()
                try require(attempt)
                let after = try await control.revalidate(installation: installation, firebaseBearer: currentBearer)
                try require(attempt)
                discardStaleDeliveredAttachments(for: after)
                guard after.version == before.version, after.mode == before.mode else { throw NativeAttachmentDownload.Failure.denied }
                try data.activate(installation: installation, verifiedDevice: after)
                let current = try await visibleAttachment(contextID: contextID, itemID: itemID, attempt: attempt)
                guard current == attachment else { throw NativeAttachmentDownload.Failure.denied }
                let final = try await control.revalidate(installation: installation, firebaseBearer: currentBearer)
                try require(attempt)
                discardStaleDeliveredAttachments(for: final)
                guard final.version == after.version, final.mode == after.mode,
                      deliveredAttachments[itemID] == delivered, foregroundActive(), (nextRefresh.map { $0 > now() } ?? false) else {
                    throw NativeAttachmentDownload.Failure.denied
                }
                let outcome = try await present(staged)
                try staged.cleanup()
                try require(attempt)
                return outcome
            } catch {
                if attempt == generation, error as? NativeMdcControlPlane.Failure == .denied { try? signOut() }
                throw error
            }
        }
        attachmentTask = work
        defer { attachmentTask = nil }
        return try await withTaskCancellationHandler { try await work.value } onCancel: { work.cancel() }
    }

    private func visibleAttachment(contextID: String, itemID: String, attempt: UUID) async throws -> NativeFirebaseItem {
        let items = try await data.refreshItems(contextID: contextID)
        try require(attempt)
        guard let item = items.first(where: { $0.id == itemID && $0.contextID == contextID }),
              item.ready, case .attachment = item.content else { throw NativeAttachmentDownload.Failure.denied }
        return item
    }

    private func authorizedRead<T: Sendable>(_ operation: @MainActor () async throws -> T,
                                               deliver: @MainActor (T, InstallationDevice) throws -> Void) async throws {
        let principal = principalEpoch
        try await requireFreshProtectedSession(principal)
        let attempt = generation
        guard principalEpoch == principal, phase == .ready, let installation, !readInFlight, !writeInFlight, attachmentTask == nil else { throw NativeSessionLifecycle.Failure.stale }
        readInFlight = true
        defer { readInFlight = false }
        do {
            // Grant scope may have changed since activation. No cached
            // data or local offline authority can substitute for this read.
            let bearer = try await firebase.deviceAuthorizationBearer()
            try require(attempt)
            let device = try await control.revalidate(installation: installation, firebaseBearer: bearer)
            try require(attempt)
            discardStaleDeliveredAttachments(for: device)
            updateWorkspaceDevice(device)
            try data.activate(installation: installation, verifiedDevice: device)
            let result = try await operation()
            try require(attempt)
            // Confirm scope did not shrink while the cloud read was pending.
            let current = try await control.revalidate(installation: installation, firebaseBearer: bearer)
            try require(attempt)
            discardStaleDeliveredAttachments(for: current)
            updateWorkspaceDevice(current)
            guard current.mode == device.mode, current.version == device.version else {
                throw NativeSessionLifecycle.Failure.stale
            }
            // Delivery to WebKit is synchronous on this same actor turn.
            // A sign-out between an async return and its reply cannot leak data.
            try deliver(result, current)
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
