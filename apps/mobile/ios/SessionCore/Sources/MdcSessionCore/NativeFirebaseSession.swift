import Foundation

/// A verified SDK claim projection for native consumers. Deliberately not Codable.
public struct FirebaseVerifiedGrant: Equatable, Sendable {
    public let uid: String
    public let mdcDeviceId: String

    public init(uid: String, mdcDeviceId: String) {
        self.uid = uid
        self.mdcDeviceId = mdcDeviceId
    }

    var isScoped: Bool {
        (1...128).contains(uid.utf8.count)
            && uid.utf8.allSatisfy {
                (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
            }
            && NativeFirebaseIdentifiers.uuid(mdcDeviceId)
    }
}

enum NativeFirebaseIdentifiers {
    static func uuid(_ value: String) -> Bool {
        value.utf8.count == 36 &&
            value.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
                        options: .regularExpression) != nil
    }
}

@MainActor
public protocol NativeFirebaseSessionSignIn: AnyObject {
    func signIn(customToken: String) async throws -> FirebaseVerifiedGrant
    func refreshGrant() async throws -> FirebaseVerifiedGrant
    func signOut() throws
}

/// Only the typed native MDC control-plane client may request this bearer.
@MainActor
public protocol NativeFirebaseDeviceAuthorization: AnyObject {
    func deviceAuthorizationBearer() async throws -> String
}

/// An App-only SDK boundary. Read claims from FirebaseAuth's IDTokenResult,
/// never from the input custom token, an unverified JWT or the renderer.
@MainActor
public protocol NativeFirebaseAuthDriver: AnyObject {
    func signIn(customToken: String) async throws -> String
    func signedGrant(forcingRefresh: Bool) async throws -> FirebaseVerifiedGrant
    func authorizationBearer(matching grant: FirebaseVerifiedGrant) async throws -> String
    func signOut() throws
}

@MainActor
public final class NativeFirebaseSession: NativeFirebaseSessionSignIn, NativeFirebaseDeviceAuthorization {
    public enum Failure: Error, Equatable { case busy, unavailable, invalidGrant, stale }

    private let driver: any NativeFirebaseAuthDriver
    private var operationInFlight = false
    private(set) var generation = UUID()
    private(set) var currentGrant: FirebaseVerifiedGrant?

    public init(driver: any NativeFirebaseAuthDriver) {
        self.driver = driver
    }

    public func signIn(customToken: String) async throws -> FirebaseVerifiedGrant {
        try Task.checkCancellation()
        guard !operationInFlight else { throw Failure.busy }
        let epoch = invalidate()
        operationInFlight = true
        defer { operationInFlight = false }
        do {
            // A persisted SDK user is not proof of an authorized native session.
            try driver.signOut()
            guard !customToken.isEmpty, customToken.utf8.count <= 32_768 else { throw Failure.invalidGrant }
            let authenticatedUID = try await driver.signIn(customToken: customToken)
            try check(epoch)
            let grant = try await driver.signedGrant(forcingRefresh: false)
            try check(epoch)
            guard grant.isScoped, grant.uid == authenticatedUID else { throw Failure.invalidGrant }
            currentGrant = grant
            return grant
        } catch {
            throw close(error, epoch: epoch)
        }
    }

    public func refreshGrant() async throws -> FirebaseVerifiedGrant {
        try Task.checkCancellation()
        guard !operationInFlight else { throw Failure.busy }
        guard let previous = currentGrant else { throw Failure.unavailable }
        let epoch = invalidate()
        operationInFlight = true
        defer { operationInFlight = false }
        do {
            let grant = try await driver.signedGrant(forcingRefresh: true)
            try check(epoch)
            guard grant == previous else { throw Failure.invalidGrant }
            currentGrant = grant
            return grant
        } catch {
            throw close(error, epoch: epoch)
        }
    }

    public func deviceAuthorizationBearer() async throws -> String {
        try Task.checkCancellation()
        guard !operationInFlight, let grant = currentGrant else { throw Failure.unavailable }
        let epoch = generation
        do {
            let bearer = try await driver.authorizationBearer(matching: grant)
            try check(epoch)
            guard !bearer.isEmpty, bearer.utf8.count <= 32_768,
                  bearer.utf8.allSatisfy({ (33...126).contains($0) }) else { throw Failure.invalidGrant }
            return bearer
        } catch {
            // A stale request must not sign out a subsequent SDK login. A
            // canceled bearer lookup has not changed the SDK's user.
            try check(epoch)
            throw close(error, epoch: epoch)
        }
    }

    public func signOut() throws {
        invalidate()
        do { try driver.signOut() }
        catch { throw Failure.unavailable }
    }

    @discardableResult
    private func invalidate() -> UUID {
        currentGrant = nil
        generation = UUID()
        return generation
    }

    private func check(_ epoch: UUID) throws {
        try Task.checkCancellation()
        guard epoch == generation else { throw Failure.stale }
    }

    private func close(_ error: Error, epoch: UUID) -> Error {
        let stale = generation != epoch
        invalidate()
        // The serialized sign-in/refresh still owns the SDK slot here. An
        // uncancellable SDK completion may have signed in after our first
        // sign-out; clear it again before allowing another attempt.
        try? driver.signOut()
        if Task.isCancelled || error is CancellationError { return CancellationError() }
        if stale { return Failure.stale }
        return error as? Failure ?? Failure.unavailable
    }
}
