import AVFoundation
import Foundation

/// Exactly one canonical App-owned take directory and one fixed M4A leaf.
final class NativeIpadVoiceStage: Sendable {
    let url: URL
    private let directory: URL

    static func prepareRoot(_ source: URL, create: Bool, sweep: Bool) throws -> URL {
        guard source.isFileURL else { throw NativeIpadAVFoundationVoice.Failure.unavailable }
        let manager = FileManager.default
        if create, !manager.fileExists(atPath: source.path) {
            try manager.createDirectory(at: source, withIntermediateDirectories: false, attributes: attributes(0o700))
        }
        try verify(source, regular: false)
        let root = source.resolvingSymlinksInPath()
        try manager.setAttributes(attributes(0o700), ofItemAtPath: root.path)
        try exclude(root)
        if sweep {
            for path in try manager.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey]) {
                let name = path.lastPathComponent
                guard UUID(uuidString: name)?.uuidString.lowercased() == name,
                      path.deletingLastPathComponent().standardizedFileURL == root.standardizedFileURL else { continue }
                try verify(path, regular: false)
                try manager.removeItem(at: path)
            }
        }
        return root
    }

    init(root: URL, id: UUID) throws {
        try Self.verify(root, regular: false)
        directory = root.appendingPathComponent(id.uuidString.lowercased(), isDirectory: true)
        url = directory.appendingPathComponent("voice.m4a", isDirectory: false)
        let manager = FileManager.default
        try manager.createDirectory(at: directory, withIntermediateDirectories: false, attributes: Self.attributes(0o700))
        do {
            try Self.exclude(directory)
            guard manager.createFile(atPath: url.path, contents: nil, attributes: Self.attributes(0o600)) else {
                throw NativeIpadAVFoundationVoice.Failure.unavailable
            }
            try restrictFile()
        } catch {
            try? cleanup()
            throw error
        }
    }

    func restrictFile() throws {
        try Self.verify(directory, regular: false)
        try Self.verify(url, regular: true)
        try FileManager.default.setAttributes(Self.attributes(0o600), ofItemAtPath: url.path)
        try Self.exclude(url)
    }

    func size() throws -> Int {
        try Self.verify(directory, regular: false)
        try Self.verify(url, regular: true)
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        guard let size = (attributes[.size] as? NSNumber)?.intValue, size >= 0 else {
            throw NativeIpadAVFoundationVoice.Failure.invalidMedia
        }
        return size
    }

    func confirmPlayable(maximumDuration: TimeInterval, byteLimit: Int) throws -> (bytes: Int, durationMs: Int) {
        try restrictFile()
        let bytes = try size()
        guard (12...byteLimit).contains(bytes) else { throw NativeIpadAVFoundationVoice.Failure.invalidMedia }
        let headerFile = try FileHandle(forReadingFrom: url)
        defer { try? headerFile.close() }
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
        do { try FileManager.default.removeItem(at: directory) }
        catch let error as CocoaError where error.code == .fileNoSuchFile || error.code == .fileReadNoSuchFile {}
    }

    deinit { try? cleanup() }

    private static func verify(_ url: URL, regular: Bool) throws {
        let facts = try url.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey])
        guard facts.isSymbolicLink != true, (regular ? facts.isRegularFile : facts.isDirectory) == true else {
            throw NativeIpadAVFoundationVoice.Failure.unavailable
        }
        if regular {
            let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
            guard (attrs[.referenceCount] as? NSNumber)?.intValue == 1 else {
                throw NativeIpadAVFoundationVoice.Failure.unavailable
            }
        }
    }

    private static func attributes(_ permissions: Int) -> [FileAttributeKey: Any] {
        var attrs: [FileAttributeKey: Any] = [.posixPermissions: permissions]
        #if os(iOS)
        attrs[.protectionKey] = FileProtectionType.complete
        #endif
        return attrs
    }

    private static func exclude(_ url: URL) throws {
        #if os(iOS)
        var location = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try location.setResourceValues(values)
        #endif
    }
}
