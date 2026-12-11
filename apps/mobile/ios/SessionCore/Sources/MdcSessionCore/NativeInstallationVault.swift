import CryptoKit
import Foundation
import Security

/// Native-only, this-device Keychain storage. Never pass its values to WKWebView.
@MainActor
public struct NativeInstallationVault {
    public struct Scope: Sendable {
        let key: String
        private let origin: String
        private let issuer: String
        private let clientID: String
        private let owner: String

        public init(origin: String, issuer: String, clientID: String, owner: String, installation: String) throws {
            guard Self.isExactHTTPSOrigin(origin), issuer.hasSuffix("/"),
                  Self.isExactHTTPSOrigin(String(issuer.dropLast())),
                  [clientID, owner, installation].allSatisfy({
                      (1...256).contains($0.utf8.count) && $0.utf8.allSatisfy { (33...126).contains($0) }
                  }) else { throw Failure.invalidScope }
            let bytes = Data([origin, issuer, clientID, owner, installation].joined(separator: "\0").utf8)
            self.origin = origin
            self.issuer = issuer
            self.clientID = clientID
            self.owner = owner
            self.key = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        }

        func matches(tokens: NativeVerifiedOidcTokens, apiOrigin: URL) -> Bool {
            origin == apiOrigin.absoluteString && issuer == tokens.identity.issuer.absoluteString
                && clientID == tokens.clientID && owner == tokens.identity.mdcUID
        }

        private static func isExactHTTPSOrigin(_ origin: String) -> Bool {
            guard let url = URL(string: origin), let host = url.host, host.contains("."),
                  host == host.lowercased(), host.utf8.allSatisfy({
                      (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 46
                  }) else { return false }
            return origin == "https://\(host)"
        }
    }

    public enum Failure: Error, Equatable { case invalidScope, invalidRecord, keychain(OSStatus) }

    nonisolated static func query(_ scope: Scope) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.multidevicecontext.ipad.native-installation.v1",
         kSecAttrAccount as String: scope.key,
         kSecAttrSynchronizable as String: false,
         kSecUseDataProtectionKeychain as String: true]
    }

    nonisolated static var storageAttributes: [String: Any] {
        [kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
    }

    public init() {}

    public func read(_ scope: Scope) throws -> Data? {
        var query = Self.query(scope)
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        query[kSecReturnData as String] = true
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw Failure.keychain(status) }
        guard let data = item as? Data, (1...65_536).contains(data.count) else { throw Failure.invalidRecord }
        return data
    }

    func addIfAbsent(_ data: Data, to scope: Scope) throws -> Bool {
        guard (1...65_536).contains(data.count) else { throw Failure.invalidRecord }
        let attributes = Self.query(scope).merging(Self.storageAttributes) { _, rhs in rhs }
            .merging([kSecValueData as String: data]) { _, rhs in rhs }
        let status = SecItemAdd(attributes as CFDictionary, nil)
        if status == errSecDuplicateItem { return false }
        guard status == errSecSuccess else { throw Failure.keychain(status) }
        return true
    }

    public func write(_ data: Data, to scope: Scope) throws {
        guard (1...65_536).contains(data.count) else { throw Failure.invalidRecord }
        let query = Self.query(scope)
        let updated = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if updated == errSecSuccess { return }
        guard updated == errSecItemNotFound else { throw Failure.keychain(updated) }
        // Never delete the previous item to rotate credentials. Keep any
        // unexpected concurrent writer's record intact and fail closed.
        guard try addIfAbsent(data, to: scope) else { throw Failure.keychain(errSecDuplicateItem) }
    }

    public func remove(_ scope: Scope) throws {
        let status = SecItemDelete(Self.query(scope) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.keychain(status) }
    }
}
