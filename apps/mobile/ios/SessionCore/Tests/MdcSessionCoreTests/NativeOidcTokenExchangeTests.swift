import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeOidcTokenExchangeTests: XCTestCase {
    func testNativeExchangesCodeOnceAtPinnedEndpointAndVerifierBindsIdentity() async throws {
        let grant = try await fixtureGrant()
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let payload = try JSONSerialization.data(withJSONObject: [
            "iss": grant.issuer.absoluteString, "aud": grant.clientID, "nonce": grant.nonce,
            "sub": "google-oauth2|synthetic", "iat": now.timeIntervalSince1970 - 20, "exp": now.timeIntervalSince1970 + 300,
        ])
        let response = Data(#"{"token_type":"Bearer","access_token":"fixture-bearer","refresh_token":"fixture-refresh","id_token":"a.b.c","expires_in":300}"#.utf8)
        let exchanger = NativeOidcTokenExchange(transport: { request in
            XCTAssertEqual(request.url?.absoluteString, "https://id.example.test/oauth/token")
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            XCTAssertFalse(request.httpShouldHandleCookies)
            let form = String(decoding: try XCTUnwrap(request.httpBody), as: UTF8.self)
            XCTAssertTrue(form.contains("code_verifier=" + grant.verifier))
            XCTAssertTrue(form.contains("grant_type=authorization_code"))
            XCTAssertFalse(form.contains("client_secret"))
            return .init(status: 200, body: response)
        }, verifySignature: { token, issuer in
            XCTAssertEqual(token, "a.b.c")
            XCTAssertEqual(issuer, grant.issuer)
            return .init(issuer: issuer, algorithm: "RS256", keyID: "test", payload: payload)
        })
        let verified = try await exchanger.exchange(grant, now: now)
        XCTAssertEqual(verified.identity.subject, "google-oauth2|synthetic")
        XCTAssertFalse((verified as Any) is any Encodable)
        do {
            _ = try await exchanger.exchange(grant, now: now)
            XCTFail("Code reuse reached transport")
        } catch { XCTAssertEqual(error as? NativeOidcTokenExchange.Failure, .reusedGrant) }
    }

    private func fixtureGrant() async throws -> NativeAuthorizationGrant {
        let origin = URL(string: "https://id.example.test")!
        let redirect = URL(string: "com.multidevicecontext.ipad://id.example.test/ios/com.multidevicecontext.ipad/callback")!
        let config = try NativeAuthorizationConfiguration(authorizationOrigin: origin, clientID: "ios-fixture", audience: "https://mdc.example.test/api", connection: "google-oauth2", redirect: redirect)
        let flow = NativeAuthorizationFlow()
        let attempt = try await flow.begin(config)
        let items = URLComponents(url: attempt.url, resolvingAgainstBaseURL: false)?.queryItems
        let state = try XCTUnwrap(items?.first { $0.name == "state" }?.value)
        return try await flow.receive(URL(string: redirect.absoluteString + "?state=" + state + "&code=fixture-code")!, for: attempt)
    }
}
