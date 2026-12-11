import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeAuthorizationCoordinatorTests: XCTestCase {
    func testNativeBrowserProducesOnlySupportedGrantAndCancellationDoesNotPublish() async throws {
        let config = try NativeAuthorizationConfiguration(
            authorizationOrigin: URL(string: "https://id.example.test")!, clientID: "ios-fixture",
            audience: "https://mdc.example.test/api", connection: "google-oauth2",
            redirect: URL(string: "com.multidevicecontext.ipad://id.example.test/ios/com.multidevicecontext.ipad/callback")!
        )
        let coordinator = NativeAuthorizationCoordinator()
        do {
            _ = try await coordinator.grant(config) { _ in throw CancellationError() }
            XCTFail("Cancelled system browser returned grant")
        } catch { XCTAssertTrue(error is CancellationError) }

        let grant = try await coordinator.grant(config, selectAccount: true) { url in
            let params = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
            let state = try XCTUnwrap(params.first { $0.name == "state" }?.value)
            XCTAssertEqual(params.first { $0.name == "prompt" }?.value, "select_account")
            return URL(string: "com.multidevicecontext.ipad://id.example.test/ios/com.multidevicecontext.ipad/callback?state=\(state)&code=fixture-code")!
        }
        XCTAssertEqual(grant.code, "fixture-code")
    }

    func testSignOutDuringBrowserWaitInvalidatesGrant() async throws {
        let config = try NativeAuthorizationConfiguration(
            authorizationOrigin: URL(string: "https://id.example.test")!, clientID: "ios-fixture",
            audience: "https://mdc.example.test/api", connection: "google-oauth2",
            redirect: URL(string: "com.multidevicecontext.ipad://id.example.test/ios/com.multidevicecontext.ipad/callback")!
        )
        let coordinator = NativeAuthorizationCoordinator()
        do {
            _ = try await coordinator.grant(config) { url in
                let state = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "state" }?.value)
                coordinator.invalidate()
                return URL(string: "com.multidevicecontext.ipad://id.example.test/ios/com.multidevicecontext.ipad/callback?state=\(state)&code=late-code")!
            }
            XCTFail("Signed-out browser result returned grant")
        } catch { XCTAssertTrue(error is CancellationError) }
    }
}
