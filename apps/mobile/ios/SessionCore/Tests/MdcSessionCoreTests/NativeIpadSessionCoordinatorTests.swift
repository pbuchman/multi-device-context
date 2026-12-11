import CryptoKit
import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeIpadSessionCoordinatorTests: XCTestCase {
    func testPreflightFailureLeavesRefreshUntouchedAndNextForegroundRestores() async throws {
        let fixture = try await fixture(failFirstConfig: true)
        await fixture.coordinator.resumeIfNeeded()
        XCTAssertEqual(fixture.coordinator.phase, .signedOut)
        XCTAssertTrue(try fixture.vault.hasSelection())
        let first = await fixture.network.stats()
        XCTAssertEqual(first.config, 1)
        XCTAssertEqual(first.refresh, 0)
        async let left: Void = fixture.coordinator.resumeIfNeeded()
        async let right: Void = fixture.coordinator.resumeIfNeeded()
        _ = await (left, right)
        XCTAssertEqual(fixture.coordinator.phase, .ready)
        let final = await fixture.network.stats()
        XCTAssertEqual(final.config, 2)
        XCTAssertEqual(final.refresh, 1)
        XCTAssertEqual(final.enroll, 0)
    }

    func testInFlightCloudReadNeverRepliesAfterNativeSignOut() async throws {
        let fixture = try await fixture(failFirstConfig: false)
        await fixture.coordinator.resumeIfNeeded()
        XCTAssertEqual(fixture.coordinator.phase, .ready)
        fixture.sdk.readWillReturn = { [weak coordinator = fixture.coordinator] in try? coordinator?.signOut() }
        do {
            try await fixture.coordinator.deliverContexts { _ in XCTFail("WebKit received stale user data") }
            XCTFail("Cloud read remained authorized after sign-out")
        } catch { XCTAssertEqual(fixture.coordinator.phase, .signedOut) }
    }

    func testReadReadyDoesNotPermitWriteAndForegroundLossStopsBeforeSDK() async throws {
        let fixtureDisabled = try await fixture(failFirstConfig: false)
        await fixtureDisabled.coordinator.resumeIfNeeded()
        XCTAssertEqual(fixtureDisabled.coordinator.phase, .ready)
        let command = NativeFirebaseWriteCommand.replyText(contextID: "11111111-1111-4111-8111-111111111111",
            itemID: "22222222-2222-4222-8222-222222222222", text: "Fixture")
        do {
            try await fixtureDisabled.coordinator.deliverWrite(command, foregroundActive: { true }) {
                XCTFail("Read readiness must not enable writes")
            }
            XCTFail("Unconfigured writer passed")
        } catch { XCTAssertEqual(error as? NativeSessionLifecycle.Failure, .stale) }

        let fixtureEnabled = try await fixture(failFirstConfig: false, writesEnabled: true)
        await fixtureEnabled.coordinator.resumeIfNeeded()
        var foregroundChecks = 0
        do {
            try await fixtureEnabled.coordinator.deliverWrite(command, foregroundActive: {
                foregroundChecks += 1
                return foregroundChecks == 1
            }) { XCTFail("Ineligible write was acknowledged") }
            XCTFail("Background write passed")
        } catch { XCTAssertEqual(error as? NativeSessionLifecycle.Failure, .stale) }
        XCTAssertEqual(foregroundChecks, 2)
        XCTAssertEqual(fixtureEnabled.sdk.writeObservations, 0)
    }

    func testWriteTargetDenialKeepsSessionButConfirmedAuthorityRevocationSignsOut() async throws {
        let test = try await fixture(failFirstConfig: false, writesEnabled: true)
        await test.coordinator.resumeIfNeeded()
        let command = NativeFirebaseWriteCommand.replyText(contextID: "11111111-1111-4111-8111-111111111111",
            itemID: "22222222-2222-4222-8222-222222222222", text: "Fixture")
        do {
            try await test.coordinator.deliverWrite(command, foregroundActive: { true }) {
                XCTFail("Denied write acknowledged")
            }
            XCTFail("Denied target passed")
        } catch { XCTAssertEqual(error as? NativeFirebaseWriteSession.Failure, .denied) }
        XCTAssertEqual(test.coordinator.phase, .ready)
        XCTAssertTrue(try test.vault.hasSelection())

        await test.network.revokeAccess()
        do {
            try await test.coordinator.deliverWrite(command, foregroundActive: { true }) {
                XCTFail("Revoked write acknowledged")
            }
            XCTFail("Revoked device passed")
        } catch { XCTAssertEqual(error as? NativeFirebaseWriteSession.Failure, .authorityRevoked) }
        XCTAssertEqual(test.coordinator.phase, .signedOut)
        XCTAssertFalse(try test.vault.hasSelection())
    }

    func testProtectedReadWhileForegroundedRefreshesExpiredProviderSession() async throws {
        let test = try await fixture(failFirstConfig: false)
        await test.coordinator.resumeIfNeeded()
        XCTAssertEqual(test.coordinator.phase, .ready)
        test.clock.now.addTimeInterval(301)
        var delivered = 0
        try await test.coordinator.deliverContexts { delivered = $0.count }
        XCTAssertEqual(delivered, 1)
        let stats = await test.network.stats()
        XCTAssertEqual(stats.config, 2)
        XCTAssertEqual(stats.refresh, 2)
        XCTAssertEqual(stats.enroll, 0)
    }

    private func fixture(failFirstConfig: Bool, writesEnabled: Bool = false) async throws -> Fixture {
        let issuer = URL(string: "https://id.example.test/")!
        let origin = URL(string: "https://mdc.example.test")!
        let redirect = URL(string: "com.multidevicecontext.ipad://id.example.test/ios/com.multidevicecontext.ipad/callback")!
        let subject = "google-oauth2|synthetic"
        let id = "11111111-1111-4111-8111-111111111111"
        let digest = Data(SHA256.hash(data: Data((issuer.absoluteString + "\0" + subject).utf8)))
        let uid = digest.base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "+", with: "-")
        let tokens = NativeVerifiedOidcTokens(identity: .init(issuer: issuer, subject: subject, mdcUID: uid),
            accessToken: "fixture-bearer", refreshToken: "fixture-refresh", expiresAt: .distantFuture, clientID: "ios-fixture")
        let network = IpadFixtureNetwork(failFirstConfig: failFirstConfig, uid: uid, deviceID: id)
        let control = try NativeMdcControlPlane(origin: origin) { try await network.respond($0) }
        let exchange = NativeOidcTokenExchange(transport: { try await network.respond($0) }) { _, _ in
            XCTFail("Restore does not decode or activate a new unsigned identity")
            throw URLError(.badServerResponse)
        }
        let store = IpadFixtureStore()
        let scope = try NativeInstallationVault.Scope(origin: origin.absoluteString, issuer: issuer.absoluteString,
            clientID: "ios-fixture", owner: uid, installation: "fixture-installation")
        let recovery = NativeInstallationRecovery(store: store)
        _ = try await recovery.proof(scope: scope, deviceName: "iPad", check: {}) { _, _, _ in
            try InstallationProof.enrolled(from: network.enrollment, expectedPlatform: "ios")
        }
        let vault = try NativeOidcResumeVault(origin: origin.absoluteString, issuer: issuer.absoluteString,
            clientID: "ios-fixture", installation: "fixture-installation", store: store)
        try vault.saveVerified(tokens, deviceID: id)
        let sdk = IpadFixtureSDK(grant: .init(uid: uid, mdcDeviceId: id))
        let firebase = NativeFirebaseSession(driver: sdk)
        let data = NativeFirebaseDataSession(session: firebase, driver: sdk)
        let activation = NativeInstallationActivation(control: control, recovery: recovery, firebase: firebase)
        let clock = IpadFixtureClock()
        let coordinator = NativeIpadSessionCoordinator(control: control, exchanger: exchange, activation: activation,
            resumeVault: vault, expectedDomain: "id.example.test", expectedClientID: "ios-fixture",
            expectedAudience: origin.absoluteString + "/api", expectedRedirect: redirect, installationID: "fixture-installation",
            firebase: firebase, data: data, writeDriver: writesEnabled ? sdk : nil, now: { clock.now })
        return .init(coordinator: coordinator, sdk: sdk, vault: vault, network: network, clock: clock)
    }

    private struct Fixture {
        let coordinator: NativeIpadSessionCoordinator
        let sdk: IpadFixtureSDK
        let vault: NativeOidcResumeVault
        let network: IpadFixtureNetwork
        let clock: IpadFixtureClock
    }
}

@MainActor private final class IpadFixtureClock { var now = Date() }

private actor IpadFixtureNetwork {
    let failFirstConfig: Bool
    nonisolated let enrollment: Data
    let exchanged: Data
    let device: Data
    var configCount = 0
    var refreshCount = 0
    var enrollCount = 0
    var denied = false

    init(failFirstConfig: Bool, uid: String, deviceID: String) {
        self.failFirstConfig = failFirstConfig
        let record: [String: Any] = ["id": deviceID, "name": "iPad", "platform": "ios", "mode": "own",
                                     "version": 1, "createdAt": 1, "updatedAt": 1]
        enrollment = try! JSONSerialization.data(withJSONObject: ["device": record, "credential": String(repeating: "A", count: 43)])
        exchanged = try! JSONSerialization.data(withJSONObject: ["uid": uid, "device": record, "customToken": "fixture-custom"])
        device = try! JSONSerialization.data(withJSONObject: record)
    }

    func respond(_ request: URLRequest) throws -> NativeMdcControlPlane.Response {
        switch request.url?.path {
        case "/api/config/ios":
            configCount += 1
            if failFirstConfig && configCount == 1 { return .init(status: 503, body: Data()) }
            return .init(status: 200, body: Data(#"{"auth0":{"domain":"id.example.test","audience":"https://mdc.example.test/api","clientId":"ios-fixture","connection":"google-oauth2"},"redirectUri":"com.multidevicecontext.ipad://id.example.test/ios/com.multidevicecontext.ipad/callback"}"#.utf8))
        case "/oauth/token":
            refreshCount += 1
            return .init(status: 200, body: try JSONSerialization.data(withJSONObject: [
                "token_type": "Bearer", "access_token": "fixture-new-bearer",
                "refresh_token": "fixture-new-refresh-\(refreshCount)", "expires_in": 300,
            ]))
        case "/api/session": return .init(status: 200, body: exchanged)
        case "/api/device": return denied ? .init(status: 403, body: Data()) : .init(status: 200, body: device)
        case "/api/devices/enroll":
            enrollCount += 1
            XCTFail("Unexpected enrollment in automatic restore")
            return .init(status: 403, body: Data())
        default: throw URLError(.unsupportedURL)
        }
    }

    func revokeAccess() { denied = true }

    func stats() -> (config: Int, refresh: Int, enroll: Int) { (configCount, refreshCount, enrollCount) }
}

@MainActor private final class IpadFixtureStore: NativeInstallationRecordStore, NativeOidcRecordStore {
    private var data: [String: Data] = [:]
    func read(_ scope: NativeInstallationVault.Scope) throws -> Data? { data[scope.key] }
    func addIfAbsent(_ data: Data, to scope: NativeInstallationVault.Scope) throws -> Bool {
        guard self.data[scope.key] == nil else { return false }
        self.data[scope.key] = data
        return true
    }
    func write(_ data: Data, to scope: NativeInstallationVault.Scope) throws { self.data[scope.key] = data }
    func remove(_ scope: NativeInstallationVault.Scope) throws { self.data.removeValue(forKey: scope.key) }
}

@MainActor private final class IpadFixtureSDK: NativeFirebaseAuthDriver, NativeFirebaseDataDriver, NativeFirebaseWriteDriver {
    let grant: FirebaseVerifiedGrant
    var readWillReturn: (() -> Void)?
    var writeObservations = 0
    init(grant: FirebaseVerifiedGrant) { self.grant = grant }
    func signIn(customToken: String) async throws -> String { grant.uid }
    func signedGrant(forcingRefresh: Bool) async throws -> FirebaseVerifiedGrant { grant }
    func authorizationBearer(matching grant: FirebaseVerifiedGrant) async throws -> String { "fixture-firebase-bearer" }
    func signOut() throws {}
    func readContexts(scope: NativeFirebaseScope) async throws -> NativeFirebaseRead<NativeFirebaseContext> {
        readWillReturn?()
        return .init(records: [.init(id: "22222222-2222-4222-8222-222222222222", title: "Test-only context",
                                     originDeviceID: grant.mdcDeviceId, createdAt: 1, updatedAt: 2)])
    }
    func readContext(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseContext> { .init(records: []) }
    func readItems(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseItem> { .init(records: []) }
    func observe(_ request: NativeFirebasePreparedWrite) async throws -> NativeFirebaseWriteObservation {
        writeObservations += 1
        throw NativeFirebaseWriteSession.Failure.denied
    }
    func commit(_ request: NativeFirebasePreparedWrite) async throws {
        XCTFail("Fixture must never mutate")
        throw NativeFirebaseWriteSession.Failure.denied
    }

}
