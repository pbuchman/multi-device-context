import Foundation

public enum InstallationSessionError: Error, Equatable {
    case invalidEnrollment
    case invalidSession
}

/// The renewable installation credential is native-only. This type has no bridge encoder.
public struct InstallationProof: Equatable, Sendable {
    public let deviceId: String
    public let credential: String
    fileprivate let platform: String

    static func restored(deviceID: String, credential: String) throws -> Self {
        guard UUID(uuidString: deviceID)?.uuidString.lowercased() == deviceID,
              isCredential(credential) else { throw InstallationSessionError.invalidEnrollment }
        return .init(deviceId: deviceID, credential: credential, platform: "ios")
    }

    private static func isCredential(_ value: String) -> Bool {
        value.utf8.count == 43 && value.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }

    private struct Enrollment: Decodable {
        let device: InstallationDevice
        let credential: String
    }

    public static func enrolled(from data: Data, expectedPlatform: String) throws -> Self {
        try decodeEnrollment(data, expectedPlatform: expectedPlatform, requireOwn: true)
    }

    /// Use only for an unresolved, already submitted owner-bound operation.
    /// The replay may reflect a separately granted mode; revalidate it through
    /// the authenticated session and signed Firebase claim before use.
    public static func recovered(from data: Data) throws -> Self {
        try decodeEnrollment(data, expectedPlatform: "ios", requireOwn: false)
    }

    private static func decodeEnrollment(_ data: Data, expectedPlatform: String, requireOwn: Bool) throws -> Self {
        guard expectedPlatform == "ios",
              let result = try? JSONDecoder().decode(Enrollment.self, from: data),
              result.device.platform == expectedPlatform, !requireOwn || result.device.mode == .own,
              result.device.valid,
              isCredential(result.credential) else {
            throw InstallationSessionError.invalidEnrollment
        }
        return .init(deviceId: result.device.id, credential: result.credential, platform: expectedPlatform)
    }
}

public struct InstallationDevice: Codable, Equatable, Sendable {
    public enum Mode: String, Codable, Sendable { case own, all }
    public let id: String
    public let name: String
    public let platform: String
    public let mode: Mode
    public let version: Int
    public let createdAt: Double
    public let updatedAt: Double

    var valid: Bool {
        UUID(uuidString: id)?.uuidString.lowercased() == id &&
        !name.isEmpty && name.utf16.count <= 80 && version > 0 &&
        createdAt.isFinite && createdAt >= 0 && updatedAt.isFinite && updatedAt >= 0
    }
}

/// A native-only response containing a Firebase custom token. Deliberately
/// not Encodable. The owner must originate from the verified native provider.
public struct InstallationSessionResult: Decodable, Equatable, Sendable {
    public let uid: String
    public let customToken: String
    public let device: InstallationDevice
    public let workspace: Bool?

    public static func validate(_ data: Data, owner: String, proof: InstallationProof) throws -> Self {
        guard !owner.isEmpty,
              let result = try? JSONDecoder().decode(Self.self, from: data),
              result.uid == owner, result.device.id == proof.deviceId,
              result.device.platform == proof.platform, result.device.valid,
              !result.customToken.isEmpty, result.customToken.utf8.count <= 32_768 else {
            throw InstallationSessionError.invalidSession
        }
        return result
    }

    public func requireSignedFirebaseGrant(uid: String, mdcDeviceId: String?) throws {
        guard uid == self.uid, mdcDeviceId == device.id else { throw InstallationSessionError.invalidSession }
    }
}
