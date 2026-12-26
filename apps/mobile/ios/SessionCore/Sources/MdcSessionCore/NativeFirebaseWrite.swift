import Foundation
import CryptoKit
import Security

/// Data-only commands. No owner, device, Firestore path or credential is supplied by the UI.
public enum NativeFirebaseWriteCommand: Equatable, Sendable {
    case createText(contextID: String, itemID: String, title: String, text: String, manualTitle: Bool)
    case replyText(contextID: String, itemID: String, text: String)
    case rename(contextID: String, expectedTitle: String, title: String)

    public var contextID: String {
        switch self {
        case let .createText(id, _, _, _, _), let .replyText(id, _, _), let .rename(id, _, _): id
        }
    }

    public var itemID: String? {
        switch self {
        case let .createText(_, id, _, _, _), let .replyText(_, id, _): id
        case .rename: nil
        }
    }

    fileprivate var valid: Bool {
        guard NativeFirebaseIdentifiers.uuid(contextID),
              itemID.map(NativeFirebaseIdentifiers.uuid) ?? true else { return false }
        switch self {
        case let .createText(_, _, title, text, _):
            return Self.validTitle(title) && Self.validText(text)
        case let .replyText(_, _, text):
            return Self.validText(text)
        case let .rename(_, expected, title):
            return Self.validTitle(expected) && Self.validTitle(title)
        }
    }

    fileprivate var fingerprint: String {
        let fields: [String]
        switch self {
        case let .createText(context, item, title, text, manual):
            fields = ["create", context, item, title, text, manual ? "manual" : "pending"]
        case let .replyText(context, item, text): fields = ["reply", context, item, text]
        case let .rename(context, expected, title): fields = ["rename", context, expected, title]
        }
        var hash = SHA256()
        for field in fields {
            hash.update(data: Data("\(field.utf8.count):".utf8))
            hash.update(data: Data(field.utf8))
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private static func validTitle(_ title: String) -> Bool {
        !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && title.utf16.count <= 160
    }

    private static func validText(_ text: String) -> Bool {
        !text.isEmpty && text.utf8.count <= 262_144
    }
}

public enum NativeFirebaseWriteResult: Equatable, Sendable { case applied, unchanged }

/// The only recovery result permitted across the native presentation boundary.
public enum NativeFirebasePendingWriteReview: Equatable, Sendable {
    case noPending, confirmed, unconfirmed, legacyReceipt
}

/// Only the exact server-verified fields needed to compare a fixed write.
public struct NativeFirebaseWriteParent: Sendable {
    public let id: String
    public let title: String
    public let originDeviceID: String?
    public let firstItemID: String?
    public let titleState: String?
    public let ready: Bool?
    public let deleting: Bool

    public init(id: String, title: String, originDeviceID: String?, firstItemID: String?,
                titleState: String?, ready: Bool?, deleting: Bool) {
        self.id = id
        self.title = title
        self.originDeviceID = originDeviceID
        self.firstItemID = firstItemID
        self.titleState = titleState
        self.ready = ready
        self.deleting = deleting
    }
}

public struct NativeFirebaseWriteObservation: Sendable {
    public let parent: NativeFirebaseWriteParent?
    public let item: NativeFirebaseItem?
    public let fromCache: Bool
    public let hasPendingWrites: Bool

    public init(parent: NativeFirebaseWriteParent? = nil, item: NativeFirebaseItem? = nil,
                fromCache: Bool = false, hasPendingWrites: Bool = false) {
        self.parent = parent
        self.item = item
        self.fromCache = fromCache
        self.hasPendingWrites = hasPendingWrites
    }
}

/// Native-only fixed selectors for a server observation. It has no write
/// permit, executable command, saved draft, or bridge encoder.
public struct NativeFirebaseWriteProbe: Sendable {
    public let contextID: String
    public let itemID: String?
    public let uid: String
    public let deviceID: String
    public let mode: InstallationDevice.Mode
    private let authorize: @MainActor @Sendable () throws -> Void

    fileprivate init(contextID: String, itemID: String?, uid: String, deviceID: String,
                     mode: InstallationDevice.Mode, authorize: @escaping @MainActor @Sendable () throws -> Void) {
        self.contextID = contextID
        self.itemID = itemID
        self.uid = uid
        self.deviceID = deviceID
        self.mode = mode
        self.authorize = authorize
    }

    @MainActor public func requireCurrent() throws { try authorize() }
}

/// A sealed native request tied to a validated Firebase grant and a freshly read
/// installation policy. The SDK transaction callback may be off the main actor.
public struct NativeFirebasePreparedWrite: Sendable {
    public let command: NativeFirebaseWriteCommand
    public let uid: String
    public let deviceID: String
    public let mode: InstallationDevice.Mode
    public let itemDeviceName: String
    private let expectedDeviceNameDigest: String
    private let authorize: @MainActor @Sendable () throws -> Void
    fileprivate let lease: NativeFirebaseWriteLease

    fileprivate init(command: NativeFirebaseWriteCommand, grant: FirebaseVerifiedGrant,
                     mode: InstallationDevice.Mode, itemDeviceName: String, expectedDeviceNameDigest: String,
                     lease: NativeFirebaseWriteLease, authorize: @escaping @MainActor @Sendable () throws -> Void) {
        self.command = command
        uid = grant.uid
        deviceID = grant.mdcDeviceId
        self.mode = mode
        self.itemDeviceName = itemDeviceName
        self.expectedDeviceNameDigest = expectedDeviceNameDigest
        self.lease = lease
        self.authorize = authorize
    }

    @MainActor public func requireCurrent() throws { try authorize() }

    public var probe: NativeFirebaseWriteProbe {
        .init(contextID: command.contextID, itemID: command.itemID, uid: uid, deviceID: deviceID,
              mode: mode, authorize: authorize)
    }

    /// The SDK must call this once inside a single-attempt, online-only
    /// transaction before assembling a mutation. Retrying the closure is refused.
    public func claimTransaction() throws { try lease.claim() }

    /// Check again after transaction reads, immediately before assembling writes.
    public func authorizeMutation() throws { try lease.authorizeMutation() }

    /// The SDK adapter also closes its transaction fence on sign-out.
    public func revokeTransaction() { lease.close() }

    public func validateExistingParent(_ parent: NativeFirebaseWriteParent) throws {
        guard parent.id == command.contextID, !parent.deleting,
              mode != .own || parent.originDeviceID == deviceID else {
            throw NativeFirebaseWriteSession.Failure.denied
        }
        if case let .rename(_, expected, _) = command,
           !Self.exact(parent.title, expected) {
            throw NativeFirebaseWriteSession.Failure.conflict
        }
    }

    fileprivate func isConfirmed(by observed: NativeFirebaseWriteObservation) -> Bool {
        guard let parent = observed.parent, parent.id == command.contextID, !parent.deleting,
              mode != .own || parent.originDeviceID == deviceID else { return false }
        switch command {
        case let .createText(_, itemID, _, text, _):
            // Later user/worker title updates do not undo a confirmed initial
            // message; the exact first-item link and immutable item do the proof.
            return parent.originDeviceID == deviceID && parent.firstItemID == itemID &&
                parent.ready == true && exactItem(observed.item, id: itemID, text: text)
        case let .replyText(_, itemID, text):
            return exactItem(observed.item, id: itemID, text: text)
        case let .rename(_, _, title):
            return Self.exact(parent.title, title) && parent.titleState == "manual"
        }
    }

    fileprivate func validateNewWrite(using observed: NativeFirebaseWriteObservation) throws {
        switch command {
        case .createText:
            guard observed.parent == nil, observed.item == nil else { throw NativeFirebaseWriteSession.Failure.conflict }
        case .replyText, .rename:
            guard let parent = observed.parent else { throw NativeFirebaseWriteSession.Failure.denied }
            try validateExistingParent(parent)
            guard observed.item == nil else { throw NativeFirebaseWriteSession.Failure.conflict }
        }
    }

    private func exactItem(_ item: NativeFirebaseItem?, id: String, text: String) -> Bool {
        guard let item, item.id == id, item.contextID == command.contextID, item.deviceID == deviceID,
              nativeFirebaseWriteDigest(item.deviceName) == expectedDeviceNameDigest,
              item.ready, case .text(let body) = item.content else { return false }
        return Self.exact(body, text)
    }

    fileprivate static func exact(_ lhs: String, _ rhs: String) -> Bool {
        lhs.utf8.elementsEqual(rhs.utf8)
    }
}

/// Native SDK only. Observe exact server documents without fallback. A missing
/// direct-document get is not evidence of absence under MDC rules; use scoped
/// live ID queries. Commit via a single-attempt online transaction, never a batch.
@MainActor
public protocol NativeFirebaseWriteDriver: AnyObject {
    func observe(_ request: NativeFirebasePreparedWrite) async throws -> NativeFirebaseWriteObservation
    func observePending(_ probe: NativeFirebaseWriteProbe) async throws -> NativeFirebaseWriteObservation
    func commit(_ request: NativeFirebasePreparedWrite) async throws
}

public extension NativeFirebaseWriteDriver {
    func observePending(_ probe: NativeFirebaseWriteProbe) async throws -> NativeFirebaseWriteObservation {
        // Never translate a metadata-only request into a write-capable request.
        throw NativeFirebaseWriteSession.Failure.unavailable
    }
}

fileprivate final class NativeFirebaseWriteLease: @unchecked Sendable {
    private let lock = NSLock()
    private let clock = ContinuousClock()
    private var deadline: ContinuousClock.Instant?
    private var canceled = false
    private var claimed = false
    private var mutationAuthorized = false

    func close() { lock.withLock { canceled = true } }
    var mayHaveMutated: Bool { lock.withLock { mutationAuthorized } }

    func requireActive() throws {
        try lock.withLock {
            guard !canceled else { throw NativeFirebaseWriteSession.Failure.stale }
        }
    }

    func arm() throws {
        try lock.withLock {
            guard !canceled, deadline == nil else { throw NativeFirebaseWriteSession.Failure.stale }
            deadline = clock.now.advanced(by: .seconds(15))
        }
    }

    func claim() throws {
        try lock.withLock {
            guard !canceled, !claimed, let deadline, clock.now < deadline else {
                throw NativeFirebaseWriteSession.Failure.stale
            }
            claimed = true
        }
    }

    func authorizeMutation() throws {
        try lock.withLock {
            guard !canceled, claimed, !mutationAuthorized, let deadline, clock.now < deadline else {
                throw NativeFirebaseWriteSession.Failure.stale
            }
            mutationAuthorized = true
        }
    }
}

/// No draft text, device name, raw identity or Firebase secret is persisted.
struct NativeFirebaseWriteReceipt: Codable, Equatable, Sendable {
    let version: Int
    let reservation: UUID
    let commandDigest: String
    let deviceNameDigest: String
    let evidence: Evidence?

    init(commandDigest: String, deviceNameDigest: String, evidence: Evidence? = nil) {
        version = evidence == nil ? 1 : 2
        reservation = UUID()
        self.commandDigest = commandDigest
        self.deviceNameDigest = deviceNameDigest
        self.evidence = evidence
    }

    var valid: Bool {
        [commandDigest, deviceNameDigest].allSatisfy(isLowercaseSHA256Hex) &&
            (version == 1 ? evidence == nil : version == 2 && evidence?.valid == true)
    }

    struct Evidence: Codable, Equatable, Sendable {
        enum Kind: String, Codable, Sendable { case create, reply, rename }
        let kind: Kind
        let contextID: String
        let itemID: String?
        let resultDigest: String
        let createTitleDigest: String?
        let createManualTitle: Bool?

        init(_ command: NativeFirebaseWriteCommand) {
            contextID = command.contextID
            itemID = command.itemID
            switch command {
            case let .createText(_, _, title, text, manualTitle):
                kind = .create
                resultDigest = nativeFirebaseWriteDigest(text)
                createTitleDigest = nativeFirebaseWriteDigest(title)
                createManualTitle = manualTitle
            case let .replyText(_, _, text):
                kind = .reply
                resultDigest = nativeFirebaseWriteDigest(text)
                createTitleDigest = nil
                createManualTitle = nil
            case let .rename(_, _, title):
                kind = .rename
                resultDigest = nativeFirebaseWriteDigest(title)
                createTitleDigest = nil
                createManualTitle = nil
            }
        }

        var valid: Bool {
            NativeFirebaseIdentifiers.uuid(contextID) && isLowercaseSHA256Hex(resultDigest) &&
                (kind == .rename ? itemID == nil : itemID.map(NativeFirebaseIdentifiers.uuid) == true) &&
                (kind == .create
                 ? createTitleDigest.map(isLowercaseSHA256Hex) == true && createManualTitle != nil
                 : createTitleDigest == nil && createManualTitle == nil)
        }

        func isConfirmed(by observed: NativeFirebaseWriteObservation, probe: NativeFirebaseWriteProbe,
                         deviceNameDigest: String) -> Bool {
            guard let parent = observed.parent, parent.id == contextID, !parent.deleting,
                  probe.mode != .own || parent.originDeviceID == probe.deviceID else { return false }
            if kind == .rename {
                return parent.titleState == "manual" && nativeFirebaseWriteDigest(parent.title) == resultDigest
            }
            if kind == .create {
                guard parent.originDeviceID == probe.deviceID, parent.firstItemID == itemID, parent.ready == true,
                      let manual = createManualTitle else { return false }
                if manual {
                    guard parent.titleState == "manual", nativeFirebaseWriteDigest(parent.title) == createTitleDigest else { return false }
                } else {
                    switch parent.titleState {
                    case "pending":
                        guard nativeFirebaseWriteDigest(parent.title) == createTitleDigest else { return false }
                    case "generated", "fallback":
                        // The normal title worker may legitimately replace a
                        // pending title. The immutable first-item link, signed
                        // device and exact note still prove the create below.
                        break
                    default: return false
                    }
                }
            }
            guard let itemID, let item = observed.item, item.id == itemID, item.contextID == contextID,
                  item.deviceID == probe.deviceID, item.ready, nativeFirebaseWriteDigest(item.deviceName) == deviceNameDigest,
                  case .text(let text) = item.content else { return false }
            return nativeFirebaseWriteDigest(text) == resultDigest
        }
    }
}

@MainActor
protocol NativeFirebaseWriteReceiptStorage: AnyObject {
    func receipt(for key: String) throws -> NativeFirebaseWriteReceipt?
    func reserve(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws -> Bool
    func clear(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws
}

func nativeFirebaseWriteDigest(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
}

func isLowercaseSHA256Hex(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}

func nativeFirebaseWriteScopeKey(origin: String, owner: String, installationID: String) -> String {
    nativeFirebaseWriteDigest([origin, owner, installationID].joined(separator: "\0"))
}

/// This-device, non-syncing data-protection Keychain. A receipt is reserved
/// before handing anything to the SDK; a crash before actual dispatch remains
/// conservatively read-only on relaunch until an exact result is visible.
@MainActor
final class NativeFirebaseWriteKeychain: NativeFirebaseWriteReceiptStorage {
    nonisolated static func query(_ key: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.multidevicecontext.ipad.native-firebase-write.v1",
         kSecAttrAccount as String: key,
         kSecAttrSynchronizable as String: false,
         kSecUseDataProtectionKeychain as String: true]
    }

    nonisolated static var attributes: [String: Any] {
        [kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
    }

    /// Legacy readback can preserve or clear old evidence; it never
    /// produces the versioned admitted state needed for a new reservation.
    nonisolated static var idleMarker: Data { Data("MDC-FIREBASE-WRITE-IDLE-v2".utf8) }

    nonisolated static func decodeStored(_ bytes: Data?, key: String? = nil) throws -> NativeFirebaseWriteReceipt? {
        switch try NativeFirebaseWriteState.decode(bytes, key: key) {
        case .legacyIdle, .admittedIdle: return nil
        case let .legacyPending(receipt), let .admittedPending(_, receipt): return receipt
        case .fresh, .enabling: throw NativeFirebaseWriteSession.Failure.unavailable
        }
    }

    private func bytes(for key: String) throws -> Data? {
        var query = Self.query(key)
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = item as? Data else {
            throw NativeFirebaseWriteSession.Failure.unavailable
        }
        return bytes
    }

    func receipt(for key: String) throws -> NativeFirebaseWriteReceipt? {
        try Self.decodeStored(bytes(for: key), key: key)
    }

    func reserve(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws -> Bool {
        guard receipt.valid else { throw NativeFirebaseWriteSession.Failure.unavailable }
        // These journal operations remain synchronous on the main actor.
        // This slice does not implement a Keychain first-enable store.
        let state = try NativeFirebaseWriteState.decode(bytes(for: key), key: key)
        switch state {
        case .legacyIdle, .fresh, .enabling: throw NativeFirebaseWriteSession.Failure.unavailable
        default: break
        }
        guard let next = state.reserving(receipt) else { return false }
        try update(next.encode(key: key), for: key)
        return true
    }

    func clear(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws {
        let state = try NativeFirebaseWriteState.decode(bytes(for: key), key: key)
        guard let next = state.clearing(receipt) else { throw NativeFirebaseWriteSession.Failure.outcomeUnknown }
        try update(next.encode(key: key), for: key)
    }

    private func update(_ bytes: Data, for key: String) throws {
        let status = SecItemUpdate(Self.query(key) as CFDictionary, [kSecValueData as String: bytes] as CFDictionary)
        guard status == errSecSuccess else { throw NativeFirebaseWriteSession.Failure.unavailable }
    }
}

@MainActor
public final class NativeFirebaseWriteSession {
    public enum Failure: Error, Equatable { case invalidInput, denied, authorityRevoked, unavailable, busy, stale, conflict, outcomeUnknown }

    private let session: NativeFirebaseSession
    private let driver: any NativeFirebaseWriteDriver
    private let apiOrigin: String
    private let receipts: any NativeFirebaseWriteReceiptStorage
    private let revalidate: @MainActor (InstallationSessionResult, String) async throws -> InstallationDevice
    private var active: NativeFirebaseWriteLease?
    private var lastPolicy: (grant: FirebaseVerifiedGrant, device: InstallationDevice)?

    public convenience init(session: NativeFirebaseSession, control: NativeMdcControlPlane,
                            driver: any NativeFirebaseWriteDriver) {
        self.init(session: session, driver: driver, apiOrigin: control.origin.absoluteString,
                  receipts: NativeFirebaseWriteKeychain()) { installation, bearer in
            try await control.revalidate(installation: installation, firebaseBearer: bearer)
        }
    }

    init(session: NativeFirebaseSession, driver: any NativeFirebaseWriteDriver, apiOrigin: String,
         receipts: any NativeFirebaseWriteReceiptStorage,
         revalidate: @escaping @MainActor (InstallationSessionResult, String) async throws -> InstallationDevice) {
        self.session = session
        self.driver = driver
        self.apiOrigin = apiOrigin
        self.receipts = receipts
        self.revalidate = revalidate
    }

    /// Native coordinator must call this before sign-out, session replacement or suspension.
    public func invalidate() { active?.close() }

    /// Call only from an explicit user review action. The admission callback
    /// originates in the native foreground/bundle gate, never in the renderer.
    /// No path through this method can arm a transaction or send a mutation.
    public func reconcilePending(installation: InstallationSessionResult,
                                 nativeAdmission: @escaping @MainActor @Sendable () -> Bool) async throws -> NativeFirebasePendingWriteReview {
        try Task.checkCancellation()
        guard nativeAdmission() else { throw Failure.unavailable }
        guard active == nil else { throw Failure.busy }
        guard let grant = session.currentGrant else { throw Failure.unavailable }
        do { try installation.requireSignedFirebaseGrant(uid: grant.uid, mdcDeviceId: grant.mdcDeviceId) }
        catch { throw Failure.authorityRevoked }
        let epoch = session.generation
        let lease = NativeFirebaseWriteLease()
        active = lease
        defer { lease.close(); active = nil }
        let require: @MainActor @Sendable () throws -> Void = { [weak self] in
            try Task.checkCancellation()
            try lease.requireActive()
            guard nativeAdmission(), let self, self.active === lease, self.session.generation == epoch,
                  self.session.currentGrant == grant else { throw Failure.stale }
        }
        return try await withTaskCancellationHandler {
            let device = try await policy(installation, grant: grant, require: require)
            let key = receiptKey(grant)
            guard let receipt = try readReceipt(key) else { return .noPending }
            guard let evidence = receipt.evidence else { return .legacyReceipt }
            let probe = NativeFirebaseWriteProbe(contextID: evidence.contextID, itemID: evidence.itemID,
                uid: grant.uid, deviceID: grant.mdcDeviceId, mode: device.mode, authorize: require)
            let observed: NativeFirebaseWriteObservation
            do {
                try require()
                observed = try await driver.observePending(probe)
                try require()
            } catch {
                try require()
                if error as? Failure == .authorityRevoked { throw Failure.authorityRevoked }
                return .unconfirmed
            }
            let latest = try await policy(installation, grant: grant, require: require)
            try require()
            guard samePolicy(device, latest), !observed.fromCache, !observed.hasPendingWrites,
                  evidence.isConfirmed(by: observed, probe: probe, deviceNameDigest: receipt.deviceNameDigest) else {
                return .unconfirmed
            }
            do { try receipts.clear(receipt, for: key) }
            catch { throw Failure.unavailable }
            return .confirmed
        } onCancel: { lease.close() }
    }

    public func execute(_ command: NativeFirebaseWriteCommand, installation: InstallationSessionResult) async throws -> NativeFirebaseWriteResult {
        try Task.checkCancellation()
        guard command.valid else { throw Failure.invalidInput }
        guard active == nil else { throw Failure.busy }
        guard let grant = session.currentGrant else { throw Failure.unavailable }
        do { try installation.requireSignedFirebaseGrant(uid: grant.uid, mdcDeviceId: grant.mdcDeviceId) }
        catch { throw Failure.authorityRevoked }
        let epoch = session.generation
        let lease = NativeFirebaseWriteLease()
        active = lease
        defer { lease.close(); active = nil }
        return try await withTaskCancellationHandler {
            try await execute(command, installation: installation, grant: grant, epoch: epoch, lease: lease)
        } onCancel: { lease.close() }
    }

    private func execute(_ command: NativeFirebaseWriteCommand, installation: InstallationSessionResult,
                         grant: FirebaseVerifiedGrant, epoch: UUID, lease: NativeFirebaseWriteLease) async throws -> NativeFirebaseWriteResult {
        let require: @MainActor @Sendable () throws -> Void = { [weak self] in
            try Task.checkCancellation()
            try lease.requireActive()
            guard let self, self.active === lease, self.session.generation == epoch,
                  self.session.currentGrant == grant else { throw Failure.stale }
        }
        let device = try await policy(installation, grant: grant, require: require)
        // A single outstanding command fences the installation after relaunch,
        // even if a renderer has lost its old draft and invents new UUIDs.
        let location = receiptKey(grant)
        // A normal submit never clears or replays an unresolved command,
        // including legacy receipts and requests repeating the same UUIDs.
        guard try readReceipt(location) == nil else { throw Failure.outcomeUnknown }
        let fingerprint = command.fingerprint
        let nameDigest = nativeFirebaseWriteDigest(device.name)
        let request = NativeFirebasePreparedWrite(command: command, grant: grant, mode: device.mode,
            itemDeviceName: device.name, expectedDeviceNameDigest: nameDigest,
            lease: lease, authorize: require)
        let before = try await observe(request)
        if request.isConfirmed(by: before) { return .unchanged }
        try request.validateNewWrite(using: before)
        let receipt = NativeFirebaseWriteReceipt(commandDigest: fingerprint, deviceNameDigest: nameDigest,
                                                 evidence: .init(command))
        let reserved: Bool
        do { reserved = try receipts.reserve(receipt, for: location) }
        catch { throw Failure.unavailable }
        guard reserved else { throw Failure.outcomeUnknown }
        var acknowledged = false
        do {
            // Another writer may already have confirmed and cleared its
            // reservation between our first observation and our reservation.
            let exclusiveBefore = try await observe(request)
            if request.isConfirmed(by: exclusiveBefore) {
                try receipts.clear(receipt, for: location)
                return .unchanged
            }
            try request.validateNewWrite(using: exclusiveBefore)
            let current = try await policy(installation, grant: grant, require: require)
            guard samePolicy(device, current) else { throw Failure.denied }
            try lease.arm()
            try request.requireCurrent()
            try await driver.commit(request)
            try request.requireCurrent()
            guard lease.mayHaveMutated else { throw Failure.unavailable }
            acknowledged = true
        } catch {
            if !lease.mayHaveMutated {
                do { try receipts.clear(receipt, for: location) }
                catch { throw Failure.outcomeUnknown }
                try require()
                throw error as? Failure ?? Failure.unavailable
            }
            // Even a refused/failed acknowledgement may follow actual commit.
        }
        do {
            try require()
            let observed = try await observe(request)
            let after = try await policy(installation, grant: grant, require: require)
            let matches = acknowledged ? request.isConfirmed(by: observed)
                : receipt.evidence?.isConfirmed(by: observed, probe: request.probe,
                                                deviceNameDigest: receipt.deviceNameDigest) == true
            guard samePolicy(device, after), matches else { throw Failure.outcomeUnknown }
            try receipts.clear(receipt, for: location)
            return .applied
        } catch {
            if error as? Failure == .authorityRevoked, session.generation == epoch,
               session.currentGrant == grant { try? session.signOut() }
            throw Failure.outcomeUnknown
        }
    }

    private func receiptKey(_ grant: FirebaseVerifiedGrant) -> String {
        nativeFirebaseWriteScopeKey(origin: apiOrigin, owner: grant.uid, installationID: grant.mdcDeviceId)
    }

    private func readReceipt(_ location: String) throws -> NativeFirebaseWriteReceipt? {
        do {
            let receipt = try receipts.receipt(for: location)
            guard receipt?.valid != false else { throw Failure.unavailable }
            return receipt
        } catch { throw Failure.unavailable }
    }

    private func observe(_ request: NativeFirebasePreparedWrite) async throws -> NativeFirebaseWriteObservation {
        do {
            try request.requireCurrent()
            let result = try await driver.observe(request)
            try request.requireCurrent()
            guard !result.fromCache, !result.hasPendingWrites else { throw Failure.unavailable }
            return result
        } catch {
            try request.requireCurrent()
            if error as? NativeFirebaseSession.Failure == .invalidGrant { throw Failure.authorityRevoked }
            throw error as? Failure ?? Failure.unavailable
        }
    }

    private func policy(_ installation: InstallationSessionResult, grant: FirebaseVerifiedGrant,
                        require: @MainActor () throws -> Void) async throws -> InstallationDevice {
        do {
            try require()
            let bearer = try await session.deviceAuthorizationBearer()
            try require()
            let device = try await revalidate(installation, bearer)
            try require()
            guard device.id == grant.mdcDeviceId, device.platform == "ios",
                  device.version >= installation.device.version,
                  device.version != installation.device.version || device.mode == installation.device.mode,
                  (1...80).contains(device.name.utf16.count) else { throw Failure.authorityRevoked }
            if let lastPolicy, lastPolicy.grant == grant {
                guard device.version >= lastPolicy.device.version,
                      device.version != lastPolicy.device.version || samePolicy(lastPolicy.device, device) else { throw Failure.authorityRevoked }
            }
            lastPolicy = (grant, device)
            return device
        } catch {
            // Invalid SDK claims can themselves clear the captured Firebase
            // epoch. Report loss of authority, not a denial of a target.
            if error as? NativeFirebaseSession.Failure == .invalidGrant { throw Failure.authorityRevoked }
            try require()
            if error as? NativeMdcControlPlane.Failure == .denied { throw Failure.authorityRevoked }
            throw error as? Failure ?? Failure.unavailable
        }
    }

    private func samePolicy(_ lhs: InstallationDevice, _ rhs: InstallationDevice) -> Bool {
        // Device rename is intentionally not an access-version change. Freeze
        // this operation's chosen name separately for exact item reconciliation.
        lhs.id == rhs.id && lhs.platform == rhs.platform && lhs.mode == rhs.mode && lhs.version == rhs.version
    }
}
