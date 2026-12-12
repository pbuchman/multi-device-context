import Foundation
import Security
import XCTest
@testable import MdcSessionCore

final class NativeIDTokenBoundaryTests: XCTestCase {
    private let issuer = URL(string: "https://identity.example.test/")!
    private let client = "fixture-ipad-public"
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    func testEphemeralRS256SignatureAndKeyRotation() throws {
        let old = try signingKey()
        let new = try signingKey()
        let grant = testGrant()
        let oldToken = try sign(defaultClaims(grant), kid: "old-key", key: old)
        let newToken = try sign(defaultClaims(grant), kid: "new-key", key: new)
        let oldOnly = try fixtureVerifier(["old-key": old])
        let newOnly = try fixtureVerifier(["new-key": new])
        XCTAssertEqual(try verify(oldToken, grant, oldOnly).subject, "google-oauth2|synthetic-subject")
        XCTAssertThrowsError(try verify(newToken, grant, oldOnly))
        XCTAssertEqual(try verify(newToken, grant, newOnly).subject, "google-oauth2|synthetic-subject")
        XCTAssertThrowsError(try verify(oldToken, grant, newOnly))
        XCTAssertThrowsError(try verify(try sign(defaultClaims(grant), kid: "new-key", key: old), grant, newOnly))
        XCTAssertThrowsError(try verify(String(newToken.dropLast()) + ".", grant, newOnly))
    }

    func testSignedClaimsStillRejectWrongIssuerAudienceNonceAlgorithmAndExpiry() throws {
        let key = try signingKey()
        let validate = try fixtureVerifier(["current": key])
        let grant = testGrant()
        for (field, invalid): (String, Any) in [
            ("iss", "https://another.example.test/"), ("iss", "https://identity.example.test"),
            ("aud", "not-this-client"), ("aud", [client, "unreviewed"]), ("aud", [client, client]),
            ("azp", "not-this-client"), ("nonce", "not-this-attempt"),
            ("exp", now.timeIntervalSince1970), ("exp", "1800000300"),
            ("iat", now.timeIntervalSince1970 + 300), ("nbf", now.timeIntervalSince1970 + 300),
            ("sub", ""), ("sub", "bad\nsubject"), ("sub", "google-oauth2|"),
            ("sub", "auth0|wrong-provider"), ("sub", "google-oauth2|ą"),
            ("sub", "google-oauth2|" + String(repeating: "a", count: 255)),
        ] {
            var claims = defaultClaims(grant)
            claims[field] = invalid
            let token = try sign(claims, kid: "current", key: key)
            XCTAssertThrowsError(try verify(token, grant, validate), field)
        }
        XCTAssertThrowsError(try verify(try sign(defaultClaims(grant), kid: "current", algorithm: "none", key: key), grant, validate))
        XCTAssertThrowsError(try verify(try sign(defaultClaims(grant), kid: "current", algorithm: "HS256", key: key), grant, validate))
    }

    func testRejectsMalformedWireInputsAndNeverReturnsRawToken() throws {
        let key = try signingKey()
        let validate = try fixtureVerifier(["current": key])
        let grant = testGrant()
        var claims = defaultClaims(grant)
        claims.removeValue(forKey: "nonce")
        XCTAssertThrowsError(try verify(try sign(claims, kid: "current", key: key), grant, validate))
        claims = defaultClaims(grant)
        claims["aud"] = [client]
        let token = try sign(claims, kid: "current", key: key)
        let accepted = try verify(token, grant, validate)
        XCTAssertEqual(accepted.issuer, issuer)
        XCTAssertEqual(accepted.mdcUID, "iJZ-bIvV8q8rpPl3QR85btTeavGqTFX5S4r9xKnz3bc")
        XCTAssertEqual(String(describing: accepted).contains(token), false)
        for input in ["", "not.jwt", "a.b.c.extra", "=..", String(repeating: "a", count: 32_769)] {
            XCTAssertThrowsError(try verify(input, grant, validate))
        }
        let confusedHeader = try sign(claims, kid: "current", key: key, extras: ["jku": "https://untrusted.example.test/keys"])
        XCTAssertThrowsError(try verify(confusedHeader, grant, validate))
        let original = try JSONSerialization.data(withJSONObject: defaultClaims(grant), options: [.sortedKeys, .withoutEscapingSlashes])
        let duplicate = Data(("{\"aud\":\"arbitrary\"," + String(decoding: original.dropFirst(), as: UTF8.self)).utf8)
        XCTAssertThrowsError(try verify(try sign(defaultClaims(grant), kid: "current", key: key, payload: duplicate), grant, validate))
    }

    func testBoundaryIndependentlyRequiresTrustedAlgorithmIssuerAndKeyMetadata() throws {
        let grant = testGrant()
        let payload = try JSONSerialization.data(withJSONObject: defaultClaims(grant))
        let signedShape = "fixture.header.signature"
        XCTAssertThrowsError(try verify(signedShape, grant) { _, expected in
            SignatureVerifiedNativeIDToken(issuer: expected, algorithm: "HS256", keyID: "approved", payload: payload)
        })
        XCTAssertThrowsError(try verify(signedShape, grant) { _, _ in
            SignatureVerifiedNativeIDToken(issuer: URL(string: "https://unrelated.example.test/")!, algorithm: "RS256", keyID: "approved", payload: payload)
        })
        XCTAssertThrowsError(try verify(signedShape, grant) { _, expected in
            SignatureVerifiedNativeIDToken(issuer: expected, algorithm: "RS256", keyID: "bad\nkey", payload: payload)
        })
        XCTAssertThrowsError(try verify("not-a-token", grant) { _, _ in
            XCTFail("Malformed input reached signature verifier")
            throw FixtureError.rejected
        })
    }

    func testProjectsUsableProfileFieldsFromVerifiedGoogleClaims() throws {
        let key = try signingKey()
        let verifier = try fixtureVerifier(["current": key])
        let grant = testGrant()
        let email = "fixture@example.test"
        let profiles: [([String: Any], String?, String?)] = [
            (["name": "  Łucja Test  ", "email": email, "email_verified": true], "Łucja Test", email),
            (["email": email, "email_verified": true], email, email),
            (["name": "Fixture", "email": email, "email_verified": false], "Fixture", nil),
            (["name": "Fixture", "email": email, "email_verified": "true"], "Fixture", nil),
            (["name": "Fixture", "email": email], "Fixture", nil),
            (["name": "Fixture", "email": "invalid address", "email_verified": true], "Fixture", nil),
            (["name": "  ", "email": email, "email_verified": false], nil, nil),
            (["name": "Unsafe\nlabel", "email": email, "email_verified": true], email, email),
            (["name": String(repeating: "a", count: 257), "email": "a@@b", "email_verified": true], nil, nil),
        ]
        for (profile, name, address) in profiles {
            let claims = defaultClaims(grant).merging(profile) { _, field in field }
            let token = try sign(claims, kid: "current", key: key)
            let account = try verify(token, grant, verifier).workspaceAccount
            XCTAssertEqual(account?.name, name)
            XCTAssertEqual(account?.email, address)
        }

        var claims = defaultClaims(grant)
        claims["name"] = "Valid display"
        claims["nonce"] = "another-attempt"
        XCTAssertThrowsError(try verify(try sign(claims, kid: "current", key: key), grant, verifier))
    }

    func testWrongStateCannotReachSyntheticExchangeAndValidStateIsOneUse() async throws {
        let configuration = try NativeAuthorizationConfiguration(
            authorizationOrigin: URL(string: "https://identity.example.test")!, clientID: client,
            audience: "https://api.example.test", connection: "google-oauth2",
            redirect: URL(string: "com.multidevicecontext.ipad://identity.example.test/ios/com.multidevicecontext.ipad/callback")!
        )
        let flow = NativeAuthorizationFlow()
        let attempt = try await flow.begin(configuration)
        let items = URLComponents(url: attempt.url, resolvingAgainstBaseURL: false)!.queryItems!
        var callback = URLComponents(string: items.first { $0.name == "redirect_uri" }!.value!)!
        let key = try signingKey()
        let verifier = try fixtureVerifier(["current": key])
        var exchangeCalls = 0
        func exchange(_ url: URL) async throws -> NativeIDTokenIdentity {
            let grant = try await flow.receive(url)
            exchangeCalls += 1
            let token = try sign(defaultClaims(grant), kid: "current", key: key)
            return try verify(token, grant, verifier)
        }
        callback.queryItems = [.init(name: "state", value: "wrong"), .init(name: "code", value: "synthetic-code")]
        do { _ = try await exchange(callback.url!); XCTFail("Wrong state produced a grant") }
        catch { XCTAssertEqual(error as? NativeAuthorizationError, .invalidCallback) }
        XCTAssertEqual(exchangeCalls, 0)
        callback.queryItems![0].value = items.first { $0.name == "state" }!.value
        let identity = try await exchange(callback.url!)
        XCTAssertEqual(identity.subject, "google-oauth2|synthetic-subject")
        XCTAssertEqual(exchangeCalls, 1)
        do { _ = try await exchange(callback.url!); XCTFail("Replay produced another grant") }
        catch { XCTAssertEqual(error as? NativeAuthorizationError, .noPending) }
        XCTAssertEqual(exchangeCalls, 1)
    }

    private func testGrant() -> NativeAuthorizationGrant {
        NativeAuthorizationGrant(code: "never-transmitted", verifier: "synthetic-verifier", nonce: "test-nonce", redirect: URL(string: "com.multidevicecontext.ipad://identity.example.test/ios/com.multidevicecontext.ipad/callback")!, issuer: issuer, clientID: client, audience: "https://api.example.test")
    }
    private func defaultClaims(_ grant: NativeAuthorizationGrant) -> [String: Any] {
        ["iss": grant.issuer.absoluteString, "aud": grant.clientID, "sub": "google-oauth2|synthetic-subject",
         "iat": now.timeIntervalSince1970 - 20, "exp": now.timeIntervalSince1970 + 300, "nonce": grant.nonce]
    }
    private func signingKey() throws -> SecKey {
        try XCTUnwrap(SecKeyCreateRandomKey([kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeySizeInBits: 2048,
                                           kSecPrivateKeyAttrs: [kSecAttrIsPermanent: false],
                                           kSecPublicKeyAttrs: [kSecAttrIsPermanent: false]] as CFDictionary, nil))
    }
    private func sign(_ claims: [String: Any], kid: String, algorithm: String = "RS256", key: SecKey, extras: [String: Any] = [:], payload: Data? = nil) throws -> String {
        let header = ["alg": algorithm, "kid": kid].merging(extras) { current, _ in current }
        let data = try payload ?? JSONSerialization.data(withJSONObject: claims, options: [.sortedKeys, .withoutEscapingSlashes])
        let signed = b64(try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys, .withoutEscapingSlashes])) + "." + b64(data)
        let signature = try XCTUnwrap(SecKeyCreateSignature(key, .rsaSignatureMessagePKCS1v15SHA256, Data(signed.utf8) as CFData, nil) as Data?)
        return signed + "." + b64(signature)
    }
    private func fixtureVerifier(_ privateKeys: [String: SecKey]) throws -> (String, URL) throws -> SignatureVerifiedNativeIDToken {
        let publicKeys = try privateKeys.mapValues { try XCTUnwrap(SecKeyCopyPublicKey($0)) }
        return { token, expectedIssuer in
            guard expectedIssuer == self.issuer else { throw FixtureError.rejected }
            let pieces = token.split(separator: ".", omittingEmptySubsequences: false)
            guard pieces.count == 3, let bytes = self.unb64(pieces[0]), let payload = self.unb64(pieces[1]),
                  let signature = self.unb64(pieces[2]), let header = try JSONSerialization.jsonObject(with: bytes) as? [String: String],
                  Set(header.keys) == ["alg", "kid"], let kid = header["kid"], let key = publicKeys[kid],
                  let alg = header["alg"], alg == "RS256",
                  try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys, .withoutEscapingSlashes]) == bytes,
                  SecKeyVerifySignature(key, .rsaSignatureMessagePKCS1v15SHA256, Data("\(pieces[0]).\(pieces[1])".utf8) as CFData, signature as CFData, nil) else {
                throw FixtureError.rejected
            }
            // Deliberately canonical fixture format. A reviewed real SDK must supply production JWS/JWT semantics.
            let parsed = try JSONSerialization.jsonObject(with: payload)
            guard try JSONSerialization.data(withJSONObject: parsed, options: [.sortedKeys, .withoutEscapingSlashes]) == payload else { throw FixtureError.rejected }
            return SignatureVerifiedNativeIDToken(issuer: expectedIssuer, algorithm: alg, keyID: kid, payload: payload)
        }
    }
    private func verify(_ token: String, _ grant: NativeAuthorizationGrant, _ signature: (String, URL) throws -> SignatureVerifiedNativeIDToken) throws -> NativeIDTokenIdentity {
        try NativeIDTokenBoundary.verify(token, for: grant, at: now, verifySignature: signature)
    }
    private func b64(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
    }
    private func unb64(_ value: Substring) -> Data? {
        guard !value.isEmpty else { return nil }
        let padded = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + String(repeating: "=", count: (4 - value.count % 4) % 4)
        guard let decoded = Data(base64Encoded: padded), b64(decoded) == value else { return nil }
        return decoded
    }
    private enum FixtureError: Error { case rejected }
}
