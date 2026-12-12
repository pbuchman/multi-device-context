import Foundation
import Security

/// Native-only control plane. Paths are fixed and there is no renderer
/// operation, generic fetch API, cookie credential, or redirect following.
public struct NativeMdcControlPlane: Sendable {
    public struct Response: Sendable {
        let status: Int
        let body: Data
        let mimeType: String?
        let noStore: Bool
        init(status: Int, body: Data, mimeType: String? = nil, noStore: Bool = false) {
            self.status = status
            self.body = body
            self.mimeType = mimeType
            self.noStore = noStore
        }
    }

    public enum Failure: Error, Equatable {
        case invalidOrigin, invalidRequest, invalidResponse, unavailable, denied, retryLater
    }

    private struct Provider: Decodable, Equatable {
        struct Auth0: Decodable, Equatable { let domain: String; let audience: String; let clientId: String; let connection: String }
        let auth0: Auth0
        let redirectUri: String
    }

    typealias DispatchAuthorization = @MainActor @Sendable () throws -> Void
    typealias StagedTransport = @MainActor @Sendable (URLRequest, Int, DispatchAuthorization) async throws -> Response

    let origin: URL
    private let transport: @Sendable (URLRequest) async throws -> Response
    private let stagedTransport: StagedTransport?

    public init(origin: URL) throws {
        try self.init(origin: origin, transport: { try await Self.requestWithoutRedirects($0) },
                      stagedTransport: { request, limit, authorize in
            try await Self.requestWithoutRedirects(request, maximumBytes: limit, authorize: { try await authorize() })
        })
    }

    init(origin: URL, transport: @escaping @Sendable (URLRequest) async throws -> Response,
         stagedTransport: StagedTransport? = nil) throws {
        guard let host = origin.host, host.contains("."), host == host.lowercased(),
              origin.absoluteString == "https://\(host)" else { throw Failure.invalidOrigin }
        self.origin = origin
        self.transport = transport
        self.stagedTransport = stagedTransport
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

    public func exchange(owner: String, proof: InstallationProof, bearer: String, workspace: Bool = false) async throws -> InstallationSessionResult {
        let data = try await request(.session, bearer: bearer, fields: ["deviceId": proof.deviceId, "credential": proof.credential], workspace: workspace)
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

    /// These native-only protocol methods are intentionally not composed into
    /// the app, enrollment recovery, WebKit, or the real first-enable driver.
    struct FreshWriteEvidence: Sendable {
        let origin: URL
        let owner: String
        let deviceID: String
        let proofDigest: String
        fileprivate init(origin: URL, owner: String, proof: InstallationProof) {
            self.origin = origin
            self.owner = owner
            deviceID = proof.deviceId
            proofDigest = nativeFirebaseWriteDigest(["mdc-native-fresh-enrollment-v3",
                origin.absoluteString, owner, proof.deviceId, proof.credential].joined(separator: "\0"))
        }
    }

    struct StagedEnrollment: Sendable {
        let proof: InstallationProof
        let freshWriteEvidence: FreshWriteEvidence?
    }

    struct StagedWriteStatus: Decodable, Sendable {
        let protocolVersion: Int
        let grantVersion: Int
    }

    private struct EnrollmentWire: Decodable {
        let protocolVersion: Int?
        let device: InstallationDevice
        let credential: String
        let freshEnrollment: Bool?
    }

    private struct AdmissionWire: Decodable {
        let protocolVersion: Int
        let admissionId: String
    }

    @MainActor
    func stagedEnrollment(name: String, operationID: String, tokens: NativeVerifiedOidcTokens,
                          vaultScope: NativeInstallationVault.Scope, recovery: Bool,
                          authorize: @escaping DispatchAuthorization) async throws -> StagedEnrollment {
        guard (1...80).contains(name.utf16.count), name == name.trimmingCharacters(in: .whitespacesAndNewlines),
              NativeIpadFirstWriteEnablement.canonicalSecret(operationID) else { throw Failure.invalidRequest }
        let bytes = try await requestStaged(.enroll(negotiate: !recovery), tokens: tokens, vaultScope: vaultScope,
            fields: ["platform":"ios","operationId":operationID,"name":name], authorize: authorize)
        let fields = try Self.strictObject(bytes)
        let legacyKeys: Set<String> = ["device","credential"]
        let keys = Set(fields.keys)
        let versioned = keys == legacyKeys.union(["protocolVersion","freshEnrollment"])
        let deviceKeys: Set<String> = ["id","name","platform","mode","version","createdAt","updatedAt"]
        guard versioned || keys == legacyKeys,
              let device = fields["device"] as? [String: Any], Set(device.keys) == deviceKeys,
              let wire = try? JSONDecoder().decode(EnrollmentWire.self, from: bytes),
              wire.device.valid, wire.device.platform == "ios",
              NativeIpadFirstWriteEnablement.canonicalSecret(wire.credential) else { throw Failure.invalidResponse }
        if versioned {
            guard wire.protocolVersion == 3, wire.freshEnrollment != nil else { throw Failure.invalidResponse }
        }
        let proof: InstallationProof
        do {
            proof = try recovery ? .recovered(from: bytes) : .enrolled(from: bytes, expectedPlatform: "ios")
        } catch { throw Failure.invalidResponse }
        if !recovery, versioned, wire.freshEnrollment == true {
            guard wire.device.mode == .own, wire.device.version == 1 else { throw Failure.invalidResponse }
            return .init(proof: proof, freshWriteEvidence: .init(origin: origin, owner: tokens.identity.mdcUID, proof: proof))
        }
        return .init(proof: proof, freshWriteEvidence: nil)
    }

    @MainActor
    func stagedWriteAdmission(_ request: NativeIpadFirstWriteEnablement.Request, tokens: NativeVerifiedOidcTokens,
                              vaultScope: NativeInstallationVault.Scope,
                              authorize: @escaping DispatchAuthorization) async throws -> NativeIpadFirstWriteEnablement.Acknowledgment {
        try validateStagedProof(request.proof, scope: request.scope, tokens: tokens)
        guard NativeIpadFirstWriteEnablement.canonicalSecret(request.operationID) else { throw Failure.invalidRequest }
        let bytes = try await requestStaged(.admission, tokens: tokens, vaultScope: vaultScope,
            fields: ["deviceId":request.proof.deviceId,"credential":request.proof.credential,"operationId":request.operationID],
            authorize: authorize)
        guard Set(try Self.strictObject(bytes).keys) == ["protocolVersion","admissionId"],
              let wire = try? JSONDecoder().decode(AdmissionWire.self, from: bytes), wire.protocolVersion == 1,
              NativeFirebaseIdentifiers.uuid(wire.admissionId) else { throw Failure.invalidResponse }
        return .init(exchange: request.exchange, body: bytes)
    }

    @MainActor
    func stagedWriteStatus(scope: NativeIpadFirstWriteEnablement.Scope, proof: InstallationProof, admissionID: String,
                           tokens: NativeVerifiedOidcTokens, vaultScope: NativeInstallationVault.Scope,
                           authorize: @escaping DispatchAuthorization) async throws -> StagedWriteStatus {
        try validateStagedProof(proof, scope: scope, tokens: tokens)
        guard NativeFirebaseIdentifiers.uuid(admissionID) else { throw Failure.invalidRequest }
        let bytes = try await requestStaged(.status, tokens: tokens, vaultScope: vaultScope,
            fields: ["deviceId":proof.deviceId,"credential":proof.credential,"admissionId":admissionID], authorize: authorize)
        guard Set(try Self.strictObject(bytes).keys) == ["protocolVersion","grantVersion"],
              let wire = try? JSONDecoder().decode(StagedWriteStatus.self, from: bytes),
              wire.protocolVersion == 1, wire.grantVersion == 1 else { throw Failure.invalidResponse }
        return wire
    }

    private func validateStagedProof(_ proof: InstallationProof, scope: NativeIpadFirstWriteEnablement.Scope,
                                     tokens: NativeVerifiedOidcTokens) throws {
        guard scope.origin == origin.absoluteString, scope.owner == tokens.identity.mdcUID,
              scope.installationID == proof.deviceId else { throw Failure.denied }
        guard NativeFirebaseIdentifiers.uuid(proof.deviceId),
              NativeIpadFirstWriteEnablement.canonicalSecret(proof.credential) else { throw Failure.invalidRequest }
    }

    private static func strictObject(_ bytes: Data) throws -> [String: Any] {
        do { return try UniqueJSONObject.parse(bytes) }
        catch { throw Failure.invalidResponse }
    }

    private enum StagedEndpoint {
        case enroll(negotiate: Bool), admission, status

        var path: String {
            switch self {
            case .enroll: "/api/devices/enroll"
            case .admission: "/api/device/ios-write-admission"
            case .status: "/api/device/ios-write-status"
            }
        }

        var maximumResponseBytes: Int {
            if case .enroll = self { return 4096 }
            return 256
        }
        var success: Int {
            if case .enroll = self { return 201 }
            return 200
        }
    }

    @MainActor
    private func requestStaged(_ endpoint: StagedEndpoint, tokens: NativeVerifiedOidcTokens,
                               vaultScope: NativeInstallationVault.Scope, fields: [String: String],
                               authorize: @escaping DispatchAuthorization) async throws -> Data {
        try Task.checkCancellation()
        guard let stagedTransport else { throw Failure.unavailable }
        guard vaultScope.matches(tokens: tokens, apiOrigin: origin), tokens.expiresAt > Date() else { throw Failure.denied }
        let bearer = tokens.accessToken
        guard (1...32_768).contains(bearer.utf8.count), bearer.utf8.allSatisfy({ (33...126).contains($0) }),
              let url = URL(string: origin.absoluteString + endpoint.path) else { throw Failure.invalidRequest }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        request.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization")
        if case .enroll(negotiate: true) = endpoint {
            request.setValue("3", forHTTPHeaderField: "x-mdc-ios-write-protocol")
        }
        let body = try JSONSerialization.data(withJSONObject: fields)
        guard body.count <= 1024 else { throw Failure.invalidRequest }
        request.httpBody = body
        let dispatch: DispatchAuthorization = {
            try Task.checkCancellation()
            guard tokens.expiresAt > Date() else { throw Failure.denied }
            try authorize()
        }
        try dispatch()
        let response = try await stagedTransport(request, endpoint.maximumResponseBytes, dispatch)
        try dispatch()
        switch response.status {
        case endpoint.success:
            guard (1...endpoint.maximumResponseBytes).contains(response.body.count),
                  response.mimeType?.lowercased() == "application/json", response.noStore else { throw Failure.invalidResponse }
            return response.body
        case 401, 403: throw Failure.denied
        case 404, 409: throw Failure.unavailable
        case 429, 503: throw Failure.retryLater
        default: throw Failure.invalidResponse
        }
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

    private func request(_ endpoint: Endpoint, bearer: String? = nil, fields: [String: String]? = nil, workspace: Bool = false) async throws -> Data {
        guard let url = URL(string: origin.absoluteString + endpoint.path) else { throw Failure.invalidOrigin }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = endpoint.method
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if workspace { request.setValue("1", forHTTPHeaderField: "X-Mdc-Ios-Workspace") }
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
        try await requestWithoutRedirects(request, maximumBytes: 131_072, authorize: {})
    }

    private static func requestWithoutRedirects(_ request: URLRequest, maximumBytes: Int,
                                                authorize: @Sendable () async throws -> Void) async throws -> Response {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 20
        let session = URLSession(configuration: config, delegate: DenyRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        try await authorize()
        let (bytes, result) = try await session.bytes(for: request)
        guard let response = result as? HTTPURLResponse, response.url == request.url else { throw Failure.invalidResponse }
        var body = Data()
        for try await byte in bytes {
            guard body.count < maximumBytes else { throw Failure.invalidResponse }
            body.append(byte)
        }
        let cacheControl = response.value(forHTTPHeaderField: "Cache-Control")
        return .init(status: response.statusCode, body: body, mimeType: response.mimeType,
                     noStore: cacheControl?.lowercased() == "no-store")
    }
}
