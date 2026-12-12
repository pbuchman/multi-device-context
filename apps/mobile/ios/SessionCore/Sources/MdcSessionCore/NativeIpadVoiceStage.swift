import AVFoundation
import Foundation

/// Exactly one canonical App-owned take directory and one fixed M4A leaf.
final class NativeIpadVoiceStage: Sendable {
    let url: URL
    typealias DirectoryIdentity = NativeStagedFileProtection.DirectoryIdentity

    private let root: DirectoryIdentity
    private let directory: DirectoryIdentity
    private let fileIdentity: NativeStagedFileProtection.Identity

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

    init(root: DirectoryIdentity, id: UUID) throws {
        self.root = root
        try root.requireStillOwned()
        let child = root.url.appendingPathComponent(id.uuidString.lowercased(), isDirectory: true)
        url = child.appendingPathComponent("voice.m4a", isDirectory: false)
        let manager = FileManager.default
        try manager.createDirectory(at: child, withIntermediateDirectories: false, attributes: Self.attributes(0o700))
        let owned = try DirectoryIdentity(child)
        directory = owned
        do {
            try root.requireStillOwned()
            try owned.requireStillOwned()
            try NativeStagedFileProtection.excludeFromBackup(child)
            let (handle, identity) = try NativeStagedFileProtection.createProtectedEmpty(url)
            fileIdentity = identity
            do { try handle.close() }
            catch { try? NativeStagedFileProtection.removeFile(url, identity: identity); throw error }
        } catch {
            if (try? root.requireStillOwned()) != nil { try? NativeStagedFileProtection.removeEmptyDirectory(owned) }
            throw error
        }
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

    func confirmPlayable(maximumDuration: TimeInterval, byteLimit: Int) throws -> (bytes: Int, durationMs: Int) {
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
            try file.read(into: buffer)
            guard buffer.frameLength > 0 else { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
            file.framePosition = max(0, frames - Int64(buffer.frameCapacity))
            try file.read(into: buffer)
            guard buffer.frameLength > 0, bytes == (try size()) else { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
        } catch { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
        return (bytes, Int((duration * 1_000).rounded()))
    }

    func cleanup() throws {
        // Never unlink a moved/replaced directory or follow a replaced root.
        do {
            try requireDirectories()
            try NativeStagedFileProtection.removeFile(url, identity: fileIdentity)
            try NativeStagedFileProtection.removeEmptyDirectory(directory)
        } catch NativeStagedFileProtection.Failure.missing {}
        catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {}
    }

    deinit { try? cleanup() }

    private static func attributes(_ permissions: Int) -> [FileAttributeKey: Any] {
        var attrs: [FileAttributeKey: Any] = [.posixPermissions: permissions]
        #if os(iOS)
        attrs[.protectionKey] = FileProtectionType.complete
        #endif
        return attrs
    }

}
