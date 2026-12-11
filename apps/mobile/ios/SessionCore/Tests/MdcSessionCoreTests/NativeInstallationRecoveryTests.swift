import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeInstallationRecoveryTests: XCTestCase {
    func testLostResponseAfterSecureWriteReplaysSameOperationAcrossNewCoordinator() async throws {
        let store = InstallationFixtureStore()
        let scope = try fixtureScope()
        let counter = EnrollmentFixture()
        let first = NativeInstallationRecovery(store: store)
        do {
            _ = try await first.proof(scope: scope, deviceName: "Original", check: {}) { id, name, isReplay in
                try await counter.enroll(id: id, name: name, isReplay: isReplay)
            }
            XCTFail("Expected ambiguous delivery")
        } catch { XCTAssertEqual(error as? URLError, URLError(.networkConnectionLost)) }
        let resumed = NativeInstallationRecovery(store: store)
        let proof = try await resumed.proof(scope: scope, deviceName: "Renamed", check: {}) { id, name, isReplay in
            try await counter.enroll(id: id, name: name, isReplay: isReplay)
        }
        let stored = try await resumed.proof(scope: scope, deviceName: "Renamed", check: {}) { _, _, _ in
            XCTFail("Already stored proof issued another enrollment")
            throw CocoaError(.featureUnsupported)
        }
        XCTAssertEqual(proof, stored)
        XCTAssertEqual(counter.attempts.count, 2)
        XCTAssertEqual(Set(counter.attempts.map(\.0)).count, 1)
        XCTAssertEqual(counter.attempts.map(\.1), ["Original", "Original"])
        XCTAssertEqual(counter.attempts.map(\.2), [false, true])
    }

    func testAutomaticRestoreWithMissingProofNeverEnrolls() async throws {
        let recovery = NativeInstallationRecovery(store: InstallationFixtureStore())
        do {
            _ = try await recovery.proof(scope: fixtureScope(), deviceName: "Original",
                                         expectedDeviceID: "11111111-1111-4111-8111-111111111111", check: {}) { _, _, _ in
                XCTFail("An automatic restore cannot create a new device")
                throw URLError(.badServerResponse)
            }
            XCTFail("Missing installation proof passed")
        } catch { XCTAssertEqual(error as? NativeInstallationRecovery.Failure, .invalidRecord) }
    }

    private func fixtureScope() throws -> NativeInstallationVault.Scope {
        try .init(origin: "https://mdc.example.test", issuer: "https://id.example.test/",
                  clientID: "ios-fixture", owner: "fixture-owner", installation: "fixture-installation")
    }
}

@MainActor private final class InstallationFixtureStore: NativeInstallationRecordStore {
    private var data: Data?
    func read(_ scope: NativeInstallationVault.Scope) throws -> Data? { data }
    func addIfAbsent(_ data: Data, to scope: NativeInstallationVault.Scope) throws -> Bool {
        guard self.data == nil else { return false }
        self.data = data
        return true
    }
    func write(_ data: Data, to scope: NativeInstallationVault.Scope) throws { self.data = data }
}

@MainActor private final class EnrollmentFixture {
    var attempts: [(String, String, Bool)] = []
    func enroll(id: String, name: String, isReplay: Bool) async throws -> InstallationProof {
        attempts.append((id, name, isReplay))
        guard isReplay else { throw URLError(.networkConnectionLost) }
        let enrollment = try JSONSerialization.data(withJSONObject: [
            "credential": String(repeating: "A", count: 43),
            "device": ["id": "11111111-1111-4111-8111-111111111111", "name": "Fixture", "platform": "ios", "mode": "own",
                       "version": 1, "createdAt": 1, "updatedAt": 1],
        ])
        return try InstallationProof.recovered(from: enrollment)
    }
}
