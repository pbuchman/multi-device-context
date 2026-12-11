import Foundation
import LocalAuthentication
import Security

/// Unwired process-local storage adapter for first admission. No add, delete,
/// recovery enrollment or migration path. It must remain the sole access path
/// to this service in the app; the lock/queue is not an OS-level CAS.
final class NativeIpadWriteKeychainSlot: Sendable {
    enum Failure: Error, Equatable {
        case missing, protectedDataUnavailable, invalidRecord, invalidBinding
        case notAuthorized, changed, invalidTransition, unavailable
    }

    struct Binding: Sendable {
        let account: String
        let proofDigest: String
        fileprivate let group: String
        fileprivate let expiresAt: Date

        init(scope: NativeIpadFirstWriteEnablement.Scope, vaultScope: NativeInstallationVault.Scope,
             proof: InstallationProof, tokens: NativeVerifiedOidcTokens, policy: InstallationDevice,
             privateAccessGroup: String) throws {
            // Entitlement validation for the exact signed iPad artifact is a
            // separate wiring gate. Refuse shared or unrelated group shapes.
            let parts = privateAccessGroup.split(separator: ".", maxSplits: 1)
            guard parts.count == 2, parts[0].utf8.count == 10, parts[1] == "com.multidevicecontext.ipad",
                  parts[0].utf8.allSatisfy({ (65...90).contains($0) || (48...57).contains($0) }),
                  let origin = URL(string: scope.origin), vaultScope.matches(tokens: tokens, apiOrigin: origin),
                  tokens.identity.mdcUID == scope.owner, tokens.expiresAt > Date(),
                  scope.installationID == proof.deviceId, proof.deviceId == policy.id,
                  NativeIpadFirstWriteEnablement.canonicalSecret(proof.credential),
                  policy.valid, policy.platform == "ios", policy.mode == .own, policy.version == 1 else {
                throw Failure.invalidBinding
            }
            account = nativeFirebaseWriteDigest(["mdc-native-write-slot-v4", scope.key, vaultScope.key].joined(separator: "\0"))
            proofDigest = nativeFirebaseWriteDigest(["mdc-native-write-proof-v4", account, proof.credential].joined(separator: "\0"))
            group = privateAccessGroup
            expiresAt = tokens.expiresAt
        }

        fileprivate var selector: Selector { .init(account: account, accessGroup: group) }

        /// Native envelope builder, not a way to add to Keychain. The nested
        /// state codec remains canonical; the outer structural binding means
        /// old/unbound bytes cannot become admitted under the new service.
        func encode(_ state: NativeFirebaseWriteState) throws -> Data {
            switch state {
            case let .fresh(digest), let .enabling(digest, _):
                // The separate state decoder below also validates the op.
                guard digest == proofDigest else { throw Failure.invalidRecord }
            case .admittedIdle: break
            case let .admittedPending(_, receipt) where receipt.evidence != nil: break
            default: throw Failure.invalidRecord
            }
            let payload: Data
            do {
                payload = try state.encode(key: account)
                guard try NativeFirebaseWriteState.decode(payload, key: account) == state else { throw Failure.invalidRecord }
            } catch { throw Failure.invalidRecord }
            let envelope = Envelope(version: 4, account: account, proofDigest: proofDigest,
                                    mode: "own", grantVersion: 1, payload: payload)
            let encoder = JSONEncoder()
            encoder.outputFormatting = .sortedKeys
            let bytes = try encoder.encode(envelope)
            guard bytes.count <= NativeIpadWriteKeychainSlot.maximumBytes else { throw Failure.invalidRecord }
            return bytes
        }

        fileprivate func decode(_ bytes: Data) throws -> NativeFirebaseWriteState {
            guard (1...NativeIpadWriteKeychainSlot.maximumBytes).contains(bytes.count),
                  let envelope = try? JSONDecoder().decode(Envelope.self, from: bytes),
                  envelope.version == 4, envelope.account == account, envelope.proofDigest == proofDigest,
                  envelope.mode == "own", envelope.grantVersion == 1,
                  let state = try? NativeFirebaseWriteState.decode(envelope.payload, key: account),
                  (try? encode(state)) == bytes else { throw Failure.invalidRecord }
            return state
        }

        private struct Envelope: Codable {
            let version: Int
            let account: String
            let proofDigest: String
            let mode: String
            let grantVersion: Int
            let payload: Data
        }
    }

    struct Snapshot: Sendable {
        let state: NativeFirebaseWriteState
        fileprivate let selector: Selector
        fileprivate let bytes: Data
    }

    struct Selector: Equatable, Sendable {
        let account: String
        let accessGroup: String
        let service = "com.multidevicecontext.ipad.native-firebase-write-admission.v4"
        let accessibility = kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly as String
        let synchronizable = false
        let dataProtection = true

        fileprivate func query() -> [String: Any] {
            let authentication = LAContext()
            authentication.interactionNotAllowed = true
            return [kSecClass as String: kSecClassGenericPassword,
                    kSecAttrService as String: service,
                    kSecAttrAccount as String: account,
                    kSecAttrAccessGroup as String: accessGroup,
                    kSecAttrSynchronizable as String: synchronizable,
                    kSecUseDataProtectionKeychain as String: dataProtection,
                    kSecUseAuthenticationContext as String: authentication]
        }
    }

    struct Match: Sendable {
        let service: String
        let account: String
        let accessGroup: String
        let accessibility: String
        let synchronizable: Bool
        var data: Data
    }

    struct Read: Sendable {
        let status: OSStatus
        let match: Match?
    }

    struct SecurityOperations: Sendable {
        let read: @Sendable (Selector) -> Read
        let update: @Sendable (Selector, Data) -> OSStatus

        fileprivate static let system = Self(read: { selector in
            var query = selector.query()
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            query[kSecReturnAttributes as String] = true
            query[kSecReturnData as String] = true
            var result: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &result)
            guard status == errSecSuccess, let fields = result as? [String: Any],
                  let data = fields[kSecValueData as String] as? Data,
                  let service = fields[kSecAttrService as String] as? String,
                  let account = fields[kSecAttrAccount as String] as? String,
                  let group = fields[kSecAttrAccessGroup as String] as? String,
                  let protection = fields[kSecAttrAccessible as String] as? String else {
                return .init(status: status, match: nil)
            }
            let syncField = fields[kSecAttrSynchronizable as String]
            guard syncField == nil || syncField is Bool else { return .init(status: status, match: nil) }
            return .init(status: status, match: .init(service: service, account: account, accessGroup: group,
                accessibility: protection, synchronizable: (syncField as? Bool) ?? false, data: data))
        }, update: { selector, data in
            SecItemUpdate(selector.query() as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        })
    }

    /// One off-main worker for the whole process, including if two native
    /// scene owners hold adapter references. Real Security is not used by tests.
    private static let worker = DispatchQueue(label: "com.multidevicecontext.ipad.write-admission-slot", qos: .userInitiated)
    private static let maximumBytes = 3072
    static let shared = NativeIpadWriteKeychainSlot(security: .system)
    private let security: SecurityOperations

    init(security: SecurityOperations) { self.security = security }

    /// authorize is the native epoch/proof/policy lease check. It must remain
    /// synchronous, thread-safe, and must not query this serial worker.
    func read(binding: Binding, authorize: @escaping @Sendable () throws -> Void) async throws -> Snapshot {
        try await onWorker(binding: binding, authorize: authorize) { work in
            try work()
            let snapshot = try self.readExisting(binding)
            try work()
            return snapshot
        }
    }

    /// First-enable only. Even valid admitted/pending bytes are never
    /// rewritten here. There is deliberately no idle initialization API.
    func replace(binding: Binding, expected: Snapshot, state: NativeFirebaseWriteState,
                 authorize: @escaping @Sendable () throws -> Void) async throws -> Snapshot {
        try await onWorker(binding: binding, authorize: authorize) { work in
            try work()
            guard expected.selector == binding.selector,
                  try binding.decode(expected.bytes) == expected.state else { throw Failure.invalidRecord }
            switch (expected.state, state) {
            case (.fresh, .enabling), (.enabling, .admittedIdle): break
            default: throw Failure.invalidTransition
            }
            let current = try self.readExisting(binding)
            guard current.bytes == expected.bytes else { throw Failure.changed }
            let next = try binding.encode(state)
            // Authorization immediately before the single update is the
            // process-local linearization point. A Security call already
            // started cannot be undone if revocation arrives afterward.
            try work()
            try Self.requireSuccessful(self.security.update(binding.selector, next))
            try work()
            return .init(state: state, selector: binding.selector, bytes: next)
        }
    }

    private func readExisting(_ binding: Binding) throws -> Snapshot {
        let selector = binding.selector
        let result = security.read(selector)
        try Self.requireSuccessful(result.status)
        guard let match = result.match, match.service == selector.service, match.account == selector.account,
              match.accessGroup == selector.accessGroup, match.accessibility == selector.accessibility,
              match.synchronizable == selector.synchronizable else { throw Failure.invalidRecord }
        return try .init(state: binding.decode(match.data), selector: selector, bytes: match.data)
    }

    private static func requireSuccessful(_ status: OSStatus) throws {
        switch status {
        case errSecSuccess: return
        case errSecItemNotFound: throw Failure.missing
        case errSecInteractionNotAllowed, errSecNotAvailable: throw Failure.protectedDataUnavailable
        default: throw Failure.unavailable
        }
    }

    private final class Cancellation: @unchecked Sendable {
        private let lock = NSLock()
        private var cancelled = false
        func cancel() { lock.withLock { cancelled = true } }
        func check() throws {
            try lock.withLock { if cancelled { throw CancellationError() } }
        }
    }

    private func onWorker<T: Sendable>(binding: Binding, authorize: @escaping @Sendable () throws -> Void,
                                      _ body: @escaping @Sendable (@Sendable () throws -> Void) throws -> T) async throws -> T {
        try Task.checkCancellation()
        let cancellation = Cancellation()
        let requireCurrent: @Sendable () throws -> Void = {
            try cancellation.check()
            guard binding.expiresAt > Date() else { throw Failure.notAuthorized }
            try authorize()
            try cancellation.check()
        }
        let result = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<T, Error>) in
                Self.worker.async {
                    do { continuation.resume(returning: try body(requireCurrent)) }
                    catch { continuation.resume(throwing: error) }
                }
            }
        } onCancel: { cancellation.cancel() }
        try Task.checkCancellation()
        try requireCurrent()
        return result
    }
}
