import Foundation
import Security
import XCTest
@testable import MdcSessionCore

final class NativeOidcIssuerKeysTests: XCTestCase {
    private let issuer = URL(string: "https://issuer.example.test/")!

    func testRealSignatureUsesPinnedDiscoveryAndReusesKeys() async throws {
        let key = try signingKey()
        let service = try transport(profiles: [[jwk("first", key)]])
        let verifier = try makeVerifier(service)
        let raw = try sign(key)
        for _ in 0..<2 {
            let result = try await verifier.verifySignature(raw, issuer: issuer)
            XCTAssertEqual(result.issuer, issuer)
            XCTAssertEqual(result.algorithm, "RS256")
            XCTAssertEqual(result.keyID, "first")
            XCTAssertEqual(result.payload, Data("{ \"iss\" : \"https://issuer.example.test/\" }".utf8))
        }
        let paths = await service.requests
        XCTAssertEqual(paths, ["/.well-known/openid-configuration", "/.well-known/jwks.json"])
    }

    func testUnknownKidRefreshesOnlyOnceAndKnownBadSignatureNeverRefreshes() async throws {
        let old = try signingKey(), new = try signingKey()
        let service = try transport(profiles: [[jwk("first", old)], [jwk("second", new)]])
        let verifier = try makeVerifier(service)
        _ = try await verifier.verifySignature(try sign(old), issuer: issuer)
        let updated = try await verifier.verifySignature(try sign(new, kid: "second"), issuer: issuer)
        XCTAssertEqual(updated.keyID, "second")
        await rejects(verifier, try sign(old, kid: "second"), as: .invalidSignature)
        var requests = await service.requests
        XCTAssertEqual(requests.filter { $0 == "/.well-known/jwks.json" }.count, 2)
        await rejects(verifier, try sign(new, kid: "absent"), as: .unknownKey)
        requests = await service.requests
        XCTAssertEqual(requests.filter { $0 == "/.well-known/jwks.json" }.count, 3)
    }

    func testRejectsWrongIssuerUntrustedHeadersAndAmbiguousJSONBeforeFetching() async throws {
        let key = try signingKey()
        let service = try transport(profiles: [[jwk("first", key)]])
        let verifier = try makeVerifier(service)
        let raw = try sign(key)
        await rejects(verifier, raw, issuer: URL(string: "https://evil.example.test/")!, as: .unexpectedIssuer)
        for header in [
            #"{"alg":"none","kid":"first"}"#, #"{"alg":"HS256","kid":"first"}"#,
            #"{"alg":"RS256","kid":"first","crit":[]}"#,
            #"{"alg":"RS256","kid":"first","b64":false}"#,
            #"{"alg":"RS256","kid":"first","jku":"https://evil.example.test/keys"}"#,
            #"{"alg":"RS256","kid":"first","jwk":{}}"#,
            #"{"alg":"RS256","kid":"first","x5u":"https://evil.example.test/keys"}"#,
            #"{"alg":"RS256","kid":"first","x5c":[]}"#,
            #"{"alg":"RS256","kid":"first","k\u0069d":"first"}"#,
            #"{"alg":"RS256","kid":"first","typ":null}"#,
        ] {
            await rejects(verifier, try sign(key, header: header), as: .malformedToken)
        }
        let payloads = [#"{"aud":"one","\u0061ud":"two"}"#, #"{"x":[{"v":1,"v":2}]}"#,
                        #"{"value":01}"#, String(repeating: "{\"nested\":", count: 40) + "null" + String(repeating: "}", count: 40)]
        for payload in payloads {
            await rejects(verifier, try sign(key, payload: payload), as: .malformedToken)
        }
        let parts = raw.split(separator: ".").map(String.init)
        for invalid in [parts[0] + "=." + parts[1] + "." + parts[2], parts[0] + "." + parts[1] + "." + aliasedLowBits(parts[2]),
                        parts[0] + ".AB." + parts[2], parts[0] + "." + parts[1] + "."] {
            await rejects(verifier, invalid, as: .malformedToken)
        }
        let requests = await service.requests
        XCTAssertEqual(requests, [])
    }

    func testRejectsDiscoveryRedirectCrossOriginPathAndDuplicateMembers() async throws {
        let key = try signingKey()
        let raw = try sign(key)
        for document in [
            #"{"issuer":"https://evil.example.test/","jwks_uri":"https://issuer.example.test/.well-known/jwks.json"}"#,
            #"{"issuer":"https://issuer.example.test/","jwks_uri":"https://evil.example.test/.well-known/jwks.json"}"#,
            #"{"issuer":"https://issuer.example.test/","jwks_uri":"https://issuer.example.test/different.json"}"#,
            #"{"issuer":"https://issuer.example.test/","issuer":"https://issuer.example.test/","jwks_uri":"https://issuer.example.test/.well-known/jwks.json"}"#,
        ] {
            let service = try transport(profiles: [[jwk("first", key)]], discovery: Data(document.utf8))
            await rejects(try makeVerifier(service), raw, as: .invalidDiscovery)
            let requests = await service.requests
            XCTAssertEqual(requests, ["/.well-known/openid-configuration"])
        }
        let redirected = try transport(profiles: [[jwk("first", key)]], redirectDiscovery: true)
        await rejects(try makeVerifier(redirected), raw, as: .invalidHTTP)
        let requests = await redirected.requests
        XCTAssertEqual(requests, ["/.well-known/openid-configuration"])
        let forgedFinal = try transport(profiles: [[jwk("first", key)]], forgedFinalJwksURL: true)
        await rejects(try makeVerifier(forgedFinal), raw, as: .invalidHTTP)
    }

    func testRejectsDuplicateKeyIDsUnusableSigningKeyAndOversizedResponses() async throws {
        let key = try signingKey()
        let raw = try sign(key)
        let good = try jwk("first", key)
        var invalid = good
        invalid["use"] = "enc"
        let wrongUse = try transport(profiles: [[invalid]])
        await rejects(try makeVerifier(wrongUse), raw, as: .invalidJWKS)
        let duplicate = try transport(profiles: [[good, good]])
        await rejects(try makeVerifier(duplicate), raw, as: .invalidJWKS)
        invalid = good
        invalid["e"] = "AAEAAQ" // non-minimal unsigned integer
        let integerAlias = try transport(profiles: [[invalid]])
        await rejects(try makeVerifier(integerAlias), raw, as: .invalidJWKS)
        let oversized = try transport(profiles: [[good]], discovery: Data(repeating: 32, count: 131_073))
        await rejects(try makeVerifier(oversized), raw, as: .invalidHTTP)
        for service in [wrongUse, duplicate, integerAlias] {
            let paths = await service.requests
            XCTAssertEqual(paths.filter { $0 == "/.well-known/jwks.json" }.count, 1)
        }
    }

    func testInvalidIssuerConfigurationNeverStartsNetworking() {
        for value in ["http://issuer.example.test/", "https://issuer.example.test",
                      "https://issuer.example.test:443/", "https://issuer.example.test/path/",
                      "https://user@issuer.example.test/", "https://issuer.example.test/?a=1",
                      "https://Issuer.example.test/", "https://127.0.0.1/"] {
            XCTAssertThrowsError(try NativeOidcIssuerKeys(issuer: URL(string: value)!))
        }
    }

    private actor LocalKeyService {
        let discovery: Data
        let profiles: [Data]
        let redirectDiscovery: Bool
        let forgedFinalJwksURL: Bool
        var position = 0
        var requests: [String] = []

        init(discovery: Data, profiles: [Data], redirectDiscovery: Bool, forgedFinalJwksURL: Bool) {
            self.discovery = discovery
            self.profiles = profiles
            self.redirectDiscovery = redirectDiscovery
            self.forgedFinalJwksURL = forgedFinalJwksURL
        }

        func send(_ request: URLRequest, limit: Int) throws -> NativeOidcIssuerKeys.Response {
            let url = try XCTUnwrap(request.url)
            XCTAssertEqual(url.host, "issuer.example.test")
            XCTAssertEqual(url.scheme, "https")
            XCTAssertNil(url.query)
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertFalse(request.httpShouldHandleCookies)
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            XCTAssertTrue((1...131_072).contains(limit))
            requests.append(url.path)
            switch url.path {
            case "/.well-known/openid-configuration":
                return .init(status: redirectDiscovery ? 302 : 200, url: url, body: discovery)
            case "/.well-known/jwks.json":
                let document = profiles[min(position, profiles.count - 1)]
                position += 1
                return .init(status: 200, url: forgedFinalJwksURL ? URL(string: "https://evil.example.test/keys")! : url, body: document)
            default:
                XCTFail("Unpinned transport path")
                throw URLError(.unsupportedURL)
            }
        }
    }

    private func transport(profiles: [[[String: Any]]], discovery: Data? = nil, redirectDiscovery: Bool = false,
                           forgedFinalJwksURL: Bool = false) throws -> LocalKeyService {
        let trusted = try JSONSerialization.data(withJSONObject: [
            "issuer": issuer.absoluteString, "jwks_uri": issuer.absoluteString + ".well-known/jwks.json"
        ])
        return LocalKeyService(discovery: discovery ?? trusted, profiles: try profiles.map {
            try JSONSerialization.data(withJSONObject: ["keys": $0])
        }, redirectDiscovery: redirectDiscovery, forgedFinalJwksURL: forgedFinalJwksURL)
    }

    private func makeVerifier(_ service: LocalKeyService) throws -> NativeOidcIssuerKeys {
        try NativeOidcIssuerKeys(issuer: issuer) { try await service.send($0, limit: $1) }
    }

    private func rejects(_ verifier: NativeOidcIssuerKeys, _ token: String, issuer other: URL? = nil,
                         as expected: NativeOidcIssuerKeys.Failure,
                         file: StaticString = #filePath, line: UInt = #line) async {
        do {
            _ = try await verifier.verifySignature(token, issuer: other ?? issuer)
            XCTFail("Unexpectedly accepted input", file: file, line: line)
        } catch {
            XCTAssertEqual(error as? NativeOidcIssuerKeys.Failure, expected, file: file, line: line)
        }
    }

    private func signingKey() throws -> SecKey {
        try XCTUnwrap(SecKeyCreateRandomKey([kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeySizeInBits: 2048,
                                           kSecPrivateKeyAttrs: [kSecAttrIsPermanent: false],
                                           kSecPublicKeyAttrs: [kSecAttrIsPermanent: false]] as CFDictionary, nil))
    }

    private func jwk(_ kid: String, _ key: SecKey) throws -> [String: Any] {
        let publicKey = try XCTUnwrap(SecKeyCopyPublicKey(key))
        let encoded = try XCTUnwrap(SecKeyCopyExternalRepresentation(publicKey, nil) as Data?)
        let bytes = Array(encoded)
        var offset = 0
        func value(_ tag: UInt8) throws -> Data {
            XCTAssertEqual(bytes[offset], tag)
            offset += 1
            var length = Int(bytes[offset])
            offset += 1
            if length > 127 {
                let digits = length - 128
                length = 0
                for _ in 0..<digits { length = length * 256 + Int(bytes[offset]); offset += 1 }
            }
            return Data(bytes[offset..<(offset + length)])
        }
        _ = try value(48)
        let modulus = try value(2)
        offset += modulus.count
        let exponent = try value(2)
        return ["kid": kid, "kty": "RSA", "alg": "RS256", "use": "sig", "key_ops": ["verify"],
                "n": b64(Data(modulus.drop(while: { $0 == 0 }))), "e": b64(Data(exponent.drop(while: { $0 == 0 }))),
                "x5c": ["synthetic fixture certificate metadata not used"]]
    }

    private func sign(_ key: SecKey, kid: String = "first", header: String? = nil,
                      payload: String = "{ \"iss\" : \"https://issuer.example.test/\" }") throws -> String {
        let protected = header ?? "{ \"typ\" : \"JWT\", \"kid\" : \"\(kid)\", \"alg\" : \"RS256\" }"
        let signed = b64(Data(protected.utf8)) + "." + b64(Data(payload.utf8))
        let signature = try XCTUnwrap(SecKeyCreateSignature(key, .rsaSignatureMessagePKCS1v15SHA256, Data(signed.utf8) as CFData, nil) as Data?)
        return signed + "." + b64(signature)
    }

    private func b64(_ value: Data) -> String {
        value.base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
    }
    private func aliasedLowBits(_ value: String) -> String {
        let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        let current = alphabet.firstIndex(of: value.last!)!
        return String(value.dropLast()) + String(alphabet[current + 1])
    }
}
