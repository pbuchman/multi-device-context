import CryptoKit
import Foundation

/// Native-only OAuth token state. Does not conform to Encodable and is never a
/// bridge DTO. An access token alone does not authorize local data: the backend
/// and Firebase must validate the exact owner + installation before use.
struct NativeVerifiedOidcTokens: Sendable {
    let identity: NativeIDTokenIdentity
    let accessToken: String
    let refreshToken: String
    let expiresAt: Date
    let clientID: String
}

/// Pins the back-channel to the issuer from the one-shot authorization grant.
/// Expiration here only schedules refresh; it does not extend server grant.
actor NativeOidcTokenExchange {
    enum Failure: Error, Equatable { case reusedGrant, unavailable, invalidResponse, reauthenticate }
    private struct WireToken: Decodable {
        let token_type: String
        let access_token: String
        let refresh_token: String
        let id_token: String?
        let expires_in: Double
        var valid: Bool {
            token_type.caseInsensitiveCompare("Bearer") == .orderedSame &&
                Self.safe(access_token, maximum: 32_768) && Self.safe(refresh_token, maximum: 32_768) &&
                expires_in.isFinite && (1...86_400).contains(expires_in)
        }

        static func safe(_ token: String, maximum: Int) -> Bool {
            (1...maximum).contains(token.utf8.count) && token.utf8.allSatisfy { (33...126).contains($0) }
        }
    }

    private let transport: @Sendable (URLRequest) async throws -> NativeMdcControlPlane.Response
    private let verifySignature: @Sendable (String, URL) async throws -> SignatureVerifiedNativeIDToken
    private var consumed = Set<SHA256.Digest>()
    private var refreshInFlight = false

    init(
        transport: @escaping @Sendable (URLRequest) async throws -> NativeMdcControlPlane.Response =
            { try await NativeMdcControlPlane.requestWithoutRedirects($0) },
        verifySignature: @escaping @Sendable (String, URL) async throws -> SignatureVerifiedNativeIDToken
    ) {
        self.transport = transport
        self.verifySignature = verifySignature
    }

    func exchange(_ grant: NativeAuthorizationGrant, now: Date? = nil) async throws -> NativeVerifiedOidcTokens {
        try Task.checkCancellation()
        let digest = SHA256.hash(data: Data([grant.issuer.absoluteString, grant.clientID, grant.code].joined(separator: "\0").utf8))
        guard consumed.count < 1_024, consumed.insert(digest).inserted else { throw Failure.reusedGrant }
        let response = try await request(issuer: grant.issuer, parameters: [
            .init(name: "grant_type", value: "authorization_code"),
            .init(name: "client_id", value: grant.clientID),
            .init(name: "code", value: grant.code),
            .init(name: "code_verifier", value: grant.verifier),
            .init(name: "redirect_uri", value: grant.redirect.absoluteString),
        ])
        guard let raw = response.id_token, WireToken.safe(raw, maximum: 32_768) else { throw Failure.invalidResponse }
        let signature = try await verifySignature(raw, grant.issuer)
        try Task.checkCancellation()
        let verifiedAt = now ?? .now
        let identity = try NativeIDTokenBoundary.verify(raw, for: grant, at: verifiedAt) { _, _ in signature }
        return try tokens(response, identity: identity, clientID: grant.clientID, now: verifiedAt)
    }

    /// The caller must atomically install the rotating token and prove the same
    /// owner with the new bearer before publishing any authorization state.
    /// Optional refresh ID tokens never change or replace the pinned identity.
    func refresh(_ current: NativeVerifiedOidcTokens, now: Date? = nil) async throws -> NativeVerifiedOidcTokens {
        try Task.checkCancellation()
        guard !refreshInFlight else { throw Failure.unavailable }
        refreshInFlight = true
        defer { refreshInFlight = false }
        let response = try await request(issuer: current.identity.issuer, parameters: [
            .init(name: "grant_type", value: "refresh_token"),
            .init(name: "client_id", value: current.clientID),
            .init(name: "refresh_token", value: current.refreshToken),
        ])
        guard response.refresh_token != current.refreshToken else { throw Failure.invalidResponse }
        return try tokens(response, identity: current.identity, clientID: current.clientID, now: now ?? .now)
    }

    /// Recover display details after the backend and Firebase have accepted the rotated legacy session.
    func restoreWorkspaceAccount(_ current: NativeVerifiedOidcTokens) async throws -> NativeIpadWorkspaceAccount {
        try Task.checkCancellation()
        guard WireToken.safe(current.accessToken, maximum: 32_768) else { throw Failure.invalidResponse }
        let endpoint = try Self.issuerEndpoint(current.identity.issuer, path: "userinfo")
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer " + current.accessToken, forHTTPHeaderField: "Authorization")
        let response = try await transport(request)
        try Task.checkCancellation()
        guard response.status == 200, response.mimeType?.lowercased() == "application/json" else {
            throw Failure.reauthenticate
        }
        return try NativeIDTokenBoundary.verifyUserInfo(response.body, subject: current.identity.subject)
    }

    private func tokens(_ wire: WireToken, identity: NativeIDTokenIdentity, clientID: String, now: Date) throws -> NativeVerifiedOidcTokens {
        guard now.timeIntervalSince1970.isFinite else { throw Failure.invalidResponse }
        return NativeVerifiedOidcTokens(identity: identity, accessToken: wire.access_token,
                                        refreshToken: wire.refresh_token, expiresAt: now.addingTimeInterval(wire.expires_in),
                                        clientID: clientID)
    }

    private func request(issuer: URL, parameters: [URLQueryItem]) async throws -> WireToken {
        let endpoint = try Self.issuerEndpoint(issuer, path: "oauth/token")
        var encoded = URLComponents()
        encoded.queryItems = parameters
        guard let query = encoded.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B") else {
            throw Failure.invalidResponse
        }
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = Data(query.utf8)
        let result = try await transport(request)
        try Task.checkCancellation()
        if result.status == 400 || result.status == 401 || result.status == 403 { throw Failure.reauthenticate }
        if result.status == 429 || result.status >= 500 { throw Failure.unavailable }
        guard result.status == 200, (1...131_072).contains(result.body.count),
              let wire = try? JSONDecoder().decode(WireToken.self, from: result.body),
              wire.valid else { throw Failure.invalidResponse }
        return wire
    }

    private static func issuerEndpoint(_ issuer: URL, path: String) throws -> URL {
        guard let host = issuer.host, issuer.absoluteString == "https://\(host)/",
              let endpoint = URL(string: issuer.absoluteString + path) else { throw Failure.invalidResponse }
        return endpoint
    }
}
