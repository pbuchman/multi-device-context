import CryptoKit
import Foundation
import XCTest
@testable import MdcSessionCore

final class NativeAuthorizationTests: XCTestCase {
    private let issuer = URL(string: "https://identity.example.test")!
    private let callback = URL(string: "com.multidevicecontext.ipad://identity.example.test/ios/com.multidevicecontext.ipad/callback")!

    func testNativeRequestUsesFreshStateNonceAndS256WithoutDisclosingVerifier() async throws {
        let flow = NativeAuthorizationFlow()
        let request = try await flow.begin(configuration())
        let parameters = query(request.url)
        XCTAssertEqual(request.url.scheme, "https")
        XCTAssertEqual(request.url.host, issuer.host)
        XCTAssertEqual(request.url.path, "/authorize")
        XCTAssertEqual(parameters["response_type"], "code")
        XCTAssertEqual(parameters["connection"], "google-oauth2")
        XCTAssertEqual(parameters["redirect_uri"], callback.absoluteString)
        XCTAssertEqual(parameters["code_challenge_method"], "S256")
        XCTAssertEqual(parameters["scope"], "openid profile email offline_access")
        XCTAssertNil(parameters["code_verifier"])
        XCTAssertNil(parameters["client_secret"])
        let grant = try await flow.receive(redirect(state: try XCTUnwrap(parameters["state"])))
        XCTAssertEqual(grant.code, "synthetic-code")
        XCTAssertEqual(grant.nonce, parameters["nonce"])
        XCTAssertEqual(grant.verifier.count, 43)
        XCTAssertEqual(parameters["code_challenge"], base64URL(Data(SHA256.hash(data: Data(grant.verifier.utf8)))))
        XCTAssertNotEqual(grant.verifier, parameters["state"])
        XCTAssertNotEqual(grant.nonce, parameters["state"])
        XCTAssertNotEqual(grant.nonce, grant.verifier)
        XCTAssertEqual(grant.redirect, callback)
        XCTAssertEqual(grant.issuer.absoluteString, issuer.absoluteString + "/")
        XCTAssertEqual(grant.clientID, "fixture-public")
        XCTAssertEqual(grant.audience, "https://api.example.test")
        let next = query(try await flow.begin(configuration()).url)
        XCTAssertNotEqual(next["state"], parameters["state"])
        XCTAssertNotEqual(next["code_challenge"], parameters["code_challenge"])
        XCTAssertNotEqual(next["nonce"], parameters["nonce"])
    }

    func testWrongEndpointStateAmbiguityAndReplayFailClosed() async throws {
        let flow = NativeAuthorizationFlow()
        let state = try await begin(flow)
        await expect(.invalidCallback) { try await flow.receive(self.redirect(state: state, host: "impostor.example.test")) }
        await expect(.invalidCallback) { try await flow.receive(self.redirect(state: state, path: "/wrong/callback")) }
        await expect(.invalidCallback) { try await flow.receive(self.redirect(state: state, fragment: "fragment")) }
        await expect(.invalidCallback) { try await flow.receive(self.redirect(state: state, extra: [URLQueryItem(name: "state", value: state)])) }
        await expect(.invalidCallback) { try await flow.receive(self.redirect(state: state, extra: [URLQueryItem(name: "error", value: "access_denied")])) }
        await expect(.invalidCallback) { try await flow.receive(self.redirect(state: "not-this-state")) }
        await expect(.invalidCallback) { try await flow.receive(self.redirect(state: state, extra: [.init(name: "iss", value: "https://different.example.test/")])) }
        await expect(.invalidCallback) { try await flow.receive(self.redirect(state: state, extra: [.init(name: "iss", value: self.issuer.absoluteString + "/"), .init(name: "iss", value: self.issuer.absoluteString + "/")])) }
        _ = try await flow.receive(redirect(state: state, extra: [.init(name: "iss", value: issuer.absoluteString + "/")]))
        await expect(.noPending) { try await flow.receive(self.redirect(state: state)) }
    }

    func testCancelProviderDenialAndLateCallbacksDoNotAuthorizeOrCancelNewAttempt() async throws {
        let flow = NativeAuthorizationFlow()
        let abandoned = try await flow.begin(configuration())
        let abandonedState = try XCTUnwrap(query(abandoned.url)["state"])
        await expect(.busy) { try await flow.begin(self.configuration()) }
        await flow.cancel(abandoned)
        let attempt = try await flow.begin(configuration())
        let fresh = try XCTUnwrap(query(attempt.url)["state"])
        await flow.cancel(abandoned)
        await expect(.invalidCallback) { try await flow.receive(self.redirect(state: abandonedState)) }
        let denial = redirect(state: fresh, code: nil, extra: [.init(name: "error", value: "access_denied")])
        await expect(.authorizationDenied) { try await flow.receive(denial) }
        await expect(.noPending) { try await flow.receive(self.redirect(state: fresh)) }
    }

    func testAttemptFencesCallbackEvenIfReplacementStateMatches() async throws {
        let flow = NativeAuthorizationFlow()
        let previous = try await flow.begin(configuration())
        await flow.cancel(previous)
        let attempt = try await flow.begin(configuration(), selectAccount: true)
        let params = query(attempt.url)
        XCTAssertEqual(params["prompt"], "select_account")
        let currentCallback = redirect(state: try XCTUnwrap(params["state"]))
        await expect(.invalidCallback) { try await flow.receive(currentCallback, for: previous) }
        _ = try await flow.receive(currentCallback, for: attempt)
    }

    func testExpiryUsesMonotonicTimeAndProviderConfigurationPinsCallback() async throws {
        let flow = NativeAuthorizationFlow()
        let start = ContinuousClock.now
        let state = try await begin(flow, now: start)
        await expect(.expired) { try await flow.receive(self.redirect(state: state), now: start.advanced(by: .seconds(601))) }
        XCTAssertThrowsError(try NativeAuthorizationConfiguration(authorizationOrigin: self.issuer, clientID: "fixture-public", audience: "api", connection: "google-oauth2", redirect: URL(string: "com.multidevicecontext.ipad://other.example.test/ios/com.multidevicecontext.ipad/callback")!))
        XCTAssertThrowsError(try NativeAuthorizationConfiguration(authorizationOrigin: URL(string: "http://identity.example.test")!, clientID: "fixture-public", audience: "api", connection: "google-oauth2", redirect: self.callback))
    }

    func testSessionInvalidationClearsActiveAttemptAndRejectsInvalidConnection() async throws {
        let flow = NativeAuthorizationFlow()
        let active = try await begin(flow)
        await flow.invalidateAll()
        await expect(.noPending) { try await flow.receive(self.redirect(state: active)) }
        XCTAssertThrowsError(try NativeAuthorizationConfiguration(authorizationOrigin: issuer, clientID: "fixture-public", audience: "api", connection: "google-oauth2\n&scope=broad", redirect: callback))
    }

    private func configuration() throws -> NativeAuthorizationConfiguration {
        try .init(authorizationOrigin: issuer, clientID: "fixture-public", audience: "https://api.example.test", connection: "google-oauth2", redirect: callback)
    }
    private func begin(_ flow: NativeAuthorizationFlow, now: ContinuousClock.Instant = .now) async throws -> String {
        let request = try await flow.begin(configuration(), now: now)
        return try XCTUnwrap(query(request.url)["state"])
    }
    private func redirect(state: String, host: String? = nil, path: String? = nil, fragment: String? = nil, code: String? = "synthetic-code", extra: [URLQueryItem] = []) -> URL {
        var parts = URLComponents(url: callback, resolvingAgainstBaseURL: false)!
        if let host { parts.host = host }
        if let path { parts.path = path }
        parts.fragment = fragment
        parts.queryItems = [URLQueryItem(name: "state", value: state)] + (code.map { [.init(name: "code", value: $0)] } ?? []) + extra
        return parts.url!
    }
    private func query(_ url: URL) -> [String: String] {
        Dictionary(uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).compactMap { item in item.value.map { (item.name, $0) } })
    }
    private func expect<T>(_ expected: NativeAuthorizationError, _ operation: () async throws -> T) async {
        do { _ = try await operation(); XCTFail("Expected rejection") }
        catch { XCTAssertEqual(error as? NativeAuthorizationError, expected) }
    }
    private func base64URL(_ value: Data) -> String {
        value.base64EncodedString().replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
    }
}
