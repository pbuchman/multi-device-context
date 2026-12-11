import CryptoKit
import Foundation

/// Output of the local test verifier or a future reviewed, issuer-pinned JWS SDK.
/// The verifier must also reject ambiguous compact/JSON encodings and unknown keys.
/// The bootstrap does not enable a live verifier without trusted native configuration.
struct SignatureVerifiedNativeIDToken: Sendable {
    let issuer: URL
    let algorithm: String
    let keyID: String
    let payload: Data
}

/// The result contains claims only, never the ID token or access/refresh tokens.
struct NativeIDTokenIdentity: Equatable, Sendable {
    let issuer: URL
    let subject: String
    let mdcUID: String
}

enum NativeIDTokenError: Error, Equatable { case malformed, unverified, invalidClaims }

/// A claims policy after JWS verification. Not a JWT signature verifier or token endpoint.
/// A live adapter must use reviewed issuer-scoped trusted keys and never take key URLs
/// or key material from a JWS header. Only an authorization receipt from the original
/// native attempt may supply expected issuer, client and nonce.
enum NativeIDTokenBoundary {
    static func verify(_ raw: String, for grant: NativeAuthorizationGrant, at now: Date,
                       verifySignature: (String, URL) throws -> SignatureVerifiedNativeIDToken) throws -> NativeIDTokenIdentity {
        guard (5...32_768).contains(raw.utf8.count) else { throw NativeIDTokenError.malformed }
        let fields = raw.split(separator: ".", omittingEmptySubsequences: false)
        guard fields.count == 3, fields.allSatisfy({ field in
            !field.isEmpty && field.utf8.allSatisfy(isBase64URLByte)
        }) else { throw NativeIDTokenError.malformed }
        let verified: SignatureVerifiedNativeIDToken
        do { verified = try verifySignature(raw, grant.issuer) }
        catch { throw NativeIDTokenError.unverified }
        guard verified.issuer.absoluteString == grant.issuer.absoluteString, verified.algorithm == "RS256",
              (1...256).contains(verified.keyID.utf8.count), verified.keyID.utf8.allSatisfy({ (33...126).contains($0) }),
              (2...16_384).contains(verified.payload.count) else { throw NativeIDTokenError.unverified }
        guard let claims = try? JSONDecoder().decode(Claims.self, from: verified.payload),
              claims.iss == grant.issuer.absoluteString, claims.aud.values == [grant.clientID],
              claims.azp == nil || claims.azp == grant.clientID,
              claims.nonce == grant.nonce,
              claims.sub.hasPrefix("google-oauth2|"),
              (("google-oauth2|".utf8.count + 1)...255).contains(claims.sub.utf8.count),
              claims.sub.utf8.allSatisfy({ (33...126).contains($0) }) else {
            throw NativeIDTokenError.invalidClaims
        }
        let clock = now.timeIntervalSince1970
        guard clock.isFinite, claims.exp.isFinite, claims.iat.isFinite,
              claims.exp > clock, claims.iat > 0, claims.iat <= clock + 15, claims.iat < claims.exp,
              claims.nbf.map({ $0.isFinite && $0 > 0 && $0 <= clock && $0 < claims.exp }) ?? true else {
            throw NativeIDTokenError.invalidClaims
        }
        // Exact algorithm of the server access-token verifier; neither claim is normalized.
        let ownerKey = Data("\(claims.iss)\0\(claims.sub)".utf8)
        let uid = Data(SHA256.hash(data: ownerKey)).base64EncodedString()
            .replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        return NativeIDTokenIdentity(issuer: grant.issuer, subject: claims.sub, mdcUID: uid)
    }

    private static func isBase64URLByte(_ byte: UInt8) -> Bool {
        (65...90).contains(byte) || (97...122).contains(byte) || (48...57).contains(byte) || byte == 45 || byte == 95
    }

    private struct Claims: Decodable {
        let iss: String
        let sub: String
        let nonce: String
        let aud: Audience
        let azp: String?
        let iat: Double
        let exp: Double
        let nbf: Double?
    }

    private struct Audience: Decodable {
        let values: [String]
        init(from decoder: Decoder) throws {
            let value = try decoder.singleValueContainer()
            if let audience = try? value.decode(String.self) { values = [audience] }
            else { values = try value.decode([String].self) }
        }
    }
}
