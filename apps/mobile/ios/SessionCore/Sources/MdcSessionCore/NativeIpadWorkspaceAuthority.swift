import Foundation
#if os(iOS)
import UIKit

/// Finish only a transfer already authorized in the foreground. An iOS background
/// session would follow redirects even when our delegate refuses them. Keep
/// private bodies in a redirect-denying session and retry from SQLite on expiry.
@MainActor
private final class IpadUploadLease {
    private var identifier = UIBackgroundTaskIdentifier.invalid
    private let transfer: Task<(Data, URLResponse), Error>

    init(session: URLSession, request: URLRequest, file: URL) {
        transfer = Task {
            try Task.checkCancellation()
            return try await session.upload(for: request, fromFile: file)
        }
        identifier = UIApplication.shared.beginBackgroundTask(withName: "Finish MDC upload") { [weak self] in
            self?.transfer.cancel()
            self?.end()
        }
    }

    private func end() {
        guard identifier != .invalid else { return }
        let active = identifier
        identifier = .invalid
        UIApplication.shared.endBackgroundTask(active)
    }

    func finish() async throws -> (Data, URLResponse) {
        defer { end() }
        let task = transfer
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }
}
#endif

public struct NativeIpadWorkspaceScope: Sendable {
    public let partition: String
    public let device: InstallationDevice
    public let epoch: UUID
}

/// The app can call only the workspace's documented, fixed API routes.
/// Credentials remain in Swift and no path or HTTP verb comes from WebKit.
public struct NativeIpadWorkspaceAuthority: Sendable {
    public enum Failure: Error, Equatable { case invalid, unauthorized, rejected, retryLater, missing }
    public enum Call: Sendable {
        case deleteContext(String)
        case deleteItem(String, String)
        case complete(String, String)
        case upload(String, String, URL)
        case voice(String, String, URL, newContext: Bool, durationMS: Int)
        case retryTranscription(String, String)
        case renameDevice(Data)
        case getSettings
        case putSettings(Data)
        case getDictionary
        case putDictionary(Data)
    }

    public let uid: String
    public let device: InstallationDevice
    let origin: URL
    let bearer: String
    let require: @MainActor @Sendable () throws -> Void

    init(uid: String, device: InstallationDevice, origin: URL, bearer: String,
         requireCurrent: @escaping @MainActor @Sendable () throws -> Void) {
        self.uid = uid
        self.device = device
        self.origin = origin
        self.bearer = bearer
        require = requireCurrent
    }

    @MainActor public func requireCurrent() throws { try require() }

    public func call(_ operation: Call) async throws -> Data {
        let limit: Int
        switch operation {
        case .getDictionary, .putDictionary: limit = 700 * 1024
        default: limit = 262_144
        }
        let route = try Self.route(operation)
        guard let url = URL(string: origin.absoluteString + route.path) else { throw Failure.invalid }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 90)
        request.httpMethod = route.method
        request.httpShouldHandleCookies = false
        request.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization")
        if let contentType = route.contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        request.httpBody = route.data
        try await require()
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 10 * 60
        let session = URLSession(configuration: config, delegate: DenyRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (body, raw): (Data, URLResponse)
        if let file = route.file {
            try NativeStagedFileProtection.requireProtected(file)
            #if os(iOS)
            (body, raw) = try await upload(request, file: file, session: session)
            #else
            (body, raw) = try await session.upload(for: request, fromFile: file)
            #endif
        } else {
            let (responseBytes, response) = try await session.bytes(for: request)
            var buffer = Data()
            for try await byte in responseBytes {
                guard buffer.count < limit else { throw Failure.invalid }
                buffer.append(byte)
            }
            (body, raw) = (buffer, response)
        }
        try await require()
        guard let response = raw as? HTTPURLResponse, response.url == url, body.count <= limit else { throw Failure.invalid }
        switch response.statusCode {
        case 200...299: return body
        case 401, 403: throw Failure.unauthorized
        case 404: throw Failure.missing
        case 429, 500...599: throw Failure.retryLater
        default: throw Failure.rejected
        }
    }

    #if os(iOS)
    @MainActor private func upload(_ request: URLRequest, file: URL, session: URLSession) async throws -> (Data, URLResponse) {
        try require()
        guard UIApplication.shared.applicationState == .active else { throw Failure.retryLater }
        let transfer = IpadUploadLease(session: session, request: request, file: file)
        return try await transfer.finish()
    }
    #endif

    private struct Route {
        let path: String
        let method: String
        var data: Data? = nil
        var file: URL? = nil
        var contentType: String? = nil
    }

    private static func route(_ operation: Call) throws -> Route {
        func context(_ value: String) throws -> String {
            guard NativeFirebaseIdentifiers.uuid(value) else { throw Failure.invalid }
            return "/api/contexts/\(value)"
        }
        func item(_ c: String, _ i: String, collection: String = "items") throws -> String {
            guard NativeFirebaseIdentifiers.uuid(i) else { throw Failure.invalid }
            return try context(c) + "/\(collection)/\(i)"
        }
        switch operation {
        case let .deleteContext(c): return try .init(path: context(c), method: "DELETE")
        case let .deleteItem(c, i): return try .init(path: item(c, i), method: "DELETE")
        case let .complete(c, i): return try .init(path: item(c, i) + "/complete", method: "POST")
        case let .upload(c, i, file):
            return try .init(path: item(c, i) + "/content", method: "PUT", file: file, contentType: "application/octet-stream")
        case let .voice(c, i, file, new, duration):
            guard (1...7_200_000).contains(duration) else { throw Failure.invalid }
            return try .init(path: item(c, i, collection: "voice-notes") + "?new=\(new ? 1 : 0)&durationMs=\(duration)",
                             method: "PUT", file: file, contentType: "audio/mp4")
        case let .retryTranscription(c, i): return try .init(path: item(c, i, collection: "voice-notes") + "/retry", method: "POST", data: Data("{}".utf8), contentType: "application/json")
        case let .renameDevice(data): return .init(path: "/api/device", method: "PATCH", data: data, contentType: "application/json")
        case .getSettings: return .init(path: "/api/settings", method: "GET")
        case let .putSettings(data): return .init(path: "/api/settings", method: "PATCH", data: data, contentType: "application/json")
        case .getDictionary: return .init(path: "/api/voice/dictionary", method: "GET")
        case let .putDictionary(data): return .init(path: "/api/voice/dictionary", method: "PUT", data: data, contentType: "application/json")
        }
    }

    private final class DenyRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}
