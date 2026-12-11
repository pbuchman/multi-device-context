import Foundation
import Security

/// Native-only control plane. Paths are fixed and there is no renderer
/// operation, generic fetch API, cookie credential, or redirect following.
public struct NativeMdcControlPlane: Sendable {
    public struct Response: Sendable {
        let status: Int
        let body: Data
        init(status: Int, body: Data) { self.status = status; self.body = body }
    }

    public enum Failure: Error, Equatable {
        case invalidOrigin, invalidRequest, invalidResponse, unavailable, denied, retryLater
    }

    private struct Provider: Decodable, Equatable {
        struct Auth0: Decodable, Equatable { let domain: String; let audience: String; let clientId: String; let connection: String }
        let auth0: Auth0
        let redirectUri: String
    }

    let origin: URL
    private let transport: @Sendable (URLRequest) async throws -> Response

    public init(origin: URL) throws {
        try self.init(origin: origin, transport: { try await Self.requestWithoutRedirects($0) })
    }

    init(origin: URL, transport: @escaping @Sendable (URLRequest) async throws -> Response) throws {
        guard let host = origin.host, host.contains("."), host == host.lowercased(),
              origin.absoluteString == "https://\(host)" else { throw Failure.invalidOrigin }
        self.origin = origin
        self.transport = transport
    }

    /// The public endpoint is a feature gate, not authority to replace the
    /// issuer, client, audience or redirect embedded in trusted iPad config.
    public func authorizationConfiguration(
        expectedDomain: String, expectedClientID: String, expectedAudience: String, expectedRedirect: URL
    ) async throws -> NativeAuthorizationConfiguration {
        let data = try await request(.configuration)
        guard let provider = try? JSONDecoder().decode(Provider.self, from: data),
              provider.auth0.domain == expectedDomain, provider.auth0.clientId == expectedClientID,
              provider.auth0.audience == expectedAudience, provider.auth0.connection == "google-oauth2",
              provider.redirectUri == expectedRedirect.absoluteString,
              let authorizationOrigin = URL(string: "https://\(expectedDomain)") else { throw Failure.invalidResponse }
        return try .init(authorizationOrigin: authorizationOrigin, clientID: expectedClientID,
                         audience: expectedAudience, connection: "google-oauth2", redirect: expectedRedirect)
    }

    /// Persist before any enrollment request, keyed to native owner and
    /// installation. Never generate a replacement on a refused or lost reply.
    public static func newEnrollmentOperation() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw Failure.unavailable }
        return canonicalBase64url(Data(bytes))
    }

    public func enroll(name: String, operationID: String, bearer: String, recovery: Bool) async throws -> InstallationProof {
        guard (1...80).contains(name.utf16.count), name == name.trimmingCharacters(in: .whitespacesAndNewlines),
              operationID.utf8.count == 43,
              let operation = Data(base64Encoded: operationID.replacingOccurrences(of: "-", with: "+")
                                                          .replacingOccurrences(of: "_", with: "/") + "="),
              operation.count == 32, Self.canonicalBase64url(operation) == operationID else { throw Failure.invalidRequest }
        let data = try await request(.enroll, bearer: bearer, fields: ["platform": "ios", "operationId": operationID, "name": name])
        if recovery { return try InstallationProof.recovered(from: data) }
        return try InstallationProof.enrolled(from: data, expectedPlatform: "ios")
    }

    public func exchange(owner: String, proof: InstallationProof, bearer: String) async throws -> InstallationSessionResult {
        let data = try await request(.session, bearer: bearer, fields: ["deviceId": proof.deviceId, "credential": proof.credential])
        return try InstallationSessionResult.validate(data, owner: owner, proof: proof)
    }

    /// Use a Firebase ID token obtained from the native SDK, not an Auth0 token.
    public func revalidate(installation: InstallationSessionResult, firebaseBearer: String) async throws -> InstallationDevice {
        let data = try await request(.device, bearer: firebaseBearer)
        guard let device = try? JSONDecoder().decode(InstallationDevice.self, from: data),
              device.id == installation.device.id, device.platform == "ios",
              device.version >= installation.device.version, device.valid else { throw Failure.invalidResponse }
        return device
    }

    private enum Endpoint {
        case configuration, enroll, session, device

        var path: String {
            switch self {
            case .configuration: "/api/config/ios"
            case .enroll: "/api/devices/enroll"
            case .session: "/api/session"
            case .device: "/api/device"
            }
        }

        var method: String { self == .enroll || self == .session ? "POST" : "GET" }
        var success: Int { self == .enroll ? 201 : 200 }
    }

    private func request(_ endpoint: Endpoint, bearer: String? = nil, fields: [String: String]? = nil) async throws -> Data {
        guard let url = URL(string: origin.absoluteString + endpoint.path) else { throw Failure.invalidOrigin }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = endpoint.method
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bearer {
            guard (1...32_768).contains(bearer.utf8.count), bearer.utf8.allSatisfy({ (33...126).contains($0) }) else {
                throw Failure.invalidRequest
            }
            request.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization")
        }
        if let fields {
            request.httpBody = try JSONSerialization.data(withJSONObject: fields)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let response = try await transport(request)
        try Task.checkCancellation()
        switch response.status {
        case endpoint.success where (1...131_072).contains(response.body.count): return response.body
        case 401, 403: throw Failure.denied
        case 429, 503: throw Failure.retryLater
        case 404 where endpoint == .configuration: throw Failure.unavailable
        default: throw Failure.invalidResponse
        }
    }

    private static func canonicalBase64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
    }

    private final class DenyRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    static func requestWithoutRedirects(_ request: URLRequest) async throws -> Response {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 20
        let session = URLSession(configuration: config, delegate: DenyRedirects(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (bytes, result) = try await session.bytes(for: request)
        guard let response = result as? HTTPURLResponse, response.url == request.url else { throw Failure.invalidResponse }
        var body = Data()
        for try await byte in bytes {
            guard body.count < 131_072 else { throw Failure.invalidResponse }
            body.append(byte)
        }
        return .init(status: response.statusCode, body: body)
    }
}
