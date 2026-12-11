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
              writeDigest(item.deviceName) == expectedDeviceNameDigest,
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
    func commit(_ request: NativeFirebasePreparedWrite) async throws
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

    init(commandDigest: String, deviceNameDigest: String) {
        version = 1
        reservation = UUID()
        self.commandDigest = commandDigest
        self.deviceNameDigest = deviceNameDigest
    }

    var valid: Bool {
        version == 1 && [commandDigest, deviceNameDigest].allSatisfy {
            $0.utf8.count == 64 && $0.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
        }
    }
}

@MainActor
protocol NativeFirebaseWriteReceiptStorage: AnyObject {
    func receipt(for key: String) throws -> NativeFirebaseWriteReceipt?
    func reserve(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws -> Bool
    func clear(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws
}

private func writeDigest(_ value: String) -> String {
    SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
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

    func receipt(for key: String) throws -> NativeFirebaseWriteReceipt? {
        var query = Self.query(key)
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let bytes = item as? Data, (1...512).contains(bytes.count),
              let receipt = try? JSONDecoder().decode(NativeFirebaseWriteReceipt.self, from: bytes), receipt.valid else {
            throw NativeFirebaseWriteSession.Failure.unavailable
        }
        return receipt
    }

    func reserve(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws -> Bool {
        guard receipt.valid else { throw NativeFirebaseWriteSession.Failure.unavailable }
        let bytes = try JSONEncoder().encode(receipt)
        let attributes = Self.query(key).merging(Self.attributes) { _, rhs in rhs }
            .merging([kSecValueData as String: bytes]) { _, rhs in rhs }
        let status = SecItemAdd(attributes as CFDictionary, nil)
        if status == errSecDuplicateItem { return false }
        guard status == errSecSuccess else { throw NativeFirebaseWriteSession.Failure.unavailable }
        return true
    }

    func clear(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws {
        // The application is the only Keychain access group for this service.
        // Compare and remove synchronously on the main actor; never delete a
        // different reservation or silently recover malformed Keychain state.
        guard let stored = try self.receipt(for: key) else { return }
        guard stored == receipt else { throw NativeFirebaseWriteSession.Failure.outcomeUnknown }
        let status = SecItemDelete(Self.query(key) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw NativeFirebaseWriteSession.Failure.unavailable
        }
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
        let location = writeDigest([apiOrigin, grant.uid, grant.mdcDeviceId].joined(separator: "\0"))
        let outstanding: NativeFirebaseWriteReceipt?
        do { outstanding = try receipts.receipt(for: location) }
        catch { throw Failure.unavailable }
        let fingerprint = command.fingerprint
        if let outstanding, outstanding.commandDigest != fingerprint { throw Failure.outcomeUnknown }
        let nameDigest = writeDigest(device.name)
        let request = NativeFirebasePreparedWrite(command: command, grant: grant, mode: device.mode,
            itemDeviceName: device.name, expectedDeviceNameDigest: outstanding?.deviceNameDigest ?? nameDigest,
            lease: lease, authorize: require)
        let before: NativeFirebaseWriteObservation
        do {
            before = try await observe(request)
        } catch {
            if outstanding != nil { throw Failure.outcomeUnknown }
            throw error
        }
        if request.isConfirmed(by: before) {
            if let outstanding {
                do { try receipts.clear(outstanding, for: location) }
                catch { throw Failure.outcomeUnknown }
            }
            return .unchanged
        }
        // Never retry a mutation after dispatch with an unconfirmed outcome.
        guard outstanding == nil else { throw Failure.outcomeUnknown }
        try request.validateNewWrite(using: before)
        let receipt = NativeFirebaseWriteReceipt(commandDigest: fingerprint, deviceNameDigest: nameDigest)
        let reserved: Bool
        do { reserved = try receipts.reserve(receipt, for: location) }
        catch { throw Failure.unavailable }
        guard reserved else { throw Failure.outcomeUnknown }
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
            guard samePolicy(device, after), request.isConfirmed(by: observed) else { throw Failure.outcomeUnknown }
            try receipts.clear(receipt, for: location)
            return .applied
        } catch {
            if error as? Failure == .authorityRevoked, session.generation == epoch,
               session.currentGrant == grant { try? session.signOut() }
            throw Failure.outcomeUnknown
        }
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
