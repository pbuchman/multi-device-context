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

    private struct Enrollment: Decodable {
        let device: InstallationDevice
        let credential: String
    }

    public static func enrolled(from data: Data, expectedPlatform: String) throws -> Self {
        guard expectedPlatform == "ios",
              let result = try? JSONDecoder().decode(Enrollment.self, from: data),
              result.device.platform == expectedPlatform, result.device.mode == .own,
              result.device.valid,
              result.credential.utf8.count == 43,
              result.credential.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 }) else {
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

    fileprivate var valid: Bool {
        UUID(uuidString: id)?.uuidString.lowercased() == id &&
        !name.isEmpty && name.utf16.count <= 80 && version > 0 &&
        createdAt.isFinite && createdAt >= 0 && updatedAt.isFinite && updatedAt >= 0
    }
}

/// Only this allowlisted projection may pass back to the renderer. The owner
/// must come from the verified native identity provider, not the bridge input.
public struct InstallationSessionResult: Codable, Equatable, Sendable {
    public let uid: String
    public let customToken: String
    public let device: InstallationDevice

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
}
