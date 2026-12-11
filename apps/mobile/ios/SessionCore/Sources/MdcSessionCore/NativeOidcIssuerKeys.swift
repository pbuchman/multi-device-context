import Foundation
import Security

/// One configured Auth0 issuer, with no authority derived from JWTs. Pure
/// signature verification; the existing ID token boundary owns all claims.
actor NativeOidcIssuerKeys {
    struct Response: Sendable {
        let status: Int
        let url: URL
        let body: Data
    }

    enum Failure: Error, Equatable {
        case invalidIssuer, unexpectedIssuer, malformedToken
        case invalidHTTP, invalidDiscovery, invalidJWKS, unknownKey, invalidSignature
    }

    typealias Transport = @Sendable (URLRequest, Int) async throws -> Response

    private struct KeySet: Sendable {
        let knownIDs: Set<String>
        let signingKeys: [String: RSAKey]
    }

    private struct Snapshot {
        let revision: UUID
        let keys: KeySet
        let expires: ContinuousClock.Instant
    }

    private let issuer: URL
    private let discoveryURL: URL
    private let keysURL: URL
    private let transport: Transport
    private var snapshot: Snapshot?
    private var loading: (revision: UUID, task: Task<KeySet, Error>)?

    init(issuer: URL) throws {
        try self.init(issuer: issuer) { try await Self.https($0, limit: $1) }
    }

    init(issuer: URL, transport: @escaping Transport) throws {
        guard let host = issuer.host, Self.validHost(host),
              issuer.absoluteString == "https://\(host)/",
              let discovery = URL(string: issuer.absoluteString + ".well-known/openid-configuration"),
              let keys = URL(string: issuer.absoluteString + ".well-known/jwks.json") else {
            throw Failure.invalidIssuer
        }
        self.issuer = issuer
        self.discoveryURL = discovery
        self.keysURL = keys
        self.transport = transport
    }

    func verifySignature(_ raw: String, issuer expected: URL) async throws -> SignatureVerifiedNativeIDToken {
        try Task.checkCancellation()
        guard expected.absoluteString == issuer.absoluteString else { throw Failure.unexpectedIssuer }
        let token = try CompactToken(raw)

        var current = try await keySnapshot()
        if !current.keys.knownIDs.contains(token.kid) {
            // At most one refresh, only for an unknown kid. Simultaneous
            // callers may reuse the same refresh instead of issuing requests.
            current = try await keySnapshot(replacing: current.revision)
        }
        try Task.checkCancellation()
        guard current.keys.knownIDs.contains(token.kid) else { throw Failure.unknownKey }
        guard let key = current.keys.signingKeys[token.kid] else { throw Failure.invalidJWKS }
        guard key.verifies(token) else { throw Failure.invalidSignature }
        return SignatureVerifiedNativeIDToken(issuer: issuer, algorithm: "RS256", keyID: token.kid, payload: token.payload)
    }

    private func keySnapshot(replacing revision: UUID? = nil) async throws -> Snapshot {
        if let snapshot, snapshot.revision != revision, .now < snapshot.expires {
            return snapshot
        }
        let active: (revision: UUID, task: Task<KeySet, Error>)
        if let loading {
            active = loading
        } else {
            let task = Task { [issuer, discoveryURL, keysURL, transport] in
                try await Self.load(issuer: issuer, discovery: discoveryURL, keys: keysURL, using: transport)
            }
            active = (UUID(), task)
            loading = active
        }
        do {
            let keys = try await active.task.value
            if let snapshot, snapshot.revision == active.revision { return snapshot }
            let ready = Snapshot(revision: active.revision, keys: keys, expires: .now.advanced(by: .seconds(300)))
            if loading?.revision == active.revision {
                snapshot = ready
                loading = nil
            }
            return ready
        } catch {
            if loading?.revision == active.revision { loading = nil }
            throw error
        }
    }

    private static func load(issuer: URL, discovery: URL, keys: URL, using transport: Transport) async throws -> KeySet {
        let metadata = try await get(discovery, limit: 32_768, using: transport)
        guard let document = try? UniqueJSONObject.parse(metadata),
              document["issuer"] as? String == issuer.absoluteString,
              document["jwks_uri"] as? String == keys.absoluteString else {
            throw Failure.invalidDiscovery
        }
        // Discovery confirms the pinned URL. It never grants authority to
        // change its origin, path, port or query.
        let body = try await get(keys, limit: 131_072, using: transport)
        guard let document = try? UniqueJSONObject.parse(body),
              let entries = document["keys"] as? [[String: Any]], (1...16).contains(entries.count) else {
            throw Failure.invalidJWKS
        }
        var identifiers = Set<String>()
        var signingKeys: [String: RSAKey] = [:]
        for entry in entries {
            guard let kid = entry["kid"] as? String, validKeyID(kid), identifiers.insert(kid).inserted,
                  let type = entry["kty"] as? String, !type.isEmpty else { throw Failure.invalidJWKS }
            if type == "RSA",
               entry["alg"] == nil || entry["alg"] as? String == "RS256",
               entry["use"] == nil || entry["use"] as? String == "sig",
               entry["key_ops"] == nil || entry["key_ops"] as? [String] == ["verify"] {
                signingKeys[kid] = try RSAKey(entry)
            }
        }
        guard !signingKeys.isEmpty else { throw Failure.invalidJWKS }
        return KeySet(knownIDs: identifiers, signingKeys: signingKeys)
    }

    private static func get(_ url: URL, limit: Int, using transport: Transport) async throws -> Data {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        request.setValue("application/json, application/jwk-set+json", forHTTPHeaderField: "Accept")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        let response: Response
        do {
            response = try await transport(request, limit)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            // Provider and transport details do not enter app error messages.
            throw Failure.invalidHTTP
        }
        try Task.checkCancellation()
        guard response.status == 200, response.url.absoluteString == url.absoluteString,
              (1...limit).contains(response.body.count) else { throw Failure.invalidHTTP }
        return response.body
    }

    private final class DenyRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private static func https(_ request: URLRequest, limit: Int) async throws -> Response {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 20
        let session = URLSession(configuration: config, delegate: DenyRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(for: request)
        guard let response = response as? HTTPURLResponse, let url = response.url,
              response.statusCode == 200, url.absoluteString == request.url?.absoluteString,
              response.expectedContentLength <= Int64(limit) else { throw Failure.invalidHTTP }
        var body = Data()
        for try await byte in bytes {
            guard body.count < limit else { throw Failure.invalidHTTP }
            body.append(byte)
        }
        return Response(status: response.statusCode, url: url, body: body)
    }

    private static func validHost(_ host: String) -> Bool {
        let labels = host.utf8.split(separator: 46, omittingEmptySubsequences: false)
        return host.utf8.count <= 253 && labels.count >= 2 &&
            labels.last?.contains(where: { (97...122).contains($0) }) == true &&
            labels.allSatisfy {
                (1...63).contains($0.count) && $0.first != 45 && $0.last != 45 &&
                    $0.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }
            }
    }

    private static func validKeyID(_ value: String) -> Bool {
        (1...256).contains(value.utf8.count) && value.utf8.allSatisfy { (33...126).contains($0) }
    }

    private struct CompactToken {
        let kid: String
        let signingInput: Data
        let payload: Data
        let signature: Data

        init(_ value: String) throws {
            guard (5...32_768).contains(value.utf8.count) else { throw Failure.malformedToken }
            let parts = value.split(separator: ".", omittingEmptySubsequences: false)
            guard parts.count == 3,
                  let headerData = NativeOidcIssuerKeys.base64URL(parts[0], maxBytes: 2_048),
                  let payload = NativeOidcIssuerKeys.base64URL(parts[1], maxBytes: 16_384),
                  let signature = NativeOidcIssuerKeys.base64URL(parts[2], maxBytes: 512),
                  signature.count >= 256,
                  let header = try? UniqueJSONObject.parse(headerData),
                  Set(header.keys).isSubset(of: ["alg", "kid", "typ"]),
                  header["alg"] as? String == "RS256",
                  header["typ"] == nil || header["typ"] as? String == "JWT",
                  let kid = header["kid"] as? String, NativeOidcIssuerKeys.validKeyID(kid),
                  (try? UniqueJSONObject.parse(payload)) != nil else { throw Failure.malformedToken }
            self.kid = kid
            self.signingInput = Data("\(parts[0]).\(parts[1])".utf8)
            self.payload = payload
            self.signature = signature
        }
    }

    private struct RSAKey: Sendable {
        let encoded: Data
        let bits: Int

        init(_ jwk: [String: Any]) throws {
            guard let n = jwk["n"] as? String, let e = jwk["e"] as? String,
                  let modulus = NativeOidcIssuerKeys.base64URL(n, maxBytes: 512),
                  let exponent = NativeOidcIssuerKeys.base64URL(e, maxBytes: 4),
                  let first = modulus.first, first != 0, modulus.last.map({ $0 & 1 == 1 }) == true,
                  exponent.first != 0,
                  jwk.keys.allSatisfy({ !["d", "p", "q", "dp", "dq", "qi", "oth"].contains($0) }) else {
                throw Failure.invalidJWKS
            }
            let bits = modulus.count * 8 - first.leadingZeroBitCount
            let eValue = exponent.reduce(UInt32.zero) { ($0 << 8) | UInt32($1) }
            guard (2048...4096).contains(bits), eValue >= 3, eValue & 1 == 1 else { throw Failure.invalidJWKS }
            self.bits = bits
            self.encoded = Self.element(0x30, Self.integer(modulus) + Self.integer(exponent))
        }

        func verifies(_ token: CompactToken) -> Bool {
            let attributes = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeyClass: kSecAttrKeyClassPublic,
                              kSecAttrKeySizeInBits: bits] as CFDictionary
            guard let key = SecKeyCreateWithData(encoded as CFData, attributes, nil),
                  token.signature.count == SecKeyGetBlockSize(key) else { return false }
            return SecKeyVerifySignature(key, .rsaSignatureMessagePKCS1v15SHA256, token.signingInput as CFData,
                                         token.signature as CFData, nil)
        }

        /// DER encoding of PKCS#1 RSAPublicKey (two positive integers).
        private static func integer(_ bytes: Data) -> Data {
            element(0x02, bytes.first.map({ $0 & 0x80 != 0 }) == true ? Data([0]) + bytes : bytes)
        }

        private static func element(_ tag: UInt8, _ body: Data) -> Data {
            let length = body.count
            let prefix: [UInt8]
            if length < 128 { prefix = [tag, UInt8(length)] }
            else if length < 256 { prefix = [tag, 0x81, UInt8(length)] }
            else { prefix = [tag, 0x82, UInt8(length >> 8), UInt8(length & 255)] }
            return Data(prefix) + body
        }
    }

    private static func base64URL(_ text: some StringProtocol, maxBytes: Int) -> Data? {
        let count = text.utf8.count
        guard count > 0, count <= (maxBytes * 4 + 2) / 3, count % 4 != 1,
              text.utf8.allSatisfy({
                  (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
              }) else { return nil }
        let normal = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let decoded = Data(base64Encoded: normal + String(repeating: "=", count: (4 - count % 4) % 4)),
              decoded.count <= maxBytes else { return nil }
        let canonical = decoded.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        guard canonical == text else { return nil }
        return decoded
    }
}

/// Foundation's JSON decoders do not reject duplicate members. Walk one
/// bounded UTF-8 object first, checking structural grammar and the decoded
/// name of every member (including escaped spellings). Foundation still does
/// all value decoding and JOSE never canonicalizes or reserializes the input.
private struct UniqueJSONObject {
    private enum Invalid: Error { case json }
    private let bytes: [UInt8]
    private var offset = 0

    static func parse(_ data: Data) throws -> [String: Any] {
        guard String(data: data, encoding: .utf8) != nil else { throw Invalid.json }
        var scanner = UniqueJSONObject(bytes: Array(data))
        scanner.space()
        try scanner.object(depth: 0)
        scanner.space()
        guard scanner.offset == scanner.bytes.count,
              let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw Invalid.json }
        return object
    }

    private mutating func object(depth: Int) throws {
        guard consume(0x7B) else { throw Invalid.json }
        space()
        if consume(0x7D) { return }
        var keys = Set<String>()
        repeat {
            space()
            let key = try JSONDecoder().decode(String.self, from: Data(try string()))
            guard keys.insert(key).inserted else { throw Invalid.json }
            space()
            guard consume(0x3A) else { throw Invalid.json }
            try value(depth: depth + 1)
            space()
            if consume(0x7D) { return }
        } while consume(0x2C)
        throw Invalid.json
    }

    private mutating func value(depth: Int) throws {
        guard depth <= 32 else { throw Invalid.json }
        space()
        switch peek {
        case 0x7B: try object(depth: depth)
        case 0x5B:
            offset += 1
            space()
            if consume(0x5D) { return }
            repeat {
                try value(depth: depth + 1)
                space()
                if consume(0x5D) { return }
            } while consume(0x2C)
            throw Invalid.json
        case 0x22: _ = try string()
        case 0x74: try literal("true")
        case 0x66: try literal("false")
        case 0x6E: try literal("null")
        default: try number()
        }
    }

    private mutating func string() throws -> ArraySlice<UInt8> {
        let start = offset
        guard consume(0x22) else { throw Invalid.json }
        while let byte = peek {
            offset += 1
            if byte == 0x22 { return bytes[start..<offset] }
            guard byte >= 0x20 else { throw Invalid.json }
            if byte == 0x5C {
                guard let escape = peek else { throw Invalid.json }
                offset += 1
                switch escape {
                case 0x75:
                    let code = try unicodeEscape()
                    if (0xD800...0xDBFF).contains(code) {
                        guard consume(0x5C), consume(0x75), (0xDC00...0xDFFF).contains(try unicodeEscape()) else {
                            throw Invalid.json
                        }
                    } else if (0xDC00...0xDFFF).contains(code) { throw Invalid.json }
                case 0x22, 0x5C, 0x2F, 0x62, 0x66, 0x6E, 0x72, 0x74: break
                default: throw Invalid.json
                }
            }
        }
        throw Invalid.json
    }

    private mutating func unicodeEscape() throws -> UInt16 {
        var value: UInt16 = 0
        for _ in 0..<4 {
            guard let hex = peek else { throw Invalid.json }
            offset += 1
            let digit: UInt8
            switch hex {
            case 48...57: digit = hex - 48
            case 65...70: digit = hex - 55
            case 97...102: digit = hex - 87
            default: throw Invalid.json
            }
            value = (value << 4) | UInt16(digit)
        }
        return value
    }

    private mutating func number() throws {
        _ = consume(45)
        if !consume(48) { try digits() }
        if consume(46) { try digits() }
        if consume(101) || consume(69) {
            if !consume(43) { _ = consume(45) }
            try digits()
        }
    }

    private mutating func digits() throws {
        let start = offset
        while let byte = peek, (48...57).contains(byte) { offset += 1 }
        guard offset > start else { throw Invalid.json }
    }

    private mutating func literal(_ literal: String) throws {
        for byte in literal.utf8 where !consume(byte) { throw Invalid.json }
    }

    private mutating func space() {
        while let byte = peek, byte == 32 || byte == 9 || byte == 10 || byte == 13 { offset += 1 }
    }

    private mutating func consume(_ byte: UInt8) -> Bool {
        guard peek == byte else { return false }
        offset += 1
        return true
    }

    private var peek: UInt8? { offset < bytes.count ? bytes[offset] : nil }
}
