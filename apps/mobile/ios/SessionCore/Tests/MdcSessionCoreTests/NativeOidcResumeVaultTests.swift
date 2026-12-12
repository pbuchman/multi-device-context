import CryptoKit
import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeOidcResumeVaultTests: XCTestCase {
    func testRotationMarkerSurvivesProcessRestartAndNeverReplaysPreviousRefresh() throws {
        let store = OidcResumeFixtureStore()
        let fixture = try settings(store)
        let issued = fixtureTokens("fixture-refresh-1")
        let deviceID = "11111111-1111-4111-8111-111111111111"
        try fixture.saveVerified(issued, deviceID: deviceID)
        let pending = try XCTUnwrap(fixture.beginRotation())
        XCTAssertEqual(pending.tokens.refreshToken, "fixture-refresh-1")
        XCTAssertTrue(pending.tokens.accessToken.isEmpty)
        XCTAssertEqual(pending.deviceID, deviceID)
        let relaunched = try settings(store)
        XCTAssertThrowsError(try relaunched.beginRotation())
        XCTAssertThrowsError(try fixture.finishRotation(fixtureTokens("fixture-refresh-2"), deviceID: "22222222-2222-4222-8222-222222222222"))
        try fixture.finishRotation(fixtureTokens("fixture-refresh-2"), deviceID: deviceID)
        XCTAssertEqual(try relaunched.beginRotation()?.tokens.refreshToken, "fixture-refresh-2")
        try relaunched.clear()
        XCTAssertNil(try fixture.beginRotation())
    }

    func testWorkspaceDoesNotResumeOrReplaceLegacyCredential() throws {
        let store = OidcResumeFixtureStore()
        let legacy = try settings(store)
        let device = "11111111-1111-4111-8111-111111111111"
        try legacy.saveVerified(fixtureTokens("legacy-refresh"), deviceID: device)
        let id = NativeIpadSessionCoordinator.installationNamespace("fixture-installation", workspace: true)
        let workspace = try NativeOidcResumeVault(origin: "https://mdc.example.test", issuer: "https://id.example.test/",
                                                  clientID: "ios-fixture", installation: id, store: store)
        XCTAssertFalse(try workspace.hasSelection())
        try workspace.saveVerified(fixtureTokens("workspace-refresh"), deviceID: device)
        XCTAssertEqual(try workspace.beginRotation()?.tokens.refreshToken, "workspace-refresh")
        XCTAssertEqual(try legacy.beginRotation()?.tokens.refreshToken, "legacy-refresh")
        let fixture = ["https://mdc.example.test", "https://id.example.test/", "ios-fixture", "owner"]
        let pilotProof = try NativeInstallationVault.Scope(origin: fixture[0], issuer: fixture[1],
            clientID: fixture[2], owner: fixture[3], installation: "fixture-installation")
        let workspaceProof = try NativeInstallationVault.Scope(origin: fixture[0], issuer: fixture[1],
            clientID: fixture[2], owner: fixture[3], installation: id)
        try store.write(Data("pilot-proof".utf8), to: pilotProof)
        XCTAssertNil(try store.read(workspaceProof))
    }

    private func settings(_ store: OidcResumeFixtureStore) throws -> NativeOidcResumeVault {
        try .init(origin: "https://mdc.example.test", issuer: "https://id.example.test/",
                  clientID: "ios-fixture", installation: "fixture-installation", store: store)
    }

    private func fixtureTokens(_ refresh: String) -> NativeVerifiedOidcTokens {
        let issuer = URL(string: "https://id.example.test/")!
        let sub = "google-oauth2|synthetic"
        let digest = Data(SHA256.hash(data: Data((issuer.absoluteString + "\0" + sub).utf8)))
        let uid = digest.base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "+", with: "-")
        return .init(identity: .init(issuer: issuer, subject: sub, mdcUID: uid), accessToken: "fixture-access",
                     refreshToken: refresh, expiresAt: .distantFuture, clientID: "ios-fixture")
    }
}

@MainActor private final class OidcResumeFixtureStore: NativeOidcRecordStore {
    private var data: [String: Data] = [:]
    func read(_ scope: NativeInstallationVault.Scope) throws -> Data? { data[scope.key] }
    func write(_ data: Data, to scope: NativeInstallationVault.Scope) throws { self.data[scope.key] = data }
    func remove(_ scope: NativeInstallationVault.Scope) throws { self.data.removeValue(forKey: scope.key) }
}
