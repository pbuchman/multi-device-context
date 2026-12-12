import CryptoKit
import Foundation

/// A selected-owner pointer and the rotating token use distinct Keychain
/// records scoped to the trusted API, issuer, iPad client and installation.
@MainActor
protocol NativeOidcRecordStore {
    func read(_ scope: NativeInstallationVault.Scope) throws -> Data?
    func write(_ data: Data, to scope: NativeInstallationVault.Scope) throws
    func remove(_ scope: NativeInstallationVault.Scope) throws
}

extension NativeInstallationVault: NativeOidcRecordStore {}

@MainActor
final class NativeOidcResumeVault {
    enum Failure: Error, Equatable { case invalid, uncertainRotation }

    struct PendingRotation {
        let tokens: NativeVerifiedOidcTokens
        let deviceID: String
    }

    private struct Record: Codable {
        let version: Int
        let subject: String
        let deviceID: String
        var refreshToken: String?
        // Optional for records saved before account display was available.
        var account: StoredAccount?
    }

    private struct StoredAccount: Codable {
        let name: String
        let email: String?

        init(_ account: NativeIpadWorkspaceAccount) {
            name = account.name
            email = account.email
        }

        var presentation: NativeIpadWorkspaceAccount? { .init(name: name, verifiedEmail: email) }
    }

    private let origin: String
    private let issuer: URL
    private let clientID: String
    private let installation: String
    private let pointer: NativeInstallationVault.Scope
    private let store: any NativeOidcRecordStore

    init(origin: String, issuer: String, clientID: String, installation: String, store: any NativeOidcRecordStore) throws {
        self.origin = origin
        guard let issuerURL = URL(string: issuer) else { throw Failure.invalid }
        self.issuer = issuerURL
        self.clientID = clientID
        self.installation = installation
        self.pointer = try .init(origin: origin, issuer: issuer, clientID: clientID,
                                 owner: "selected-native-oidc-owner-v1", installation: installation)
        self.store = store
    }

    func saveVerified(_ tokens: NativeVerifiedOidcTokens, deviceID: String) throws {
        guard Self.validDeviceID(deviceID) else { throw Failure.invalid }
        try validate(tokens)
        let owner = tokens.identity.mdcUID
        let scope = try tokenScope(owner)
        let record = Record(version: 1, subject: tokens.identity.subject, deviceID: deviceID,
                            refreshToken: tokens.refreshToken, account: tokens.identity.workspaceAccount.map(StoredAccount.init))
        try store.write(JSONEncoder().encode(record), to: scope)
        do { try store.write(Data(owner.utf8), to: pointer) }
        catch {
            try? store.remove(scope)
            throw error
        }
    }

    /// Erase the previous rotating token from durable storage before sending
    /// it. If response/commit is lost, require interactive sign-in rather than
    /// replaying a token that might already have been replaced by the issuer.
    func beginRotation() throws -> PendingRotation? {
        guard let owner = try selectedOwner() else { return nil }
        let scope = try tokenScope(owner)
        guard let data = try store.read(scope), var record = try? JSONDecoder().decode(Record.self, from: data),
              record.version == 1, Self.validDeviceID(record.deviceID), owner == derivedOwner(record.subject) else { throw Failure.invalid }
        guard let refresh = record.refreshToken else { throw Failure.uncertainRotation }
        guard validRefresh(refresh) else { throw Failure.invalid }
        record.refreshToken = nil
        try store.write(JSONEncoder().encode(record), to: scope)
        let tokens = NativeVerifiedOidcTokens(identity: .init(issuer: issuer, subject: record.subject, mdcUID: owner,
                                                             workspaceAccount: record.account?.presentation),
                                             accessToken: "", refreshToken: refresh, expiresAt: .distantPast, clientID: clientID)
        return .init(tokens: tokens, deviceID: record.deviceID)
    }

    func finishRotation(_ tokens: NativeVerifiedOidcTokens, deviceID: String,
                        restoredAccount: NativeIpadWorkspaceAccount? = nil) throws {
        try validate(tokens)
        guard let owner = try selectedOwner(), owner == tokens.identity.mdcUID,
              let data = try store.read(tokenScope(owner)),
              var pending = try? JSONDecoder().decode(Record.self, from: data), pending.version == 1,
              pending.subject == tokens.identity.subject, pending.deviceID == deviceID, pending.refreshToken == nil else { throw Failure.invalid }
        pending.refreshToken = tokens.refreshToken
        if pending.account == nil { pending.account = restoredAccount.map(StoredAccount.init) }
        try store.write(JSONEncoder().encode(pending), to: tokenScope(owner))
    }

    func hasSelection() throws -> Bool { try selectedOwner() != nil }

    func clear() throws {
        let owner = try? selectedOwner()
        // Remove the activation pointer first. A failed secondary cleanup
        // cannot cause a future automatic login.
        try store.remove(pointer)
        if let owner { try store.remove(tokenScope(owner)) }
    }

    private func selectedOwner() throws -> String? {
        guard let data = try store.read(pointer) else { return nil }
        guard let owner = String(data: data, encoding: .utf8), owner.utf8.count == 43,
              owner.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 })
        else { throw Failure.invalid }
        return owner
    }

    private func tokenScope(_ owner: String) throws -> NativeInstallationVault.Scope {
        try .init(origin: origin, issuer: issuer.absoluteString, clientID: clientID,
                  owner: "oidc-owner-" + owner, installation: installation)
    }

    private func validate(_ tokens: NativeVerifiedOidcTokens) throws {
        guard tokens.clientID == clientID, tokens.identity.issuer.absoluteString == issuer.absoluteString,
              tokens.identity.mdcUID == derivedOwner(tokens.identity.subject), validRefresh(tokens.refreshToken) else {
            throw Failure.invalid
        }
    }

    private func derivedOwner(_ subject: String) -> String? {
        let prefix = "google-oauth2|"
        guard subject.hasPrefix(prefix), (prefix.utf8.count + 1...255).contains(subject.utf8.count),
              subject.utf8.allSatisfy({ (33...126).contains($0) }) else { return nil }
        let digest = Data(SHA256.hash(data: Data((issuer.absoluteString + "\0" + subject).utf8)))
        return digest.base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "+", with: "-")
    }

    private static func validDeviceID(_ value: String) -> Bool {
        UUID(uuidString: value)?.uuidString.lowercased() == value
    }

    private func validRefresh(_ value: String) -> Bool {
        (1...32_768).contains(value.utf8.count) && value.utf8.allSatisfy { (33...126).contains($0) }
    }
}
