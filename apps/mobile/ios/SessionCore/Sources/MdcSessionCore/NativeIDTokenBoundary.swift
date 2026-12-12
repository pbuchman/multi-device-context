import CryptoKit
import Foundation

/// Display-only account details. No subject, credentials, or authorization state.
public struct NativeIpadWorkspaceAccount: Equatable, Sendable {
    public let name: String
    public let email: String?

    init?(name: String?, verifiedEmail: String?) {
        let label = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = label.flatMap { value in
            (1...256).contains(value.utf8.count) &&
                value.rangeOfCharacter(from: .controlCharacters.union(.newlines)) == nil ? value : nil
        }
        let email = verifiedEmail.flatMap { value in
            let parts = value.split(separator: "@", omittingEmptySubsequences: false)
            return value.utf8.count <= 254 && parts.count == 2 && parts.allSatisfy { !$0.isEmpty } &&
                value.rangeOfCharacter(from: .controlCharacters.union(.whitespacesAndNewlines)) == nil ? value : nil
        }
        guard let display = displayName ?? email else { return nil }
        self.name = display
        self.email = email
    }
}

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
    let workspaceAccount: NativeIpadWorkspaceAccount?

    init(issuer: URL, subject: String, mdcUID: String, workspaceAccount: NativeIpadWorkspaceAccount? = nil) {
        self.issuer = issuer
        self.subject = subject
        self.mdcUID = mdcUID
        self.workspaceAccount = workspaceAccount
    }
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
        let profile = try? JSONDecoder().decode(Profile.self, from: verified.payload)
        return NativeIDTokenIdentity(issuer: grant.issuer, subject: claims.sub, mdcUID: uid, workspaceAccount: profile?.account)
    }

    /// Validate the profile returned by the pinned issuer for an already activated legacy owner.
    static func verifyUserInfo(_ payload: Data, subject: String) throws -> NativeIpadWorkspaceAccount {
        guard (2...16_384).contains(payload.count),
              let claims = try? UniqueJSONObject.parse(payload),
              let returnedSubject = claims["sub"] as? String, returnedSubject.utf8.elementsEqual(subject.utf8),
              let account = (try? JSONDecoder().decode(Profile.self, from: payload))?.account else {
            throw NativeIDTokenError.invalidClaims
        }
        return account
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

    private struct Profile: Decodable {
        let account: NativeIpadWorkspaceAccount?
        private enum CodingKeys: String, CodingKey { case name, email, emailVerified = "email_verified" }

        init(from decoder: Decoder) throws {
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            let name = try? fields.decode(String.self, forKey: .name)
            let isVerified = (try? fields.decode(Bool.self, forKey: .emailVerified)) == true
            let email = isVerified ? try? fields.decode(String.self, forKey: .email) : nil
            account = .init(name: name, verifiedEmail: email)
        }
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
