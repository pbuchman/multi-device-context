import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeFirebaseSessionTests: XCTestCase {
    func testColdDriverStateDoesNotGrantAuthorization() async throws {
        let session = NativeFirebaseSession(driver: FirebaseTestAuth())
        do { _ = try await session.refreshGrant(); XCTFail("restored a cached grant") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .unavailable) }
        do { _ = try await session.deviceAuthorizationBearer(); XCTFail("returned a bearer") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .unavailable) }
    }

    func testSignedGrantRefreshAndNativeBearer() async throws {
        let driver = FirebaseTestAuth()
        let session = NativeFirebaseSession(driver: driver)
        let grant = try await session.signIn(customToken: "fixture-custom-token")
        let bearer = try await session.deviceAuthorizationBearer()
        let renewed = try await session.refreshGrant()
        XCTAssertEqual(grant, driver.grant)
        XCTAssertEqual(bearer, "fixture-native-bearer")
        XCTAssertEqual(renewed, grant)
        XCTAssertEqual(driver.refreshes, [false, true])
    }

    func testMismatchedSignedUserFailsClosed() async throws {
        let driver = FirebaseTestAuth()
        driver.uid = "other-fixture-owner"
        let session = NativeFirebaseSession(driver: driver)
        do { _ = try await session.signIn(customToken: "fixture-custom-token"); XCTFail("accepted wrong uid") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .invalidGrant) }
        XCTAssertFalse(driver.signedIn)
    }

    func testRefreshChangingInstallationInvalidatesGrantAndBearer() async throws {
        let driver = FirebaseTestAuth()
        let session = NativeFirebaseSession(driver: driver)
        _ = try await session.signIn(customToken: "fixture-custom-token")
        driver.grant = .init(uid: driver.uid, mdcDeviceId: "a403c08f-5df3-4f71-9e90-50722ea4311b")
        do { _ = try await session.refreshGrant(); XCTFail("accepted changed install") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .invalidGrant) }
        XCTAssertFalse(driver.signedIn)
        do { _ = try await session.deviceAuthorizationBearer(); XCTFail("returned stale bearer") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .unavailable) }
    }

    func testAnInvalidReplacementCannotRetainOldAuthority() async throws {
        let driver = FirebaseTestAuth()
        let session = NativeFirebaseSession(driver: driver)
        _ = try await session.signIn(customToken: "fixture-custom-token")
        do { _ = try await session.signIn(customToken: ""); XCTFail("accepted missing token") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .invalidGrant) }
        XCTAssertFalse(driver.signedIn)
        XCTAssertNil(session.currentGrant)
    }

    func testMalformedClaimAndProviderFailureDoNotEscapeNativeBoundary() async throws {
        let driver = FirebaseTestAuth()
        let session = NativeFirebaseSession(driver: driver)
        driver.grant = .init(uid: driver.uid, mdcDeviceId: "../devices")
        do { _ = try await session.signIn(customToken: "fixture-custom-token"); XCTFail("accepted malformed claim") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .invalidGrant) }
        driver.errorAtSignIn = NSError(domain: "SyntheticProviderDetail", code: 123)
        do { _ = try await session.signIn(customToken: "fixture-custom-token"); XCTFail("ignored provider error") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .unavailable) }
        XCTAssertFalse(driver.signedIn)
    }

    func testSignOutQuarantinesLateSDKSignInAndSerializesNextAttempt() async throws {
        let driver = FirebaseTestAuth()
        driver.suspendSignIn = true
        let session = NativeFirebaseSession(driver: driver)
        let first = Task { try await session.signIn(customToken: "fixture-custom-token") }
        await driver.waitForSignIn()
        try session.signOut()
        do { _ = try await session.signIn(customToken: "next-fixture-token"); XCTFail("overlapped the SDK") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .busy) }
        driver.finishSignIn()
        do { _ = try await first.value; XCTFail("returned a stale grant") }
        catch { XCTAssertEqual(error as? NativeFirebaseSession.Failure, .stale) }
        XCTAssertFalse(driver.signedIn)
        driver.suspendSignIn = false
        _ = try await session.signIn(customToken: "next-fixture-token")
        XCTAssertTrue(driver.signedIn)
    }

    func testCancelledSignInCannotLeaveSDKUserActive() async throws {
        let driver = FirebaseTestAuth()
        driver.suspendSignIn = true
        let session = NativeFirebaseSession(driver: driver)
        let first = Task { try await session.signIn(customToken: "fixture-custom-token") }
        await driver.waitForSignIn()
        first.cancel()
        driver.finishSignIn()
        do { _ = try await first.value; XCTFail("returned a cancelled grant") }
        catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertFalse(driver.signedIn)
    }
}

@MainActor
final class FirebaseTestAuth: NativeFirebaseAuthDriver {
    nonisolated static let deviceID = "9e614cd3-2b18-43bc-9ec8-c13dc2278960"
    var uid = "fixture-owner"
    var grant = FirebaseVerifiedGrant(uid: "fixture-owner", mdcDeviceId: FirebaseTestAuth.deviceID)
    var signedIn = false
    var suspendSignIn = false
    var errorAtSignIn: Error?
    var refreshes: [Bool] = []
    private var completion: CheckedContinuation<Void, Never>?
    private var started: CheckedContinuation<Void, Never>?

    func signIn(customToken: String) async throws -> String {
        if suspendSignIn {
            await withCheckedContinuation { pending in
                completion = pending
                started?.resume()
                started = nil
            }
        }
        if let errorAtSignIn { throw errorAtSignIn }
        signedIn = true
        return uid
    }

    func signedGrant(forcingRefresh: Bool) async throws -> FirebaseVerifiedGrant {
        refreshes.append(forcingRefresh)
        return grant
    }

    func authorizationBearer(matching grant: FirebaseVerifiedGrant) async throws -> String {
        guard grant == self.grant else { throw NativeFirebaseSession.Failure.invalidGrant }
        return "fixture-native-bearer"
    }

    func signOut() throws { signedIn = false }

    func waitForSignIn() async {
        if completion != nil { return }
        await withCheckedContinuation { started = $0 }
    }

    func finishSignIn() {
        let pending = completion
        completion = nil
        pending?.resume()
    }
}
