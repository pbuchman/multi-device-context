import Darwin
import Foundation
import SQLite3

public struct NativeIpadWorkspaceDraft: Codable, Equatable, Sendable {
    public let text: String
    public let code: Bool

    public init(text: String, code: Bool) {
        self.text = text
        self.code = code
    }
}

public struct NativeIpadWorkspaceFile: Codable, Equatable, Sendable {
    public let handle: UUID
    public let name: String
    public let contentType: String
    public let size: Int

    public init(handle: UUID, name: String, contentType: String, size: Int) throws {
        guard NativeFirebaseItemContent.attachment(name: name, contentType: contentType, size: size).isValid else {
            throw NativeIpadWorkspaceStore.Failure.invalid
        }
        self.handle = handle
        self.name = name
        self.contentType = contentType
        self.size = size
    }
}

public struct NativeIpadWorkspaceJob: Codable, Equatable, Sendable {
    public enum Command: Codable, Equatable, Sendable {
        case send(itemID: String, title: String, text: String, code: Bool, createsContext: Bool)
        case importFile(itemID: String, title: String, file: NativeIpadWorkspaceFile, createsContext: Bool)
        case voice(itemID: String, title: String, file: NativeIpadWorkspaceFile, durationMS: Int, createsContext: Bool)
        case rename(expectedTitle: String, title: String)
        case pin(Bool)
        case deleteChat
        case deleteItem(String)
    }

    public let id: String
    public let contextID: String
    public let command: Command
    public let createdAt: Int64
    public var attempts: Int = 0
    public var nextAttemptAt: Int64 = 0
    public var requiresRetry: Bool = false

    public init(contextID: String, command: Command) throws {
        self.contextID = contextID
        self.command = command
        switch command {
        case let .send(itemID, _, _, _, _), let .importFile(itemID, _, _, _), let .voice(itemID, _, _, _, _):
            id = itemID
        default:
            id = UUID().uuidString.lowercased()
        }
        createdAt = Int64(Date().timeIntervalSince1970 * 1000)
        guard NativeFirebaseIdentifiers.uuid(contextID), NativeFirebaseIdentifiers.uuid(id), valid else {
            throw NativeIpadWorkspaceStore.Failure.invalid
        }
    }

    private var valid: Bool {
        func title(_ value: String) -> Bool {
            !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && value.utf16.count <= 160
        }
        switch command {
        case let .send(_, value, body, code, _):
            return title(value) && (code ? NativeFirebaseItemContent.code(body) : .text(body)).isValid
        case let .importFile(_, value, file, _):
            return title(value) && NativeFirebaseItemContent.attachment(name: file.name, contentType: file.contentType, size: file.size).isValid
        case let .voice(_, value, file, duration, _):
            return title(value) && file.contentType == "audio/mp4" && (1...104_857_600).contains(file.size) &&
                (1...7_200_000).contains(duration)
        case let .rename(expected, value): return title(expected) && title(value)
        case .pin, .deleteChat: return true
        case let .deleteItem(value): return NativeFirebaseIdentifiers.uuid(value)
        }
    }

    public var itemID: String? {
        switch command {
        case let .send(id, _, _, _, _), let .importFile(id, _, _, _), let .voice(id, _, _, _, _), let .deleteItem(id): return id
        default: return nil
        }
    }

    public var stagedFile: NativeIpadWorkspaceFile? {
        switch command {
        case let .importFile(_, _, file, _), let .voice(_, _, file, _, _): return file
        default: return nil
        }
    }
}

/// A partition is computed natively from the verified owner and installation.
/// Neither filesystem names nor SQL identifiers are supplied by the renderer.
@MainActor
public final class NativeIpadWorkspaceStore {
    public enum Failure: Error { case unavailable, invalid, conflict }

    private let database: OpaquePointer
    private let staging: NativeStagedFileProtection.DirectoryIdentity
    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    public convenience init() throws {
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true)
        try self.init(directory: support.appendingPathComponent("mdc-ipad-workspace-v1", isDirectory: true))
    }

    public init(directory: URL) throws {
        let fm = FileManager.default
        var attributes: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
        #if os(iOS)
        attributes[.protectionKey] = FileProtectionType.complete
        #endif
        if !fm.fileExists(atPath: directory.path) {
            try fm.createDirectory(at: directory, withIntermediateDirectories: false, attributes: attributes)
        }
        _ = try NativeStagedFileProtection.DirectoryIdentity(directory)
        try NativeStagedFileProtection.excludeFromBackup(directory)
        let stagingURL = directory.appendingPathComponent("staged", isDirectory: true)
        if !fm.fileExists(atPath: stagingURL.path) {
            try fm.createDirectory(at: stagingURL, withIntermediateDirectories: false, attributes: attributes)
        }
        staging = try NativeStagedFileProtection.DirectoryIdentity(stagingURL)
        let url = directory.appendingPathComponent("workspace.sqlite", isDirectory: false)
        if !fm.fileExists(atPath: url.path) {
            let (handle, _) = try NativeStagedFileProtection.createProtectedEmpty(url)
            try handle.close()
        }
        try NativeStagedFileProtection.requireProtected(url)
        // URL.resolvingSymlinksInPath can fold /private/var back to /var.
        // Resolve only the validated container, retaining SQLite NOFOLLOW for the leaf.
        guard let parent = realpath(directory.path, nil) else { throw Failure.unavailable }
        defer { free(parent) }
        let databasePath = String(cString: parent) + "/" + url.lastPathComponent
        var connection: OpaquePointer?
        guard sqlite3_open_v2(databasePath, &connection, SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK,
              let connection else {
            sqlite3_close(connection)
            throw Failure.unavailable
        }
        database = connection
        do {
            try execute("PRAGMA journal_mode = DELETE")
            try execute("PRAGMA secure_delete = ON")
            let version = try statement("PRAGMA user_version", []) { row -> Int32 in
                guard sqlite3_step(row) == SQLITE_ROW else { throw Failure.unavailable }
                return sqlite3_column_int(row, 0)
            }
            guard (0...3).contains(version) else { throw Failure.invalid }
            if version == 0 {
                try execute("BEGIN IMMEDIATE")
                try execute("CREATE TABLE IF NOT EXISTS drafts (scope TEXT NOT NULL, context TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (scope,context))")
                try execute("CREATE TABLE IF NOT EXISTS queue (scope TEXT NOT NULL, id TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (scope,id))")
                try execute("CREATE TABLE IF NOT EXISTS projections (scope TEXT NOT NULL, topic TEXT NOT NULL, value BLOB NOT NULL, UNIQUE (scope,topic))")
                try execute("PRAGMA user_version = 1")
                try execute("COMMIT")
            }
            if version < 2 {
                try execute("BEGIN IMMEDIATE")
                try execute("CREATE TABLE deliveries (scope TEXT PRIMARY KEY NOT NULL, total INTEGER NOT NULL)")
                try execute("PRAGMA user_version = 2")
                try execute("COMMIT")
            }
            if version < 3 {
                try execute("BEGIN IMMEDIATE")
                try execute("CREATE TABLE voice_adoptions (scope TEXT NOT NULL, item TEXT NOT NULL, stamp INTEGER NOT NULL, PRIMARY KEY (scope,item))")
                try execute("PRAGMA user_version = 3")
                try execute("COMMIT")
            }
        } catch { try? execute("ROLLBACK"); throw error }
    }

    deinit { sqlite3_close(database) }

    public func draft(scope: String, contextID: String?) throws -> NativeIpadWorkspaceDraft? {
        try load(NativeIpadWorkspaceDraft.self, "SELECT value FROM drafts WHERE scope = ? AND context = ?",
                 [scope, contextID ?? ""] ).first
    }

    public func saveDraft(scope: String, contextID: String?, value: NativeIpadWorkspaceDraft) throws {
        guard contextID.map(NativeFirebaseIdentifiers.uuid) ?? true, value.text.utf8.count <= 262_144 else { throw Failure.invalid }
        if value.text.isEmpty && !value.code {
            try execute("DELETE FROM drafts WHERE scope = ? AND context = ?", [scope, contextID ?? ""])
        } else {
            try save(value, "INSERT OR REPLACE INTO drafts(scope,context,value) VALUES(?,?,?)", [scope, contextID ?? ""])
        }
    }

    /// The sent draft is cleared in the same commit, only when it is still the draft submitted.
    public func enqueue(scope: String, job: NativeIpadWorkspaceJob, preserveDraft: Bool = false) throws {
        try execute("BEGIN IMMEDIATE")
        do {
            let existing = try load(NativeIpadWorkspaceJob.self, "SELECT value FROM queue WHERE scope = ? AND id = ?", [scope, job.id]).first
            if let existing, existing.contextID != job.contextID || existing.command != job.command { throw Failure.conflict }
            if existing == nil {
                try save(job, "INSERT INTO queue(scope,id,value) VALUES(?,?,?)", [scope, job.id])
            }
            if case .voice = job.command {
                let stamp = Int64(Date().timeIntervalSince1970)
                try execute("INSERT OR REPLACE INTO voice_adoptions(scope,item,stamp) VALUES(?,?,?)",
                            [scope, job.id, String(stamp)])
                try execute("DELETE FROM voice_adoptions WHERE stamp < ?", [String(stamp - 8 * 24 * 60 * 60)])
            }
            if !preserveDraft, case let .send(_, _, text, code, createsContext) = job.command {
                let draftID = createsContext ? nil : job.contextID
                if try draft(scope: scope, contextID: draftID) == .init(text: text, code: code) {
                    try execute("DELETE FROM drafts WHERE scope = ? AND context = ?", [scope, draftID ?? ""])
                }
            }
            try execute("COMMIT")
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }

    public func jobs(scope: String) throws -> [NativeIpadWorkspaceJob] {
        try load(NativeIpadWorkspaceJob.self, "SELECT value FROM queue WHERE scope = ? ORDER BY rowid", [scope])
    }

    /// The local commit is authoritative even if the app terminated before
    /// the recorder journal was removed or the job has already uploaded.
    public func hasAdoptedVoice(scope: String, itemID: String) throws -> Bool {
        guard NativeFirebaseIdentifiers.uuid(itemID) else { throw Failure.invalid }
        let stamped = try statement("SELECT 1 FROM voice_adoptions WHERE scope = ? AND item = ?", [scope, itemID]) { row in
            let status = sqlite3_step(row)
            guard status == SQLITE_ROW || status == SQLITE_DONE else { throw Failure.unavailable }
            return status == SQLITE_ROW
        }
        if stamped { return true }
        let previous = try load(NativeIpadWorkspaceJob.self, "SELECT value FROM queue WHERE scope = ? AND id = ?", [scope, itemID]).first
        if let previous, case .voice = previous.command { return true }
        return false
    }

    public func draftCount(scope: String) throws -> Int {
        try statement("SELECT count(*) FROM drafts WHERE scope = ?", [scope]) { row in
            guard sqlite3_step(row) == SQLITE_ROW else { throw Failure.unavailable }
            return Int(sqlite3_column_int64(row, 0))
        }
    }

    public func update(scope: String, job: NativeIpadWorkspaceJob) throws {
        try save(job, "UPDATE queue SET value = ? WHERE scope = ? AND id = ?", [scope, job.id], valueIndex: 1)
    }

    public func deliveredCount(scope: String) throws -> Int {
        try statement("SELECT COALESCE(MAX(total),0) FROM deliveries WHERE scope = ?", [scope]) { row in
            guard sqlite3_step(row) == SQLITE_ROW else { throw Failure.unavailable }
            return Int(sqlite3_column_int64(row, 0))
        }
    }

    public func complete(scope: String, job: NativeIpadWorkspaceJob) throws {
        try execute("BEGIN IMMEDIATE")
        do {
            try execute("DELETE FROM queue WHERE scope = ? AND id = ?", [scope, job.id])
            guard sqlite3_changes(database) == 1 else { throw Failure.conflict }
            try execute("INSERT INTO deliveries(scope,total) VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET total=total+1", [scope])
            try execute("COMMIT")
        } catch { try? execute("ROLLBACK"); throw error }
        if let file = job.stagedFile { try? discard(file) }
    }

    public func stage(source: URL, name: String, type: String) async throws -> NativeIpadWorkspaceFile {
        let staging = self.staging
        return try await Task.detached(priority: .userInitiated) {
            let hasAccess = source.startAccessingSecurityScopedResource()
            defer { if hasAccess { source.stopAccessingSecurityScopedResource() } }
            try staging.requireStillOwned()
            let handle = UUID()
            let destination = staging.url.appendingPathComponent(handle.uuidString.lowercased())
            let (output, identity) = try NativeStagedFileProtection.createProtectedEmpty(destination)
            defer { try? output.close() }
            do {
                let input = try FileHandle(forReadingFrom: source)
                defer { try? input.close() }
                var count = 0
                while let data = try input.read(upToCount: 1_048_576), !data.isEmpty {
                    try Task.checkCancellation()
                    count += data.count
                    guard count <= 104_857_600 else { throw Failure.invalid }
                    try output.write(contentsOf: data)
                }
                try output.synchronize()
                try NativeStagedFileProtection.requireProtected(destination, identity: identity, byteCount: count)
                return try .init(handle: handle, name: name, contentType: type, size: count)
            } catch {
                try? NativeStagedFileProtection.removeFile(destination, identity: identity)
                throw error
            }
        }.value
    }

    public func fileURL(_ file: NativeIpadWorkspaceFile) throws -> URL {
        try staging.requireStillOwned()
        let url = staging.url.appendingPathComponent(file.handle.uuidString.lowercased())
        try NativeStagedFileProtection.requireProtected(url, byteCount: file.size)
        return url
    }

    public func discard(_ file: NativeIpadWorkspaceFile) throws {
        let url = try fileURL(file)
        let identity = try NativeStagedFileProtection.protect(url)
        try NativeStagedFileProtection.removeFile(url, identity: identity)
    }

    private func load<T: Decodable>(_ type: T.Type, _ sql: String, _ bindings: [String]) throws -> [T] {
        try statement(sql, bindings) { row in
            var values: [T] = []
            var status = sqlite3_step(row)
            while status == SQLITE_ROW {
                guard let bytes = sqlite3_column_blob(row, 0), sqlite3_column_bytes(row, 0) > 0 else { throw Failure.invalid }
                values.append(try JSONDecoder().decode(type, from: Data(bytes: bytes, count: Int(sqlite3_column_bytes(row, 0)))))
                status = sqlite3_step(row)
            }
            guard status == SQLITE_DONE else { throw Failure.unavailable }
            return values
        }
    }

    private func save<T: Encodable>(_ value: T, _ sql: String, _ bindings: [String], valueIndex: Int32 = 3) throws {
        let bytes = try JSONEncoder().encode(value)
        try statement(sql, bindings, skip: valueIndex) { row in
            let status = bytes.withUnsafeBytes { sqlite3_bind_blob(row, valueIndex, $0.baseAddress, Int32($0.count), Self.transient) }
            guard status == SQLITE_OK, sqlite3_step(row) == SQLITE_DONE else { throw Failure.unavailable }
        }
    }

    private func execute(_ sql: String, _ bindings: [String] = []) throws {
        try statement(sql, bindings) { row in
            let result = sqlite3_step(row)
            guard result == SQLITE_DONE || result == SQLITE_ROW else { throw Failure.unavailable }
        }
    }

    private func statement<T>(_ sql: String, _ bindings: [String], skip: Int32 = 0, use: (OpaquePointer) throws -> T) throws -> T {
        var query: OpaquePointer?
        guard sqlite3_prepare_v2(database, sql, -1, &query, nil) == SQLITE_OK, let query else { throw Failure.unavailable }
        defer { sqlite3_finalize(query) }
        for (index, value) in bindings.enumerated() {
            let slot = Int32(index + 1)
            guard sqlite3_bind_text(query, slot >= skip && skip > 0 ? slot + 1 : slot, value, -1, Self.transient) == SQLITE_OK else {
                throw Failure.unavailable
            }
        }
        return try use(query)
    }
}


extension NativeIpadWorkspaceStore {
    /// Scope includes the verified installation, mode and access version.
    /// Cached projections are expendable. Drafts and pending jobs are never evicted.
    public func cache(scope: String, key: String, data: Data) throws {
        guard !scope.isEmpty, !key.isEmpty else { throw Failure.invalid }
        guard !data.isEmpty, data.count <= 8 * 1024 * 1024 else {
            try execute("DELETE FROM projections WHERE scope = ? AND topic = ?", [scope, key])
            throw Failure.invalid
        }
        try execute("BEGIN IMMEDIATE")
        do {
            try save(data, "INSERT OR REPLACE INTO projections(scope,topic,value) VALUES(?,?,?)", [scope, key])
            try execute("""
                DELETE FROM projections WHERE scope = ? AND topic != 'contexts'
                AND rowid NOT IN (SELECT rowid FROM projections WHERE scope = ? AND topic != 'contexts'
                                  ORDER BY rowid DESC LIMIT 32)
                """, [scope, scope])
            try execute("COMMIT")
        } catch {
            try? execute("ROLLBACK")
            throw error
        }
    }

    public func cached(scope: String, key: String) throws -> Data? {
        try load(Data.self, "SELECT value FROM projections WHERE scope = ? AND topic = ?", [scope, key]).first
    }

    public func invalidateCache(scope: String) throws {
        try execute("DELETE FROM projections WHERE scope = ?", [scope])
    }
}
