import Foundation

@MainActor
protocol NativeInstallationRecordStore {
    func read(_ scope: NativeInstallationVault.Scope) throws -> Data?
    func addIfAbsent(_ data: Data, to scope: NativeInstallationVault.Scope) throws -> Bool
    func write(_ data: Data, to scope: NativeInstallationVault.Scope) throws
}

extension NativeInstallationVault: NativeInstallationRecordStore {}

/// Persists the random enrollment operation before the first network call.
/// A stopped task or lost 201 remains recoverable using only the same record.
@MainActor
final class NativeInstallationRecovery {
    enum Failure: Error, Equatable { case busy, invalidRecord }

    private struct Record: Codable {
        let version: Int
        let operationID: String?
        let pendingName: String?
        let deviceID: String?
        let credential: String?

        init(operationID: String? = nil, pendingName: String? = nil, proof: InstallationProof? = nil) {
            version = 1
            self.operationID = operationID
            self.pendingName = pendingName
            deviceID = proof?.deviceId
            credential = proof?.credential
        }
    }

    private let store: any NativeInstallationRecordStore
    private var inFlight = false

    init(store: any NativeInstallationRecordStore) { self.store = store }

    func proof(
        scope: NativeInstallationVault.Scope, deviceName: String, expectedDeviceID: String? = nil,
        check: @MainActor () throws -> Void,
        enroll: @MainActor (String, String, Bool) async throws -> InstallationProof
    ) async throws -> InstallationProof {
        try check()
        guard !inFlight else { throw Failure.busy }
        inFlight = true
        defer { inFlight = false }
        let record: Record
        let isReplay: Bool
        if let stored = try store.read(scope) {
            record = try Self.parse(stored)
            isReplay = true
        } else {
            guard expectedDeviceID == nil, Self.validName(deviceName) else { throw Failure.invalidRecord }
            let pending = Record(operationID: try NativeMdcControlPlane.newEnrollmentOperation(), pendingName: deviceName)
            if try store.addIfAbsent(JSONEncoder().encode(pending), to: scope) {
                record = pending
                isReplay = false
            } else {
                // A concurrent controller selected the operation. Adopt exactly
                // that operation; never overwrite it with another capability.
                guard let stored = try store.read(scope) else { throw Failure.invalidRecord }
                record = try Self.parse(stored)
                isReplay = true
            }
        }
        try check()
        if let deviceID = record.deviceID, let credential = record.credential {
            guard expectedDeviceID == nil || deviceID == expectedDeviceID else { throw Failure.invalidRecord }
            return try InstallationProof.restored(deviceID: deviceID, credential: credential)
        }
        // A selected account being restored must not create or reconcile a
        // new enrollment in the absence of its previously verified proof.
        guard expectedDeviceID == nil, let operationID = record.operationID, let pendingName = record.pendingName else { throw Failure.invalidRecord }
        let proof = try await enroll(operationID, pendingName, isReplay)
        try check()
        try store.write(JSONEncoder().encode(Record(proof: proof)), to: scope)
        return proof
    }

    private static func validName(_ name: String) -> Bool {
        (1...80).contains(name.utf16.count) && name == name.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func parse(_ raw: Data) throws -> Record {
        guard let record = try? JSONDecoder().decode(Record.self, from: raw),
              record.version == 1 else { throw Failure.invalidRecord }
        let pending = record.deviceID == nil && record.credential == nil &&
            record.operationID?.utf8.count == 43 && record.pendingName.map(validName) == true
        let established = record.deviceID != nil && record.credential != nil &&
            record.operationID == nil && record.pendingName == nil
        guard pending || established else { throw Failure.invalidRecord }
        return record
    }
}
