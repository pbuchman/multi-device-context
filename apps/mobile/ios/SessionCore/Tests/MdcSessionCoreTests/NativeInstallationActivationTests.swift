import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeInstallationActivationTests: XCTestCase {
    func testWrongSignedOwnerNeverRequestsBearerOrActivatesAndClearsFirebase() async throws {
        let test = try fixture(signedUID: "wrong-owner")
        var stage: NativeSignInStage?
        var fingerprint: String?
        do {
            try await test.activation.activate(tokens: test.tokens, scope: test.scope, deviceName: "Fixture",
                onStage: { stage = $0 }, onEnrollmentFingerprint: { fingerprint = $0 }) { _, _ in
                XCTFail("Unsigned installation activated")
            }
            XCTFail("Wrong signed owner passed")
        } catch {
            XCTAssertEqual(error as? InstallationSessionError, .invalidSession)
            XCTAssertEqual(stage?.failureCode(for: error), "grant-verification.invalid-session")
        }
        XCTAssertEqual(fingerprint, "bd7662a5eeb41614e720d477")
        XCTAssertEqual(test.firebase.bearerRequests, 0)
        XCTAssertEqual(test.firebase.signOuts, 1)
        XCTAssertEqual(test.activation.state, .signedOut)
    }

    func testExactFirebaseAndAuthoritativeDeviceCanActivate() async throws {
        let test = try fixture(signedUID: "fixture-owner")
        var stages: [NativeSignInStage] = []
        try await test.activation.activate(tokens: test.tokens, scope: test.scope, deviceName: "Fixture",
            onStage: { stages.append($0) }) { installation, device in
            XCTAssertEqual(installation.uid, "fixture-owner")
            XCTAssertEqual(device.id, NativeActivationFirebase.deviceID)
        }
        XCTAssertEqual(test.firebase.bearerRequests, 1)
        XCTAssertEqual(test.activation.state, .ready)
        XCTAssertEqual(stages, [.enrollment, .sessionExchange, .firebaseSignIn, .grantVerification,
                                .deviceBearer, .revalidate, .dataActivation])
    }

    private func fixture(signedUID: String) throws -> (activation: NativeInstallationActivation, firebase: NativeActivationFirebase, tokens: NativeVerifiedOidcTokens, scope: NativeInstallationVault.Scope) {
        let scope = try NativeInstallationVault.Scope(origin: "https://mdc.example.test", issuer: "https://id.example.test/", clientID: "ios-fixture", owner: "fixture-owner", installation: "fixture-installation")
        let tokens = NativeVerifiedOidcTokens(identity: .init(issuer: URL(string: "https://id.example.test/")!, subject: "google-oauth2|synthetic", mdcUID: "fixture-owner"),
                                             accessToken: "fixture-bearer", refreshToken: "fixture-refresh",
                                             expiresAt: .distantFuture, clientID: "ios-fixture")
        let id = NativeActivationFirebase.deviceID
        let control = try NativeMdcControlPlane(origin: URL(string: "https://mdc.example.test")!) { request in
            let device: [String: Any] = ["id": id, "name": "Fixture", "platform": "ios", "mode": "own",
                                         "version": 1, "createdAt": 1, "updatedAt": 1]
            switch request.url?.path {
            case "/api/devices/enroll":
                return .init(status: 201, body: try JSONSerialization.data(withJSONObject: ["device": device, "credential": String(repeating: "A", count: 43)]))
            case "/api/session":
                return .init(status: 200, body: try JSONSerialization.data(withJSONObject: ["device": device, "uid": "fixture-owner", "customToken": "fixture-custom"]))
            case "/api/device":
                XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer firebase-only")
                return .init(status: 200, body: try JSONSerialization.data(withJSONObject: device))
            default:
                XCTFail("Unexpected network request")
                throw URLError(.unsupportedURL)
            }
        }
        let firebase = NativeActivationFirebase(signedUID: signedUID)
        return (.init(control: control, recovery: .init(store: NativeActivationStore()), firebase: firebase), firebase, tokens, scope)
    }
}

@MainActor private final class NativeActivationFirebase: NativeFirebaseSessionSignIn, NativeFirebaseDeviceAuthorization {
    nonisolated static let deviceID = "11111111-1111-4111-8111-111111111111"
    let signedUID: String
    var bearerRequests = 0
    var signOuts = 0
    init(signedUID: String) { self.signedUID = signedUID }
    func signIn(customToken: String) async throws -> FirebaseVerifiedGrant {
        XCTAssertEqual(customToken, "fixture-custom")
        return .init(uid: signedUID, mdcDeviceId: Self.deviceID)
    }
    func refreshGrant() async throws -> FirebaseVerifiedGrant { .init(uid: signedUID, mdcDeviceId: Self.deviceID) }
    func signOut() throws { signOuts += 1 }
    func deviceAuthorizationBearer() async throws -> String { bearerRequests += 1; return "firebase-only" }
}

@MainActor private final class NativeActivationStore: NativeInstallationRecordStore {
    private var data: Data?
    func read(_ scope: NativeInstallationVault.Scope) throws -> Data? { data }
    func addIfAbsent(_ data: Data, to scope: NativeInstallationVault.Scope) throws -> Bool {
        guard self.data == nil else { return false }
        self.data = data
        return true
    }
    func write(_ data: Data, to scope: NativeInstallationVault.Scope) throws { self.data = data }
}
