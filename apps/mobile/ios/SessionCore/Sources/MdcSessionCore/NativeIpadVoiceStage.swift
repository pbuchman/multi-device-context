import AVFoundation
import Foundation

/// Exactly one canonical App-owned take directory and one fixed M4A leaf.
final class NativeIpadVoiceStage: Sendable {
    let url: URL
    typealias DirectoryIdentity = NativeStagedFileProtection.DirectoryIdentity

    private let root: DirectoryIdentity
    private let directory: DirectoryIdentity
    private let fileIdentity: NativeStagedFileProtection.Identity
    private let recoveryIdentity: NativeStagedFileProtection.Identity?
    var recoveryBinding: String { fileIdentity.recoveryBinding }
    var isRecoverable: Bool { recoveryIdentity != nil }
    private var recoveryURL: URL { directory.url.appendingPathComponent("take.json") }

    static func prepareRoot(_ source: URL, create: Bool, sweep: Bool) throws -> DirectoryIdentity {
        guard source.isFileURL else { throw NativeIpadAVFoundationVoice.Failure.unavailable }
        let manager = FileManager.default
        if create, !manager.fileExists(atPath: source.path) {
            try manager.createDirectory(at: source, withIntermediateDirectories: false, attributes: attributes(0o700))
        }
        _ = try DirectoryIdentity(source)
        let root = source.resolvingSymlinksInPath()
        let identity = try DirectoryIdentity(root)
        try manager.setAttributes(attributes(0o700), ofItemAtPath: root.path)
        try NativeStagedFileProtection.excludeFromBackup(root)
        if sweep {
            let paths = try manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
            guard paths.count <= 256 else { throw NativeIpadAVFoundationVoice.Failure.unavailable }
            for path in paths {
                let name = path.lastPathComponent
                guard UUID(uuidString: name)?.uuidString.lowercased() == name,
                      path.deletingLastPathComponent().standardizedFileURL == root.standardizedFileURL else { continue }
                let orphan = try DirectoryIdentity(path)
                try identity.requireStillOwned()
                try orphan.requireStillOwned()
                try manager.removeItem(at: orphan.url)
            }
        }
        try identity.requireStillOwned()
        return identity
    }

    init(root: DirectoryIdentity, id: UUID, recovery: ((String) throws -> Data)? = nil) throws {
        self.root = root
        try root.requireStillOwned()
        let child = root.url.appendingPathComponent(id.uuidString.lowercased(), isDirectory: true)
        let media = child.appendingPathComponent("voice.m4a", isDirectory: false)
        url = media
        let manager = FileManager.default
        try manager.createDirectory(at: child, withIntermediateDirectories: false, attributes: Self.attributes(0o700))
        let owned = try DirectoryIdentity(child)
        directory = owned
        var mediaIdentity: NativeStagedFileProtection.Identity?
        var manifestIdentity: NativeStagedFileProtection.Identity?
        let manifest = child.appendingPathComponent("take.json")
        do {
            try root.requireStillOwned()
            try owned.requireStillOwned()
            try NativeStagedFileProtection.excludeFromBackup(child)
            let (handle, identity) = try NativeStagedFileProtection.createProtectedEmpty(media)
            mediaIdentity = identity
            try handle.close()
            if let recovery {
                let bytes = try recovery(identity.recoveryBinding)
                guard (1...4096).contains(bytes.count) else { throw NativeIpadVoiceRecovery.Failure.invalid }
                let (journalHandle, journalIdentity) = try NativeStagedFileProtection.createProtectedEmpty(manifest)
                manifestIdentity = journalIdentity
                defer { try? journalHandle.close() }
                try journalHandle.write(contentsOf: bytes)
                try journalHandle.synchronize()
                try NativeStagedFileProtection.requireProtected(manifest, identity: journalIdentity, byteCount: bytes.count)
            }
            fileIdentity = identity
            recoveryIdentity = manifestIdentity
        } catch {
            if (try? root.requireStillOwned()) != nil, (try? owned.requireStillOwned()) != nil {
                if let mediaIdentity { try? NativeStagedFileProtection.removeFile(media, identity: mediaIdentity) }
                if let manifestIdentity { try? NativeStagedFileProtection.removeFile(manifest, identity: manifestIdentity) }
                try? NativeStagedFileProtection.removeEmptyDirectory(owned)
            }
            throw error
        }
    }

    init(reopening root: DirectoryIdentity, id: UUID) throws {
        self.root = root
        try root.requireStillOwned()
        let child = root.url.appendingPathComponent(id.uuidString.lowercased(), isDirectory: true)
        directory = try .init(child)
        let media = child.appendingPathComponent("voice.m4a")
        url = media
        recoveryIdentity = try NativeStagedFileProtection.protectedIdentity(child.appendingPathComponent("take.json"))
        if let complete = try? NativeStagedFileProtection.protectedIdentity(media) { fileIdentity = complete }
        else { fileIdentity = try NativeStagedFileProtection.protectedIdentity(media, whileOpen: true) }
    }

    func recoveryManifest() throws -> Data {
        guard let recoveryIdentity else { throw NativeIpadVoiceRecovery.Failure.invalid }
        try requireDirectories()
        try NativeStagedFileProtection.requireProtected(recoveryURL, identity: recoveryIdentity)
        let handle = try FileHandle(forReadingFrom: recoveryURL)
        defer { try? handle.close() }
        try NativeStagedFileProtection.requireOpenFile(handle, identity: recoveryIdentity)
        guard let bytes = try handle.read(upToCount: 4097), (1...4096).contains(bytes.count) else {
            throw NativeIpadVoiceRecovery.Failure.invalid
        }
        return bytes
    }

    private func requireDirectories() throws {
        try root.requireStillOwned()
        try directory.requireStillOwned()
    }

    /// The recorder must open and finalize the sealed inode in place.
    /// Any system recorder that rewrites via atomic replacement is unsupported.
    func restrictFile(whileOpen: Bool = false) throws {
        try requireDirectories()
        try NativeStagedFileProtection.protect(url, expected: fileIdentity, whileOpen: whileOpen)
    }

    func requireProtected(whileOpen: Bool = false) throws {
        try requireDirectories()
        try NativeStagedFileProtection.requireProtected(url, identity: fileIdentity, whileOpen: whileOpen)
    }

    func size(whileOpen: Bool = false) throws -> Int {
        try requireProtected(whileOpen: whileOpen)
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        guard let size = (attributes[.size] as? NSNumber)?.intValue, size >= 0 else {
            throw NativeIpadAVFoundationVoice.Failure.invalidMedia
        }
        return size
    }

    func confirmPlayable(maximumDuration: TimeInterval, byteLimit: Int, entireFile: Bool = false) throws -> (bytes: Int, durationMs: Int) {
        let bytes = try size()
        guard (12...byteLimit).contains(bytes) else { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
        let headerFile = try FileHandle(forReadingFrom: url)
        defer { try? headerFile.close() }
        try NativeStagedFileProtection.requireOpenFile(headerFile, identity: fileIdentity)
        guard let header = try headerFile.read(upToCount: 12), header.count == 12,
              Array(header[4..<8]) == Array("ftyp".utf8) else { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
        let file: AVAudioFile
        do { file = try AVAudioFile(forReading: url) }
        catch { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
        let format = file.processingFormat
        let frames = file.length
        let duration = Double(frames) / format.sampleRate
        guard file.fileFormat.streamDescription.pointee.mFormatID == kAudioFormatMPEG4AAC,
              format.channelCount == 1, (8_000...48_000).contains(format.sampleRate), frames > 0,
              duration.isFinite, duration > 0, duration <= maximumDuration,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(min(frames, 1024))) else {
            throw NativeIpadAVFoundationVoice.Failure.invalidMedia
        }
        do {
            if entireFile {
                guard let block = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 32_768) else {
                    throw NativeIpadAVFoundationVoice.Failure.invalidMedia
                }
                var decoded: AVAudioFramePosition = 0
                while decoded < frames {
                    try Task.checkCancellation()
                    let count = AVAudioFrameCount(min(frames - decoded, AVAudioFramePosition(block.frameCapacity)))
                    try file.read(into: block, frameCount: count)
                    guard block.frameLength > 0 else { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
                    decoded += AVAudioFramePosition(block.frameLength)
                }
            } else {
                try file.read(into: buffer)
                guard buffer.frameLength > 0 else { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
                file.framePosition = max(0, frames - Int64(buffer.frameCapacity))
                try file.read(into: buffer)
                guard buffer.frameLength > 0 else { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
            }
            guard bytes == (try size()) else { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
        } catch is CancellationError { throw CancellationError() }
        catch { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
        return (bytes, Int((duration * 1_000).rounded()))
    }

    func cleanup() throws {
        // Never unlink a moved/replaced directory or follow a replaced root.
        do {
            try requireDirectories()
            try NativeStagedFileProtection.removeFile(url, identity: fileIdentity)
            if let recoveryIdentity { try NativeStagedFileProtection.removeFile(recoveryURL, identity: recoveryIdentity) }
            try NativeStagedFileProtection.removeEmptyDirectory(directory)
        } catch NativeStagedFileProtection.Failure.missing {}
        catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {}
    }

    deinit { if !isRecoverable { try? cleanup() } }

    private static func attributes(_ permissions: Int) -> [FileAttributeKey: Any] {
        var attrs: [FileAttributeKey: Any] = [.posixPermissions: permissions]
        #if os(iOS)
        attrs[.protectionKey] = FileProtectionType.complete
        #endif
        return attrs
    }

}
