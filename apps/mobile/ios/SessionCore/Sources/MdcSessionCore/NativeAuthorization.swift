import CryptoKit
import Foundation
import Security

public enum NativeAuthorizationError: Error, Equatable {
    case invalidConfiguration, randomUnavailable, busy, noPending, expired, invalidCallback, authorizationDenied
}

/// One reviewed public native client, loaded from native configuration only.
/// The redirect is fixed to the app's Auth0 iOS callback under that issuer.
public struct NativeAuthorizationConfiguration: Sendable {
    fileprivate let authorizationOrigin: URL
    fileprivate let issuer: URL
    fileprivate let clientID: String
    fileprivate let audience: String
    fileprivate let connection: String
    fileprivate let redirect: URL

    public init(authorizationOrigin: URL, clientID: String, audience: String, connection: String, redirect: URL) throws {
        guard let host = authorizationOrigin.host, host.contains("."), host == host.lowercased(),
              host.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 46 }),
              authorizationOrigin.absoluteString == "https://\(host)",
              let issuer = URL(string: "https://\(host)/"),
              redirect.absoluteString == "com.multidevicecontext.ipad://\(host)/ios/com.multidevicecontext.ipad/callback",
              !clientID.isEmpty, clientID.utf8.count <= 256,
              clientID.utf8.allSatisfy(NativeAuthorizationFlow.isBase64URLByte),
              !audience.isEmpty, audience.utf8.count <= 1024,
              !connection.isEmpty, connection.utf8.count <= 128,
              connection.utf8.allSatisfy(NativeAuthorizationFlow.isBase64URLByte),
              !audience.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else {
            throw NativeAuthorizationError.invalidConfiguration
        }
        self.authorizationOrigin = authorizationOrigin
        self.issuer = issuer
        self.clientID = clientID
        self.audience = audience
        self.connection = connection
        self.redirect = redirect
    }
}

/// An opaque attempt controls only the system-browser session that created it.
public struct NativeAuthorizationAttempt: Sendable {
    fileprivate let id: UUID
    public let url: URL
}

/// Authorization response only; it is not an authenticated user or a token.
/// Keep the code/verifier/nonce in the native token exchange layer.
public struct NativeAuthorizationGrant: Sendable {
    public let code: String
    public let verifier: String
    public let nonce: String
    public let redirect: URL
    public let issuer: URL
    public let clientID: String
    public let audience: String
}

/// RFC 8252: system browser with exact redirect; RFC 7636: fresh S256 PKCE.
/// Does not open a browser, call a provider, verify an ID token, or persist data.
public actor NativeAuthorizationFlow {
    private struct Pending {
        let id: UUID
        let configuration: NativeAuthorizationConfiguration
        let state: String
        let verifier: String
        let nonce: String
        let deadline: ContinuousClock.Instant
    }
    private var pending: Pending?

    public init() {}

    public func begin(_ configuration: NativeAuthorizationConfiguration, selectAccount: Bool = false) throws -> NativeAuthorizationAttempt {
        try begin(configuration, now: .now, selectAccount: selectAccount)
    }

    func begin(_ configuration: NativeAuthorizationConfiguration, now: ContinuousClock.Instant, selectAccount: Bool = false) throws -> NativeAuthorizationAttempt {
        try Task.checkCancellation()
        if let pending, now < pending.deadline { throw NativeAuthorizationError.busy }
        self.pending = nil
        let state = try Self.randomValue()
        let nonce = try Self.randomValue()
        let verifier = try Self.randomValue()
        let challenge = Self.base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
        guard var url = URLComponents(url: configuration.authorizationOrigin, resolvingAgainstBaseURL: false) else {
            throw NativeAuthorizationError.invalidConfiguration
        }
        url.path = "/authorize"
        url.queryItems = [
            .init(name: "client_id", value: configuration.clientID),
            .init(name: "response_type", value: "code"),
            .init(name: "redirect_uri", value: configuration.redirect.absoluteString),
            .init(name: "audience", value: configuration.audience),
            .init(name: "connection", value: configuration.connection),
            .init(name: "scope", value: configuration.connection == "google-oauth2"
                ? "openid profile email offline_access" : "openid offline_access"),
            .init(name: "state", value: state), .init(name: "nonce", value: nonce),
            .init(name: "code_challenge", value: challenge), .init(name: "code_challenge_method", value: "S256"),
        ]
        if selectAccount { url.queryItems?.append(.init(name: "prompt", value: "select_account")) }
        // The authorization endpoint parses query input as form data.
        url.percentEncodedQuery = url.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let request = url.url else { throw NativeAuthorizationError.invalidConfiguration }
        let attempt = NativeAuthorizationAttempt(id: UUID(), url: request)
        pending = Pending(id: attempt.id, configuration: configuration, state: state, verifier: verifier, nonce: nonce, deadline: now.advanced(by: .seconds(600)))
        return attempt
    }

    public func cancel(_ attempt: NativeAuthorizationAttempt) {
        if pending?.id == attempt.id { pending = nil }
    }

    /// A native owner/session invalidation (e.g. sign-out), not a browser callback.
    public func invalidateAll() { pending = nil }

    public func receive(_ callback: URL, for attempt: NativeAuthorizationAttempt) throws -> NativeAuthorizationGrant {
        guard pending?.id == attempt.id else { throw NativeAuthorizationError.invalidCallback }
        return try receive(callback, now: .now)
    }

    func receive(_ callback: URL) throws -> NativeAuthorizationGrant {
        try receive(callback, now: .now)
    }

    func receive(_ callback: URL, now: ContinuousClock.Instant) throws -> NativeAuthorizationGrant {
        try Task.checkCancellation()
        guard let active = pending else { throw NativeAuthorizationError.noPending }
        guard now < active.deadline else { pending = nil; throw NativeAuthorizationError.expired }
        let raw = callback.absoluteString
        guard raw.utf8.count <= 16_384,
              raw.hasPrefix(active.configuration.redirect.absoluteString + "?"),
              let parts = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              parts.fragment == nil, let items = parts.queryItems else { throw NativeAuthorizationError.invalidCallback }
        let states = items.filter { $0.name == "state" }
        let codes = items.filter { $0.name == "code" }
        let errors = items.filter { $0.name == "error" }
        let issuers = items.filter { $0.name == "iss" }
        guard states.count == 1, let state = states[0].value, Self.matches(state, active.state),
              codes.count + errors.count == 1,
              issuers.isEmpty || (issuers.count == 1 && issuers[0].value == active.configuration.issuer.absoluteString) else { throw NativeAuthorizationError.invalidCallback }
        if let failure = errors.first, let value = failure.value, !value.isEmpty {
            pending = nil
            throw NativeAuthorizationError.authorizationDenied
        }
        guard let code = codes.first?.value, (1...8192).contains(code.utf8.count),
              code.utf8.allSatisfy({ (33...126).contains($0) }) else { throw NativeAuthorizationError.invalidCallback }
        pending = nil
        return NativeAuthorizationGrant(code: code, verifier: active.verifier, nonce: active.nonce,
                                        redirect: active.configuration.redirect, issuer: active.configuration.issuer,
                                        clientID: active.configuration.clientID, audience: active.configuration.audience)
    }

    private static func randomValue() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw NativeAuthorizationError.randomUnavailable
        }
        return base64URL(Data(bytes))
    }
    private static func base64URL(_ bytes: Data) -> String {
        bytes.base64EncodedString().replacingOccurrences(of: "=", with: "").replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
    }
    private static func matches(_ received: String, _ expected: String) -> Bool {
        let lhs = Array(received.utf8), rhs = Array(expected.utf8)
        guard lhs.count == rhs.count else { return false }
        return zip(lhs, rhs).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }
    fileprivate static func isBase64URLByte(_ byte: UInt8) -> Bool {
        (65...90).contains(byte) || (97...122).contains(byte) || (48...57).contains(byte) || byte == 45 || byte == 95
    }
}
