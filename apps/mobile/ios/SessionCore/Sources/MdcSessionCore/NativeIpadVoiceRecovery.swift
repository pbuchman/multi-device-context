import Foundation

/// A protected, native-only journal for a workspace take. The recorder writes
/// into its journal entry before the app can mark a note saved or enqueue it.
@MainActor
public final class NativeIpadVoiceRecovery {
    public enum Failure: Error, Equatable { case invalid, pending, unavailable }
    private static let retention: TimeInterval = 7 * 24 * 60 * 60
    private static let maximumPartitions = 8

    public struct Target: Codable, Equatable, Sendable {
        public let contextID: String
        public let itemID: String
        public let title: String
        public let createsContext: Bool

        public init(contextID: String, itemID: String, title: String, createsContext: Bool) throws {
            self.contextID = contextID
            self.itemID = itemID
            self.title = title
            self.createsContext = createsContext
            guard valid else { throw Failure.invalid }
        }

        fileprivate var valid: Bool {
            NativeFirebaseIdentifiers.uuid(contextID) && NativeFirebaseIdentifiers.uuid(itemID) &&
                !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && title.utf16.count <= 160
        }
    }

    private struct Manifest: Codable, Sendable {
        let version: Int
        let scope: String
        let id: UUID
        let mediaBinding: String
        let createdAt: Date
        let target: Target
    }

    public struct Candidate: Sendable {
        public let id: UUID
        public let target: Target
        public let artifact: NativeIpadVoiceArtifact
        fileprivate let scope: String
        fileprivate let stage: NativeIpadVoiceStage
    }

    private let root: NativeIpadVoiceStage.DirectoryIdentity
    private let now: @MainActor () -> Date

    public convenience init() throws {
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: true)
        try self.init(directory: support.appendingPathComponent("mdc-native-voice-recovery-v1", isDirectory: true))
    }

    init(directory: URL, now: @escaping @MainActor () -> Date = { Date() }) throws {
        self.root = try NativeIpadVoiceStage.prepareRoot(directory, create: true, sweep: false)
        self.now = now
    }

    func begin(scope: NativeIpadWorkspaceScope, target: Target, id: UUID) throws -> NativeIpadVoiceStage {
        let key = try self.key(scope)
        try expireOldPartitions(excluding: key)
        let partition = try directory(key, create: true)
        guard try entries(partition).isEmpty else { throw Failure.pending }
        let started = now()
        return try NativeIpadVoiceStage(root: partition, id: id) { binding in
            try JSONEncoder().encode(Manifest(version: 1, scope: key, id: id, mediaBinding: binding,
                                              createdAt: started, target: target))
        }
    }

    /// Review only this verified installation and access mode. Invalid
    /// media is never offered for playback or eligible for an outbox job.
    public func review(scope: NativeIpadWorkspaceScope,
                       isCurrent: @escaping @MainActor () -> Bool) async throws -> Candidate? {
        guard isCurrent() else { throw CancellationError() }
        let key = try self.key(scope)
        try expireOldPartitions(excluding: key)
        let partition: NativeIpadVoiceStage.DirectoryIdentity
        do { partition = try directory(key, create: false) }
        catch NativeStagedFileProtection.Failure.missing { return nil }
        let paths = try entries(partition)
        guard paths.count <= 1 else { throw Failure.invalid }
        guard let path = paths.first else { return nil }
        guard let id = UUID(uuidString: path.lastPathComponent), id.uuidString.lowercased() == path.lastPathComponent else {
            throw Failure.invalid
        }
        let stage: NativeIpadVoiceStage
        do { stage = try .init(reopening: partition, id: id) }
        catch NativeStagedFileProtection.Failure.missing {
            try removeIncomplete(partition: partition, take: path)
            return nil
        }
        let record: Manifest
        do {
            record = try JSONDecoder().decode(Manifest.self, from: stage.recoveryManifest())
        } catch is DecodingError {
            if isCurrent() { try stage.cleanup() }
            return nil
        } catch Failure.invalid {
            if isCurrent() { try stage.cleanup() }
            return nil
        }
        guard record.version == 1, record.scope == key, record.id == id,
              record.mediaBinding == stage.recoveryBinding, record.target.valid,
              now().timeIntervalSince(record.createdAt) <= Self.retention else {
            if isCurrent() { try stage.cleanup() }
            return nil
        }
        // Opening and decoding a long AAC file can block. Its scope is
        // checked again before the app receives a candidate.
        try stage.restrictFile()
        let byteLimit = NativeIpadVoiceCapture.maximumByteCount
        let validation = Task.detached(priority: .userInitiated) {
            try stage.confirmPlayable(maximumDuration: 7_200, byteLimit: byteLimit, entireFile: true)
        }
        do {
            let duration = try await withTaskCancellationHandler { try await validation.value } onCancel: { validation.cancel() }
            try Task.checkCancellation()
            guard isCurrent() else { throw CancellationError() }
            guard duration.durationMs > 0 else { try stage.cleanup(); return nil }
            return .init(id: id, target: record.target,
                         artifact: .init(byteCount: duration.bytes, contentType: "audio/mp4", durationMs: duration.durationMs),
                         scope: key, stage: stage)
        } catch NativeIpadAVFoundationVoice.Failure.invalidMedia {
            try Task.checkCancellation()
            guard isCurrent() else { throw CancellationError() }
            try stage.cleanup()
            return nil
        }
    }

    public func fileURL(_ candidate: Candidate, scope: NativeIpadWorkspaceScope) throws -> URL {
        guard try key(scope) == candidate.scope,
              try candidate.stage.size() == candidate.artifact.byteCount else { throw Failure.invalid }
        return candidate.stage.url
    }

    public func discard(_ candidate: Candidate, scope: NativeIpadWorkspaceScope) throws {
        guard try key(scope) == candidate.scope else { throw Failure.invalid }
        try candidate.stage.cleanup()
    }

    private func key(_ scope: NativeIpadWorkspaceScope) throws -> String {
        guard Self.validKey(scope.partition), NativeFirebaseIdentifiers.uuid(scope.device.id) else { throw Failure.invalid }
        return nativeFirebaseWriteDigest(["workspace-voice-v1", scope.partition, scope.device.id,
                                          scope.device.mode.rawValue, String(scope.device.version)].joined(separator: "\0"))
    }

    private static func validKey(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    private func directory(_ key: String, create: Bool) throws -> NativeIpadVoiceStage.DirectoryIdentity {
        try root.requireStillOwned()
        let path = root.url.appendingPathComponent(key, isDirectory: true)
        if !create { return try .init(path) }
        if !FileManager.default.fileExists(atPath: path.path) {
            guard try entries(root).count < Self.maximumPartitions else { throw Failure.unavailable }
        }
        return try NativeIpadVoiceStage.prepareRoot(path, create: true, sweep: false)
    }

    private func entries(_ directory: NativeIpadVoiceStage.DirectoryIdentity) throws -> [URL] {
        try directory.requireStillOwned()
        return try FileManager.default.contentsOfDirectory(at: directory.url, includingPropertiesForKeys: [.contentModificationDateKey])
    }

    private func expireOldPartitions(excluding key: String) throws {
        for path in try entries(root) {
            let name = path.lastPathComponent
            guard Self.validKey(name), name != key else { continue }
            let partition = try NativeIpadVoiceStage.DirectoryIdentity(path)
            let takes = try entries(partition)
            if !takes.isEmpty {
                guard let changed = try? path.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
                      now().timeIntervalSince(changed) > Self.retention else { continue }
                for take in takes { try removeIncomplete(partition: partition, take: take) }
            }
            try NativeStagedFileProtection.removeEmptyDirectory(partition)
        }
    }

    private func removeIncomplete(partition: NativeIpadVoiceStage.DirectoryIdentity, take: URL) throws {
        let name = take.lastPathComponent
        guard UUID(uuidString: name)?.uuidString.lowercased() == name,
              take.deletingLastPathComponent().standardizedFileURL == partition.url.standardizedFileURL else { throw Failure.invalid }
        try partition.requireStillOwned()
        let child = try NativeIpadVoiceStage.DirectoryIdentity(take)
        for leaf in ["voice.m4a", "take.json"] {
            let file = child.url.appendingPathComponent(leaf)
            do {
                let identity: NativeStagedFileProtection.Identity
                if let complete = try? NativeStagedFileProtection.protectedIdentity(file) { identity = complete }
                else { identity = try NativeStagedFileProtection.protectedIdentity(file, whileOpen: leaf == "voice.m4a") }
                try child.requireStillOwned()
                try NativeStagedFileProtection.removeFile(file, identity: identity)
            } catch NativeStagedFileProtection.Failure.missing {}
        }
        try NativeStagedFileProtection.removeEmptyDirectory(child)
    }
}
