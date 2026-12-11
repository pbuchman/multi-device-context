import Foundation
import Security
import XCTest
@testable import MdcSessionCore

final class NativeInstallationVaultTests: XCTestCase {
    func testOwnerAndClientAndIssuerEachFenceLookup() throws {
        let baseline = try NativeInstallationVault.Scope(origin: "https://mdc.example.com", issuer: "https://id.example.com/", clientID: "iosA", owner: "ownerA", installation: "installA")
        let origin = try NativeInstallationVault.Scope(origin: "https://other.example.com", issuer: "https://id.example.com/", clientID: "iosA", owner: "ownerA", installation: "installA")
        let client = try NativeInstallationVault.Scope(origin: "https://mdc.example.com", issuer: "https://id.example.com/", clientID: "iosB", owner: "ownerA", installation: "installA")
        let owner = try NativeInstallationVault.Scope(origin: "https://mdc.example.com", issuer: "https://id.example.com/", clientID: "iosA", owner: "ownerB", installation: "installA")
        let installation = try NativeInstallationVault.Scope(origin: "https://mdc.example.com", issuer: "https://id.example.com/", clientID: "iosA", owner: "ownerA", installation: "installB")
        let issuer = try NativeInstallationVault.Scope(origin: "https://mdc.example.com", issuer: "https://other-id.example.com/", clientID: "iosA", owner: "ownerA", installation: "installA")
        XCTAssertEqual(Set([baseline, origin, issuer, client, owner, installation].map(\.key)).count, 6)
        XCTAssertFalse(baseline.key.contains("ownerA"))
        XCTAssertThrowsError(try NativeInstallationVault.Scope(origin: "https://mdc.example.com/private", issuer: "https://id.example.com/", clientID: "iosA", owner: "ownerA", installation: "installA"))
    }

    func testKeychainAttributesDisableSyncAndMigrationWithoutRawOwner() throws {
        let scope = try NativeInstallationVault.Scope(origin: "https://mdc.example.com", issuer: "https://id.example.com/", clientID: "iosA", owner: "ownerA", installation: "installA")
        let query = NativeInstallationVault.query(scope)
        XCTAssertEqual(query[kSecAttrSynchronizable as String] as? Bool, false)
        XCTAssertEqual(NativeInstallationVault.storageAttributes[kSecAttrAccessible as String] as? String, kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String)
        XCTAssertEqual(query[kSecAttrAccount as String] as? String, scope.key)
        XCTAssertNil(query[kSecAttrAccessGroup as String])
    }
}
