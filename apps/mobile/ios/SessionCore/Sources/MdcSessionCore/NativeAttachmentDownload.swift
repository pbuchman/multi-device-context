import Foundation

public enum NativeAttachmentShareOutcome: String, Sendable { case completed, cancelled }

/// A verified local file for native presentation only; never a bridge DTO.
public final class NativeAttachmentStagedFile: Sendable {
    public let url: URL
    private let directory: URL

    fileprivate init(url: URL, directory: URL) {
        self.url = url
        self.directory = directory
    }

    public func cleanup() throws {
        do { try FileManager.default.removeItem(at: directory) }
        catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {}
    }

    deinit { try? cleanup() }
}

@MainActor
public final class NativeAttachmentDownload {
    public enum Failure: Error, Equatable { case invalidRequest, denied, invalidResponse, unavailable }

    struct Head: Sendable {
        let url: URL?
        let status: Int
        let length: String?
        let type: String?
        let encoding: String?
    }

    typealias Transport = @Sendable (
        URLRequest, @Sendable (Head) async throws -> Void, @Sendable (Data) async throws -> Void
    ) async throws -> Void

    private struct Metadata {
        let name: String
        let type: String
        let size: Int
    }

    private static let maximum = 104_857_600
    private nonisolated static let chunkSize = 32_768
    private static let ownedScratchName = "mdc-native-attachment-exports-v1"
    private static let repository: Result<URL, Error> = Result {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(ownedScratchName, isDirectory: true)
        try preparePrivateDirectory(root, create: true)
        // Crash recovery: sweep only direct, UUID-named staging children of
        // our dedicated root, once on first use in this process.
        for child in try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]) {
            guard UUID(uuidString: child.lastPathComponent) != nil else { continue }
            let values = try child.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
            if values.isDirectory == true && values.isSymbolicLink != true { try FileManager.default.removeItem(at: child) }
        }
        return root
    }

    private let origin: URL
    private let scratchRoot: URL
    private let transport: Transport

    /// Sweep only our private prior-process staging folders. Safe to call
    /// on launch of a build with no provider or no sharing feature.
    public static func removeAbandonedExports() throws { _ = try repository.get() }

    public convenience init(origin: URL) throws {
        try self.init(origin: origin, scratchRoot: Self.repository.get(),
                      transport: { try await Self.stream($0, head: $1, body: $2) })
    }

    init(origin: URL, scratchRoot: URL, transport: @escaping Transport) throws {
        guard let host = origin.host, host.contains("."), host == host.lowercased(),
              origin.absoluteString == "https://\(host)" else { throw Failure.invalidRequest }
        try Self.preparePrivateDirectory(scratchRoot, create: false)
        self.origin = origin
        self.scratchRoot = scratchRoot
        self.transport = transport
    }

    /// The caller resolves the complete item via an authoritative native read
    /// and revalidates it before native presentation. The renderer cannot
    /// supply metadata, bearer, endpoint, filename or local path.
    public func download(item: NativeFirebaseItem, bearer: String) async throws -> NativeAttachmentStagedFile {
        try Task.checkCancellation()
        guard NativeFirebaseIdentifiers.uuid(item.contextID), NativeFirebaseIdentifiers.uuid(item.id), item.ready,
              case let .attachment(name, type, size) = item.content, Self.validSourceName(name),
              type.utf8.count <= 255,
              type.range(of: "^[!#$%&'*+.^_`|~0-9A-Za-z-]+/[!#$%&'*+.^_`|~0-9A-Za-z-]+$", options: .regularExpression) != nil,
              (1...Self.maximum).contains(size), (1...32_768).contains(bearer.utf8.count),
              bearer.utf8.allSatisfy({ (33...126).contains($0) }),
              let endpoint = URL(string: origin.absoluteString + "/api/contexts/\(item.contextID)/items/\(item.id)/content") else {
            throw Failure.invalidRequest
        }
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        request.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization")
        request.setValue(type, forHTTPHeaderField: "Accept")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let writer = Stage(endpoint: endpoint, metadata: .init(name: Self.stagingName(name), type: type, size: size), root: scratchRoot)
        do {
            try await transport(request, { try await writer.begin($0) }, { try await writer.append($0) })
            try Task.checkCancellation()
            return try writer.finish()
        } catch {
            writer.abort()
            throw error
        }
    }

    private static func validSourceName(_ name: String) -> Bool {
        (1...255).contains(name.utf16.count) && name != "." && name != ".."
            && name.unicodeScalars.allSatisfy {
                !CharacterSet.controlCharacters.contains($0) && $0 != "/" && $0 != "\\"
            }
    }

    private static func stagingName(_ name: String) -> String {
        if name.utf8.count <= 240, !name.hasPrefix("."), !name.contains(":"),
           name == name.trimmingCharacters(in: .whitespacesAndNewlines) { return name }
        // Some historical metadata is valid but cannot be used as a safe
        // portable leaf name. Preserve only a simple suffix in that case.
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return "Attachment" }
        let suffix = name[name.index(after: dot)...]
        guard (1...10).contains(suffix.utf8.count),
              suffix.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) }) else {
            return "Attachment"
        }
        return "Attachment." + suffix.lowercased()
    }

    private static func preparePrivateDirectory(_ path: URL, create: Bool) throws {
        guard path.isFileURL else { throw Failure.unavailable }
        let manager = FileManager.default
        if create, !manager.fileExists(atPath: path.path) {
            try manager.createDirectory(at: path, withIntermediateDirectories: false, attributes: attributes(0o700))
        }
        let values = try path.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard values.isDirectory == true, values.isSymbolicLink != true else { throw Failure.unavailable }
        try manager.setAttributes(attributes(0o700), ofItemAtPath: path.path)
        try excludeFromBackup(path)
    }

    private static func attributes(_ permissions: Int) -> [FileAttributeKey: Any] {
        var attributes: [FileAttributeKey: Any] = [.posixPermissions: permissions]
        #if os(iOS)
        attributes[.protectionKey] = FileProtectionType.complete
        #endif
        return attributes
    }

    private static func excludeFromBackup(_ path: URL) throws {
        #if os(iOS)
        var location = path
        var exclusions = URLResourceValues()
        exclusions.isExcludedFromBackup = true
        try location.setResourceValues(exclusions)
        #endif
    }

    @MainActor private final class Stage {
        private let endpoint: URL
        private let metadata: Metadata
        private let root: URL
        private var staged: NativeAttachmentStagedFile?
        private var handle: FileHandle?
        private var count = 0

        init(endpoint: URL, metadata: Metadata, root: URL) {
            self.endpoint = endpoint
            self.metadata = metadata
            self.root = root
        }

        func begin(_ head: Head) throws {
            try Task.checkCancellation()
            if head.status == 401 || head.status == 403 { throw Failure.denied }
            guard staged == nil, head.status == 200, head.url == endpoint, let length = head.length,
                  length == String(metadata.size),
                  head.type?.lowercased() == metadata.type.lowercased(),
                  head.encoding == nil || head.encoding?.lowercased() == "identity" else { throw Failure.invalidResponse }
            let directory = root.appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
            let url = directory.appendingPathComponent(metadata.name, isDirectory: false)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                    attributes: NativeAttachmentDownload.attributes(0o700))
            staged = NativeAttachmentStagedFile(url: url, directory: directory)
            try NativeAttachmentDownload.excludeFromBackup(directory)
            guard FileManager.default.createFile(atPath: url.path, contents: nil,
                                                 attributes: NativeAttachmentDownload.attributes(0o600)) else { throw Failure.unavailable }
            try NativeAttachmentDownload.excludeFromBackup(url)
            handle = try FileHandle(forWritingTo: url)
        }

        func append(_ chunk: Data) throws {
            try Task.checkCancellation()
            guard let handle, chunk.count <= metadata.size - count else { throw Failure.invalidResponse }
            try handle.write(contentsOf: chunk)
            count += chunk.count
        }

        func finish() throws -> NativeAttachmentStagedFile {
            guard count == metadata.size, let staged, let handle else { throw Failure.invalidResponse }
            try handle.close()
            self.handle = nil
            self.staged = nil
            return staged
        }

        func abort() {
            try? handle?.close()
            handle = nil
            try? staged?.cleanup()
            staged = nil
        }
    }

    private final class DenyRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private nonisolated static func stream(
        _ request: URLRequest, head: @Sendable (Head) async throws -> Void, body: @Sendable (Data) async throws -> Void
    ) async throws {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 60
        let session = URLSession(configuration: config, delegate: DenyRedirects(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, result) = try await session.bytes(for: request)
        guard let response = result as? HTTPURLResponse else { throw Failure.invalidResponse }
        try await head(.init(url: response.url, status: response.statusCode,
            length: response.value(forHTTPHeaderField: "Content-Length"),
            type: response.value(forHTTPHeaderField: "Content-Type"),
            encoding: response.value(forHTTPHeaderField: "Content-Encoding")))
        var chunk = Data(capacity: chunkSize)
        for try await byte in bytes {
            chunk.append(byte)
            if chunk.count == chunkSize {
                try Task.checkCancellation()
                try await body(chunk)
                chunk.removeAll(keepingCapacity: true)
            }
        }
        if !chunk.isEmpty { try await body(chunk) }
    }
}
