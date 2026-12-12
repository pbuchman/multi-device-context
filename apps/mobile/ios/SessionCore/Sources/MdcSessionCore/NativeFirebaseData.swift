import Foundation

/// Only issued after agreeing SDK and authoritative backend installation state.
public struct NativeFirebaseScope: Sendable {
    public let uid: String
    public let deviceID: String
    public let mode: InstallationDevice.Mode
    private let authorize: @MainActor @Sendable () throws -> Void

    fileprivate init(grant: FirebaseVerifiedGrant, mode: InstallationDevice.Mode,
                     authorize: @escaping @MainActor @Sendable () throws -> Void) {
        uid = grant.uid
        deviceID = grant.mdcDeviceId
        self.mode = mode
        self.authorize = authorize
    }

    /// Check again immediately before dispatch if the driver suspended to
    /// obtain an SDK credential. This does not expose a credential.
    @MainActor public func requireCurrent() throws { try authorize() }
}

public struct NativeFirebaseRead<Record: Sendable>: Sendable {
    public let records: [Record]
    public let fromCache: Bool
    public let hasPendingWrites: Bool

    public init(records: [Record], fromCache: Bool = false, hasPendingWrites: Bool = false) {
        self.records = records
        self.fromCache = fromCache
        self.hasPendingWrites = hasPendingWrites
    }
}

/// Typed cloud data. Infrastructure records, account identifiers and SDK
/// credentials are not part of this projection.
public struct NativeFirebaseContext: Codable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let originDeviceID: String?
    public let createdAt: Int64
    public let updatedAt: Int64
    public let pinnedAt: Int64?
    public let ready: Bool?

    public init(id: String, title: String, originDeviceID: String?, createdAt: Int64, updatedAt: Int64,
                pinnedAt: Int64? = nil, ready: Bool? = nil) {
        self.id = id
        self.title = title
        self.originDeviceID = originDeviceID
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.pinnedAt = pinnedAt
        self.ready = ready
    }

    fileprivate var valid: Bool {
        NativeFirebaseIdentifiers.uuid(id) &&
            (originDeviceID.map(NativeFirebaseIdentifiers.uuid) ?? true) &&
            !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && title.utf16.count <= 160 &&
            createdAt >= 0 && updatedAt >= 0 && (pinnedAt ?? 0) >= 0
    }
}

public enum NativeFirebaseItemContent: Codable, Equatable, Sendable {
    case text(String)
    case code(String)
    /// Metadata only: no URL, storage path or credential is carried.
    case attachment(name: String, contentType: String, size: Int)

    var isValid: Bool {
        switch self {
        case .text(let value), .code(let value):
            return !value.isEmpty && value.utf8.count <= 262_144
        case let .attachment(name, type, size):
            return !name.isEmpty && name.utf16.count <= 255 &&
                name.unicodeScalars.allSatisfy { !CharacterSet.controlCharacters.contains($0) && $0 != "/" && $0 != "\\" } &&
                type.utf8.count <= 255 &&
                type.range(of: "^[!#$%&'*+.^_`|~0-9A-Za-z-]+/[!#$%&'*+.^_`|~0-9A-Za-z-]+$", options: .regularExpression) != nil &&
                (1...104_857_600).contains(size)
        }
    }

    fileprivate var projectedBytes: Int {
        switch self {
        case .text(let value), .code(let value): return value.utf8.count
        case let .attachment(name, type, _): return name.utf8.count + type.utf8.count
        }
    }
}

public enum NativeFirebaseVoiceTranscription: Codable, Equatable, Sendable {
    case queued
    case processing
    case completed(String)
    case failed(retryable: Bool)
}

public struct NativeFirebaseItem: Codable, Equatable, Sendable {
    public let id: String
    public let contextID: String
    public let deviceID: String
    public let deviceName: String
    public let createdAt: Int64
    public let ready: Bool
    public let content: NativeFirebaseItemContent
    public let voiceNote: Bool
    public let durationMS: Int?
    public let transcription: NativeFirebaseVoiceTranscription?

    public init(id: String, contextID: String, deviceID: String, deviceName: String,
                createdAt: Int64, ready: Bool, content: NativeFirebaseItemContent,
                voiceNote: Bool = false, durationMS: Int? = nil, transcription: NativeFirebaseVoiceTranscription? = nil) {
        self.id = id
        self.contextID = contextID
        self.deviceID = deviceID
        self.deviceName = deviceName
        self.createdAt = createdAt
        self.ready = ready
        self.content = content
        self.voiceNote = voiceNote
        self.durationMS = durationMS
        self.transcription = transcription
    }

    fileprivate var valid: Bool {
        NativeFirebaseIdentifiers.uuid(id) && NativeFirebaseIdentifiers.uuid(contextID) &&
            NativeFirebaseIdentifiers.uuid(deviceID) &&
            !deviceName.isEmpty && deviceName.utf16.count <= 80 && createdAt >= 0 && content.isValid
    }
}

/// Fixed Firestore reader methods. Implementations must request only server
/// results, enforce the given scope in the query, check it after authentication
/// just before dispatch, and return source metadata.
@MainActor
public protocol NativeFirebaseDataDriver: AnyObject {
    func readContexts(scope: NativeFirebaseScope) async throws -> NativeFirebaseRead<NativeFirebaseContext>
    func readContext(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseContext>
    func readItems(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseItem>
}

/// Read-only first native data slice, with no durable cache, raw document/path
/// query, arbitrary network access, or renderer-provided authority.
@MainActor
public final class NativeFirebaseDataSession {
    public enum Failure: Error, Equatable {
        case unavailable, invalidScope, invalidRecord, oversized, stale
    }

    public static let maximumRecords = 200
    public static let maximumProjectedItemBytes = 4 * 1_024 * 1_024
    private struct Binding {
        let revision: UUID
        let generation: UUID
        let scope: NativeFirebaseScope
    }

    private let session: NativeFirebaseSession
    private let driver: any NativeFirebaseDataDriver
    private var binding: Binding?
    private var lastPolicy: (grant: FirebaseVerifiedGrant, version: Int, mode: InstallationDevice.Mode)?

    public init(session: NativeFirebaseSession, driver: any NativeFirebaseDataDriver) {
        self.session = session
        self.driver = driver
    }

    /// The caller obtains verifiedDevice from the authoritative native
    /// GET /api/device. Neither cached installation state nor UI input qualifies.
    public func activate(installation: InstallationSessionResult, verifiedDevice: InstallationDevice) throws {
        invalidate()
        try Task.checkCancellation()
        guard let grant = session.currentGrant else { throw Failure.unavailable }
        do { try installation.requireSignedFirebaseGrant(uid: grant.uid, mdcDeviceId: grant.mdcDeviceId) }
        catch { throw Failure.invalidScope }
        guard verifiedDevice.id == grant.mdcDeviceId,
              verifiedDevice.platform == "ios",
              verifiedDevice.version >= installation.device.version,
              verifiedDevice.version != installation.device.version || verifiedDevice.mode == installation.device.mode else {
            throw Failure.invalidScope
        }
        if let latest = lastPolicy, latest.grant == grant {
            guard verifiedDevice.version >= latest.version,
                  verifiedDevice.version != latest.version || verifiedDevice.mode == latest.mode else {
                throw Failure.invalidScope
            }
        }
        let revision = UUID()
        let generation = session.generation
        let scope = NativeFirebaseScope(grant: grant, mode: verifiedDevice.mode) { [weak self] in
            try Task.checkCancellation()
            guard let self, self.binding?.revision == revision, self.session.generation == generation,
                  self.session.currentGrant == grant else { throw Failure.stale }
        }
        lastPolicy = (grant, verifiedDevice.version, verifiedDevice.mode)
        binding = .init(revision: revision, generation: generation, scope: scope)
    }

    public func invalidate() { binding = nil }

    public func refreshContexts() async throws -> [NativeFirebaseContext] {
        let binding = try accessible()
        let records = try await read(binding) { try await driver.readContexts(scope: binding.scope) }
        try checkContexts(records, scope: binding.scope)
        return records.sorted { $0.updatedAt == $1.updatedAt ? $0.id < $1.id : $0.updatedAt > $1.updatedAt }
    }

    public func refreshItems(contextID: String) async throws -> [NativeFirebaseItem] {
        guard NativeFirebaseIdentifiers.uuid(contextID) else { throw Failure.invalidScope }
        let binding = try accessible()
        let parents = try await read(binding) { try await driver.readContext(scope: binding.scope, contextID: contextID) }
        guard parents.count == 1, parents[0].id == contextID else { throw Failure.invalidScope }
        try checkContexts(parents, scope: binding.scope)
        let items = try await read(binding) { try await driver.readItems(scope: binding.scope, contextID: contextID) }
        guard items.allSatisfy({ $0.valid && $0.contextID == contextID }),
              Set(items.map(\.id)).count == items.count else { throw Failure.invalidRecord }
        guard items.reduce(0, { $0 + $1.content.projectedBytes }) <= Self.maximumProjectedItemBytes else {
            throw Failure.oversized
        }
        return items.sorted { $0.createdAt == $1.createdAt ? $0.id < $1.id : $0.createdAt < $1.createdAt }
    }

    private func checkContexts(_ records: [NativeFirebaseContext], scope: NativeFirebaseScope) throws {
        guard records.allSatisfy(\.valid), Set(records.map(\.id)).count == records.count else {
            throw Failure.invalidRecord
        }
        guard scope.mode != .own || records.allSatisfy({ $0.originDeviceID == scope.deviceID }) else {
            throw Failure.invalidScope
        }
    }

    private func accessible() throws -> Binding {
        try Task.checkCancellation()
        guard let binding, binding.generation == session.generation, session.currentGrant != nil else {
            throw Failure.unavailable
        }
        return binding
    }

    private func check(_ current: Binding) throws {
        try Task.checkCancellation()
        guard binding?.revision == current.revision, current.generation == session.generation,
              session.currentGrant != nil else { throw Failure.stale }
    }

    private func read<Record: Sendable>(
        _ current: Binding,
        perform: () async throws -> NativeFirebaseRead<Record>
    ) async throws -> [Record] {
        try check(current)
        do {
            let response = try await perform()
            try check(current)
            guard !response.fromCache, !response.hasPendingWrites else { throw Failure.unavailable }
            guard response.records.count <= Self.maximumRecords else { throw Failure.oversized }
            return response.records
        } catch {
            try check(current)
            throw error as? Failure ?? Failure.unavailable
        }
    }
}
