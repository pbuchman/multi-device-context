import Darwin
import Foundation

/// Private native staging only. Foundation's FileManager protection attribute
/// does not reliably set/read the effective URL protection class.
enum NativeStagedFileProtection {
    enum Failure: Error { case unavailable, missing }

    struct Identity: Equatable, Sendable {
        private let device: dev_t
        private let inode: ino_t

        var recoveryBinding: String { "\(device):\(inode)" }

        fileprivate init(_ info: stat) {
            device = info.st_dev
            inode = info.st_ino
        }
    }

    struct DirectoryIdentity: Sendable {
        let url: URL
        private let identity: Identity

        init(_ url: URL) throws {
            let info = try NativeStagedFileProtection.metadata(url)
            guard (info.st_mode & mode_t(S_IFMT)) == mode_t(S_IFDIR) else { throw Failure.unavailable }
            self.url = url
            identity = Identity(info)
        }

        func requireStillOwned() throws {
            let current = try Self(url)
            guard current.identity == identity else { throw Failure.unavailable }
        }
    }

    private static func metadata(_ url: URL) throws -> stat {
        var info = stat()
        guard url.isFileURL else { throw Failure.unavailable }
        guard Darwin.lstat(url.path, &info) == 0 else {
            if errno == ENOENT { throw Failure.missing }
            throw Failure.unavailable
        }
        return info
    }

    private static func regularIdentity(_ url: URL, checkMode: Bool, byteCount: Int? = nil) throws -> Identity {
        let info = try metadata(url)
        guard (info.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG), info.st_nlink == 1,
              !checkMode || (info.st_mode & 0o7777) == 0o600,
              byteCount.map({ info.st_size == off_t($0) }) ?? true else { throw Failure.unavailable }
        return Identity(info)
    }

    static func createProtectedEmpty(_ url: URL) throws -> (FileHandle, Identity) {
        guard url.isFileURL else { throw Failure.unavailable }
        let fd = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Failure.unavailable }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var owned: Identity?
        do {
            let identity = try regularIdentity(url, checkMode: true)
            try requireOpenFile(handle, identity: identity)
            owned = identity
            try protect(url, expected: identity)
            return (handle, identity)
        } catch {
            if let owned { try? removeFile(url, identity: owned) }
            try? handle.close()
            throw error
        }
    }

    /// Reject links/replacements rather than touching another file's mode or
    /// protection. The caller first validates its private directory identities.
    @discardableResult
    static func protect(_ url: URL, expected: Identity? = nil, whileOpen: Bool = false) throws -> Identity {
        let initial = try regularIdentity(url, checkMode: false)
        if let expected, initial != expected { throw Failure.unavailable }
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        #if os(iOS)
        let protection: URLFileProtection = whileOpen ? .completeUnlessOpen : .complete
        try (url as NSURL).setResourceValue(protection.rawValue, forKey: .fileProtectionKey)
        #endif
        try excludeFromBackup(url)
        try requireProtected(url, identity: initial, whileOpen: whileOpen)
        return initial
    }

    static func requireProtected(_ url: URL, identity: Identity? = nil, byteCount: Int? = nil, whileOpen: Bool = false) throws {
        let current = try regularIdentity(url, checkMode: true, byteCount: byteCount)
        if let identity, current != identity { throw Failure.unavailable }
        #if os(iOS)
        // Do not re-use URL's cached properties when comparing an effective class.
        let fresh = URL(fileURLWithPath: url.path)
        let values = try fresh.resourceValues(forKeys: [.fileProtectionKey, .isExcludedFromBackupKey])
        guard values.fileProtection == (whileOpen ? .completeUnlessOpen : .complete), values.isExcludedFromBackup == true else {
            throw Failure.unavailable
        }
        #endif
    }

    static func protectedIdentity(_ url: URL, whileOpen: Bool = false) throws -> Identity {
        let identity = try regularIdentity(url, checkMode: true)
        try requireProtected(url, identity: identity, whileOpen: whileOpen)
        return identity
    }

    static func removeFile(_ url: URL, identity: Identity) throws {
        do {
            guard try regularIdentity(url, checkMode: false) == identity else { throw Failure.unavailable }
            guard Darwin.unlink(url.path) == 0 || errno == ENOENT else { throw Failure.unavailable }
        } catch Failure.missing {}
    }

    /// Does not recursively remove unexpected entries, even under an owned directory.
    static func removeEmptyDirectory(_ directory: DirectoryIdentity) throws {
        do {
            try directory.requireStillOwned()
            guard Darwin.rmdir(directory.url.path) == 0 || errno == ENOENT else { throw Failure.unavailable }
        } catch Failure.missing {}
    }

    static func requireOpenFile(_ handle: FileHandle, identity: Identity) throws {
        var info = stat()
        guard Darwin.fstat(handle.fileDescriptor, &info) == 0,
              (info.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG), info.st_nlink == 1,
              (info.st_mode & 0o7777) == 0o600, Identity(info) == identity else { throw Failure.unavailable }
    }

    static func excludeFromBackup(_ url: URL) throws {
        #if os(iOS)
        var location = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try location.setResourceValues(values)
        #endif
    }
}
