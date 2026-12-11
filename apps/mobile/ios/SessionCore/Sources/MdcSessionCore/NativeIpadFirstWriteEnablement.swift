import Foundation

/// One versioned slot per origin/owner/device, shared with the existing write
/// journal. A trusted future enrollment flow must prove and seed `fresh`;
/// absence is never a phase and this module has no storage-add path.
enum NativeFirebaseWriteState: Equatable, Sendable {
    case legacyIdle
    case legacyPending(NativeFirebaseWriteReceipt)
    case fresh(proofDigest: String)
    case enabling(proofDigest: String, operationID: String)
    case admittedIdle(admissionID: String)
    case admittedPending(admissionID: String, receipt: NativeFirebaseWriteReceipt)

    private struct Envelope: Codable {
        enum Phase: String, Codable { case fresh, enabling, admittedIdle, admittedPending }
        let version: Int
        let key: String
        let phase: Phase
        var proofDigest: String?
        var operationID: String?
        var admissionID: String?
        var receipt: NativeFirebaseWriteReceipt?

        func encode() throws -> Data {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .sortedKeys
            return try encoder.encode(self)
        }
    }

    static func decode(_ bytes: Data?, key: String?) throws -> Self {
        guard let bytes, (1...1536).contains(bytes.count) else { throw NativeFirebaseWriteSession.Failure.unavailable }
        if bytes == NativeFirebaseWriteKeychain.idleMarker { return .legacyIdle }
        if bytes.count <= 768, let receipt = decodeLegacy(bytes) {
            return .legacyPending(receipt)
        }
        guard let key, validWriteDigest(key), let envelope = try? JSONDecoder().decode(Envelope.self, from: bytes),
              envelope.version == 3, envelope.key == key else { throw NativeFirebaseWriteSession.Failure.unavailable }
        let state: Self
        switch envelope.phase {
        case .fresh:
            guard let digest = envelope.proofDigest, validWriteDigest(digest) else { throw NativeFirebaseWriteSession.Failure.unavailable }
            state = .fresh(proofDigest: digest)
        case .enabling:
            guard let digest = envelope.proofDigest, validWriteDigest(digest),
                  let op = envelope.operationID, NativeIpadFirstWriteEnablement.canonicalSecret(op) else {
                throw NativeFirebaseWriteSession.Failure.unavailable
            }
            state = .enabling(proofDigest: digest, operationID: op)
        case .admittedIdle:
            guard let id = envelope.admissionID, NativeFirebaseIdentifiers.uuid(id) else { throw NativeFirebaseWriteSession.Failure.unavailable }
            state = .admittedIdle(admissionID: id)
        case .admittedPending:
            guard let id = envelope.admissionID, NativeFirebaseIdentifiers.uuid(id),
                  let receipt = envelope.receipt, receipt.valid else { throw NativeFirebaseWriteSession.Failure.unavailable }
            state = .admittedPending(admissionID: id, receipt: receipt)
        }
        // Canonical bytes rule out extra/duplicated fields and phase confusion.
        guard try state.encode(key: key) == bytes else { throw NativeFirebaseWriteSession.Failure.unavailable }
        return state
    }

    private static func decodeLegacy(_ bytes: Data) -> NativeFirebaseWriteReceipt? {
        guard let fields = try? UniqueJSONObject.parse(bytes),
              let receipt = try? JSONDecoder().decode(NativeFirebaseWriteReceipt.self, from: bytes),
              receipt.valid else { return nil }
        // Historical encoders did not fix the key order. Validate exact keys
        // instead of requiring a new serialization of these durable receipts.
        let rootKeys: Set<String> = ["version", "reservation", "commandDigest", "deviceNameDigest"]
        guard let evidence = receipt.evidence else { return Set(fields.keys) == rootKeys ? receipt : nil }
        guard Set(fields.keys) == rootKeys.union(["evidence"]),
              let evidenceFields = fields["evidence"] as? [String: Any] else { return nil }
        let baseKeys: Set<String> = ["kind", "contextID", "resultDigest"]
        let evidenceKeys: Set<String>
        switch evidence.kind {
        case .create: evidenceKeys = baseKeys.union(["itemID", "createTitleDigest", "createManualTitle"])
        case .reply: evidenceKeys = baseKeys.union(["itemID"])
        case .rename: evidenceKeys = baseKeys
        }
        return Set(evidenceFields.keys) == evidenceKeys ? receipt : nil
    }

    func encode(key: String) throws -> Data {
        guard validWriteDigest(key) else { throw NativeFirebaseWriteSession.Failure.unavailable }
        var envelope: Envelope
        switch self {
        case .legacyIdle: return NativeFirebaseWriteKeychain.idleMarker
        case let .legacyPending(receipt): return try JSONEncoder().encode(receipt)
        case let .fresh(digest):
            envelope = Envelope(version: 3, key: key, phase: .fresh, proofDigest: digest)
        case let .enabling(digest, op):
            envelope = Envelope(version: 3, key: key, phase: .enabling, proofDigest: digest, operationID: op)
        case let .admittedIdle(id):
            envelope = Envelope(version: 3, key: key, phase: .admittedIdle, admissionID: id)
        case let .admittedPending(id, receipt):
            envelope = Envelope(version: 3, key: key, phase: .admittedPending, admissionID: id, receipt: receipt)
        }
        return try envelope.encode()
    }

    func reserving(_ receipt: NativeFirebaseWriteReceipt) -> Self? {
        guard receipt.valid, case let .admittedIdle(id) = self else { return nil }
        return .admittedPending(admissionID: id, receipt: receipt)
    }

    func clearing(_ receipt: NativeFirebaseWriteReceipt) -> Self? {
        switch self {
        case .legacyPending(let stored) where stored == receipt: return .legacyIdle
        case .admittedPending(let id, let stored) where stored == receipt: return .admittedIdle(admissionID: id)
        default: return nil
        }
    }
}

/// A future implementation must provide durable, atomic replacement of the
/// exact tagged bytes for this key, and must never add/recreate an absent slot.
@MainActor
protocol NativeIpadFirstWriteStore: AnyObject {
    func read(key: String) throws -> Data?
    func replace(key: String, expected: Data, with replacement: Data) throws -> Bool
}

/// Fixture-only port in this slice. Future native control must use the exact
/// provided scope/operation at the fixed endpoint and bind its bounded 200
/// response to that call; it must invoke authorize immediately before sending,
/// even if acquiring verified native credentials first suspends.
@MainActor
protocol NativeIpadFirstWriteControl: AnyObject {
    func policy(for scope: NativeIpadFirstWriteEnablement.Scope) async throws -> InstallationDevice
    func admit(_ request: NativeIpadFirstWriteEnablement.Request,
               authorize: @MainActor @Sendable () throws -> Void) async throws -> NativeIpadFirstWriteEnablement.Acknowledgment
}

/// Unwired: there is no app, WK bridge, Keychain-provisioning or HTTP call site.
@MainActor
final class NativeIpadFirstWriteEnablement {
    struct Scope: Equatable, Sendable {
        let origin: String
        let owner: String
        let installationID: String
        let key: String

        init(origin: String, owner: String, installationID: String) throws {
            guard let url = URL(string: origin), let host = url.host, host.contains("."),
                  host.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 46 }),
                  origin == "https://\(host)",
                  (1...128).contains(owner.utf8.count),
                  owner.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) ||
                      (97...122).contains($0) || $0 == 45 || $0 == 95 }),
                  NativeFirebaseIdentifiers.uuid(installationID) else { throw Failure.unavailable }
            self.origin = origin
            self.owner = owner
            self.installationID = installationID
            key = nativeFirebaseWriteScopeKey(origin: origin, owner: owner, installationID: installationID)
        }
    }

    /// Trusted native context, not caller/renderer input. Rotate the epoch on
    /// any sign-out, authority replacement or loss of foreground/opt-in, even
    /// when the same account or foreground state later becomes current again.
    struct Context: Equatable, Sendable {
        let scope: Scope
        let epoch: UUID
        let bundleOptIn: Bool
        let foregroundActive: Bool

        var admittedByNativeGate: Bool {
            NativeIpadWriteAdmission.permits(bundleOptIn: bundleOptIn, foregroundActive: foregroundActive)
        }
    }

    struct Request: Sendable {
        let scope: Scope
        let operationID: String
        let proof: InstallationProof
        let exchange: UUID
    }

    /// The transport assigns the local exchange tag from the request whose
    /// HTTPS response it awaited. It is not sent to or trusted from the server.
    struct Acknowledgment: Sendable {
        let exchange: UUID
        let body: Data
    }

    enum Intent { case start, resume }
    enum Result: Equatable { case enabled, alreadyEnabled }
    enum Failure: Error, Equatable { case unavailable, ineligible, busy, stale, invalidAcknowledgment }

    private let scope: Scope
    private let proof: InstallationProof
    private let store: any NativeIpadFirstWriteStore
    private let control: any NativeIpadFirstWriteControl
    private let current: @MainActor () -> Context?
    private let generateOperation: @MainActor () throws -> String
    private var active = false

    init(scope: Scope, proof: InstallationProof, store: any NativeIpadFirstWriteStore,
         control: any NativeIpadFirstWriteControl, current: @escaping @MainActor () -> Context?,
         generateOperation: @escaping @MainActor () throws -> String) {
        self.scope = scope
        self.proof = proof
        self.store = store
        self.control = control
        self.current = current
        self.generateOperation = generateOperation
    }

    /// Only a new explicit native foreground action can start or resume. No
    /// task, transport error, launch or pending-receipt read initiates a retry.
    func enable(_ intent: Intent) async throws -> Result {
        try Task.checkCancellation()
        guard let context = current(), context.scope == scope, context.admittedByNativeGate else {
            throw Failure.unavailable
        }
        guard !active else { throw Failure.busy }
        active = true
        defer { active = false }
        let requireCurrent: @MainActor @Sendable () throws -> Void = {
            try Task.checkCancellation()
            guard self.current() == context else { throw Failure.stale }
        }
        guard proof.deviceId == scope.installationID, Self.canonicalSecret(proof.credential) else { throw Failure.ineligible }
        guard let bytes = try readBytes(),
              let phase = try? NativeFirebaseWriteState.decode(bytes, key: scope.key) else { throw Failure.unavailable }
        let proofDigest = nativeFirebaseWriteDigest(proof.credential)
        let existingOperation: String?
        switch (intent, phase) {
        case let (.start, .fresh(storedProof)) where storedProof == proofDigest:
            existingOperation = nil
        case let (.resume, .enabling(storedProof, operationID)) where storedProof == proofDigest:
            existingOperation = operationID
        case (_, .admittedIdle):
            try await requireLivePolicy(requireCurrent)
            guard try readBytes() == bytes else { throw Failure.stale }
            return .alreadyEnabled
        case (.start, .fresh), (.resume, .enabling): throw Failure.ineligible
        default: throw Failure.unavailable
        }

        try await requireLivePolicy(requireCurrent)
        let operation: String
        let enablingBytes: Data
        if let existingOperation {
            operation = existingOperation
            enablingBytes = bytes
        } else {
            operation = try generateOperation()
            guard Self.canonicalSecret(operation) else { throw Failure.unavailable }
            enablingBytes = try NativeFirebaseWriteState.enabling(proofDigest: proofDigest, operationID: operation)
                .encode(key: scope.key)
            try requireCurrent()
            try replace(bytes, with: enablingBytes)
        }
        let authorize: @MainActor @Sendable () throws -> Void = {
            try requireCurrent()
            guard try self.readBytes() == enablingBytes else { throw Failure.stale }
        }
        let request = Request(scope: scope, operationID: operation, proof: proof, exchange: UUID())
        let response: Acknowledgment
        do {
            try authorize()
            response = try await control.admit(request, authorize: authorize)
        } catch {
            try requireCurrent()
            throw error as? Failure ?? Failure.unavailable
        }
        try requireCurrent()
        guard response.exchange == request.exchange else { throw Failure.invalidAcknowledgment }
        let id = try Self.admissionID(from: response.body)
        try await requireLivePolicy(requireCurrent)
        let admitted = try NativeFirebaseWriteState.admittedIdle(admissionID: id).encode(key: scope.key)
        try requireCurrent()
        try replace(enablingBytes, with: admitted)
        return .enabled
    }

    private func requireLivePolicy(_ requireCurrent: @MainActor @Sendable () throws -> Void) async throws {
        try requireCurrent()
        let device: InstallationDevice
        do { device = try await control.policy(for: scope) }
        catch {
            try requireCurrent()
            throw error as? Failure ?? Failure.unavailable
        }
        try requireCurrent()
        guard device.id == scope.installationID, device.platform == "ios", device.mode == .own,
              device.version == 1, device.valid else { throw Failure.ineligible }
    }

    private func readBytes() throws -> Data? {
        do { return try store.read(key: scope.key) }
        catch { throw Failure.unavailable }
    }

    private func replace(_ expected: Data, with next: Data) throws {
        let replaced: Bool
        do { replaced = try store.replace(key: scope.key, expected: expected, with: next) }
        catch { throw Failure.unavailable }
        guard replaced else { throw Failure.stale }
    }

    nonisolated static func canonicalSecret(_ value: String) -> Bool {
        guard value.utf8.count == 43,
              let bytes = Data(base64Encoded: value.replacingOccurrences(of: "-", with: "+")
                                                  .replacingOccurrences(of: "_", with: "/") + "="),
              bytes.count == 32 else { return false }
        return bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "") == value
    }

    /// The server response is not a grant. Accept only the two literal fields
    /// of the native route, rejecting duplicate/extra keys and coerced values.
    private static func admissionID(from bytes: Data) throws -> String {
        guard (1...256).contains(bytes.count), let raw = String(data: bytes, encoding: .utf8) else {
            throw Failure.invalidAcknowledgment
        }
        let ws = #"[ \t\r\n]*"#
        let version = #""protocolVersion""# + ws + ":" + ws + "1"
        let id = #""admissionId""# + ws + ":" + ws + #""[0-9a-f-]{36}""#
        let comma = ws + "," + ws
        let pattern = #"\A"# + ws + #"\{"# + ws
            + "(?:" + version + comma + id + "|" + id + comma + version + ")"
            + ws + #"\}"# + ws + #"\z"#
        guard raw.range(of: pattern, options: .regularExpression) != nil,
              let fields = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              let admissionID = fields["admissionId"] as? String, NativeFirebaseIdentifiers.uuid(admissionID) else {
            throw Failure.invalidAcknowledgment
        }
        return admissionID
    }
}
