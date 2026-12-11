import Foundation
import CoreFoundation
import FirebaseCore
import FirebaseAuth
import FirebaseFirestore
import MdcSessionCore

/// The installed app's explicitly pinned Firebase project only. This named app
/// is never configured by JavaScript, the hosted config, or a cached SDK user.
@MainActor
final class NativeFirebaseSDKAdapter: NativeFirebaseAuthDriver, NativeFirebaseDataDriver {
    private static let appName = "MdcNativeInstallation"
    private let auth: Auth
    private let firestore: Firestore
    private let projectID: String
    private var revision = UUID()

    private init(app: FirebaseApp, projectID: String) {
        auth = Auth.auth(app: app)
        let store = Firestore.firestore(app: app)
        let settings = store.settings
        settings.cacheSettings = MemoryCacheSettings()
        store.settings = settings
        firestore = store
        self.projectID = projectID
    }

    /// Missing or mismatched native configuration leaves the release unavailable.
    /// The caller retains one adapter for the lifetime of the app.
    static func makeFromBundledConfiguration() -> NativeFirebaseSDKAdapter? {
        let bundle = Bundle.main
        guard let projectID = bundle.object(forInfoDictionaryKey: "MdcNativeFirebaseProjectID") as? String,
              !projectID.isEmpty,
              let googleAppID = bundle.object(forInfoDictionaryKey: "MdcNativeFirebaseAppID") as? String,
              !googleAppID.isEmpty,
              let bundleID = bundle.bundleIdentifier,
              let resource = bundle.path(forResource: "MdcNativeFirebase-Info", ofType: "plist"),
              let options = FirebaseOptions(contentsOfFile: resource),
              options.projectID == projectID, options.googleAppID == googleAppID,
              options.bundleID == bundleID, let apiKey = options.apiKey, !apiKey.isEmpty,
              FirebaseApp.app(name: appName) == nil else { return nil }
        FirebaseApp.configure(name: appName, options: options)
        guard let app = FirebaseApp.app(name: appName) else { return nil }
        return NativeFirebaseSDKAdapter(app: app, projectID: projectID)
    }

    func signIn(customToken: String) async throws -> String {
        try await auth.signIn(withCustomToken: customToken).user.uid
    }

    func signedGrant(forcingRefresh: Bool) async throws -> FirebaseVerifiedGrant {
        try await verifiedCredential(forcingRefresh: forcingRefresh).grant
    }

    func authorizationBearer(matching grant: FirebaseVerifiedGrant) async throws -> String {
        let confirmed = try await verifiedCredential(forcingRefresh: false)
        guard confirmed.grant == grant else { throw NativeFirebaseSession.Failure.invalidGrant }
        return confirmed.token
    }

    func signOut() throws {
        revision = UUID()
        try auth.signOut()
    }

    func readContexts(scope: NativeFirebaseScope) async throws -> NativeFirebaseRead<NativeFirebaseContext> {
        try await authenticate(scope)
        try scope.requireCurrent()
        var query = contexts(scope).whereField("deleting", isEqualTo: false)
        if scope.mode == .own {
            query = query.whereField("originDeviceId", isEqualTo: scope.deviceID)
        }
        let snapshot = try await query.limit(to: NativeFirebaseDataSession.maximumRecords + 1).getDocuments(source: .server)
        return try confirmed(snapshot) { try context($0) }
    }

    func readContext(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseContext> {
        try await authenticate(scope)
        try scope.requireCurrent()
        let snapshot = try await contexts(scope).document(contextID).getDocument(source: .server)
        try requireServer(snapshot.metadata)
        return .init(records: snapshot.exists ? [try context(snapshot)] : [])
    }

    func readItems(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseItem> {
        try await authenticate(scope)
        try scope.requireCurrent()
        let snapshot = try await contexts(scope).document(contextID).collection("items")
            .whereField("deleting", isEqualTo: false)
            .limit(to: NativeFirebaseDataSession.maximumRecords + 1)
            .getDocuments(source: .server)
        return try confirmed(snapshot) { try item($0, contextID: contextID) }
    }

    private func verifiedCredential(forcingRefresh: Bool) async throws -> (grant: FirebaseVerifiedGrant, token: String) {
        try Task.checkCancellation()
        let current = revision
        guard let user = auth.currentUser else { throw NativeFirebaseSession.Failure.unavailable }
        let result = try await user.getIDTokenResult(forcingRefresh: forcingRefresh)
        try Task.checkCancellation()
        guard current == revision, auth.currentUser?.uid == user.uid,
              result.claims["sub"] as? String == user.uid,
              result.claims["aud"] as? String == projectID,
              result.claims["iss"] as? String == "https://securetoken.google.com/" + projectID,
              result.expirationDate > Date(),
              let deviceID = result.claims["mdcDeviceId"] as? String else {
            throw NativeFirebaseSession.Failure.invalidGrant
        }
        return (.init(uid: user.uid, mdcDeviceId: deviceID), result.token)
    }

    private func authenticate(_ scope: NativeFirebaseScope) async throws {
        let grant = try await signedGrant(forcingRefresh: false)
        guard grant.uid == scope.uid, grant.mdcDeviceId == scope.deviceID else {
            throw NativeFirebaseDataSession.Failure.invalidScope
        }
    }

    private func contexts(_ scope: NativeFirebaseScope) -> CollectionReference {
        firestore.collection("users").document(scope.uid).collection("contexts")
    }

    private func requireServer(_ metadata: SnapshotMetadata) throws {
        guard !metadata.isFromCache, !metadata.hasPendingWrites else {
            throw NativeFirebaseDataSession.Failure.unavailable
        }
    }

    private func confirmed<Record: Sendable>(
        _ snapshot: QuerySnapshot, map: (QueryDocumentSnapshot) throws -> Record
    ) throws -> NativeFirebaseRead<Record> {
        try requireServer(snapshot.metadata)
        guard snapshot.documents.count <= NativeFirebaseDataSession.maximumRecords else {
            throw NativeFirebaseDataSession.Failure.oversized
        }
        return .init(records: try snapshot.documents.map {
            try requireServer($0.metadata)
            return try map($0)
        })
    }

    private func context(_ document: DocumentSnapshot) throws -> NativeFirebaseContext {
        guard let fields = document.data(), bool(fields["deleting"]) == false,
              let title = fields["title"] as? String,
              let createdAt = millis(fields["createdAt"]), let updatedAt = millis(fields["updatedAt"]) else {
            throw NativeFirebaseDataSession.Failure.invalidRecord
        }
        let origin = fields["originDeviceId"] as? String
        let pin = millis(fields["pinnedAt"])
        let ready = bool(fields["ready"])
        guard fields["originDeviceId"] == nil || origin != nil,
              fields["pinnedAt"] == nil || fields["pinnedAt"] is NSNull || pin != nil,
              fields["ready"] == nil || ready != nil else {
            throw NativeFirebaseDataSession.Failure.invalidRecord
        }
        return .init(id: document.documentID, title: title, originDeviceID: origin,
                     createdAt: createdAt, updatedAt: updatedAt, pinnedAt: pin, ready: ready)
    }

    private func item(_ document: QueryDocumentSnapshot, contextID: String) throws -> NativeFirebaseItem {
        let fields = document.data()
        guard bool(fields["deleting"]) == false, let ready = bool(fields["ready"]),
              let createdAt = millis(fields["createdAt"]),
              let device = fields["device"] as? [String: Any],
              let deviceID = device["id"] as? String, let deviceName = device["name"] as? String,
              let payload = fields["content"] as? [String: Any],
              let kind = payload["kind"] as? String else {
            throw NativeFirebaseDataSession.Failure.invalidRecord
        }
        let content: NativeFirebaseItemContent
        switch kind {
        case "text", "code":
            guard Set(payload.keys) == ["kind", "text"], let text = payload["text"] as? String else {
                throw NativeFirebaseDataSession.Failure.invalidRecord
            }
            content = kind == "text" ? .text(text) : .code(text)
        case "attachment":
            guard Set(payload.keys) == ["kind", "name", "contentType", "size"],
                  let name = payload["name"] as? String, let type = payload["contentType"] as? String,
                  let size = payload["size"] as? NSNumber, CFGetTypeID(size) != CFBooleanGetTypeID(),
                  size.doubleValue > 0, size.doubleValue <= 104_857_600,
                  size.doubleValue.rounded(.towardZero) == size.doubleValue else {
                throw NativeFirebaseDataSession.Failure.invalidRecord
            }
            content = .attachment(name: name, contentType: type.lowercased(), size: size.intValue)
        default:
            throw NativeFirebaseDataSession.Failure.invalidRecord
        }
        return .init(id: document.documentID, contextID: contextID, deviceID: deviceID, deviceName: deviceName,
                     createdAt: createdAt, ready: ready, content: content)
    }

    private func millis(_ value: Any?) -> Int64? {
        guard let timestamp = value as? Timestamp else { return nil }
        let millis = timestamp.dateValue().timeIntervalSince1970 * 1_000
        guard millis.isFinite, millis >= 0, millis < Double(Int64.max) else { return nil }
        return Int64(millis.rounded(.towardZero))
    }

    private func bool(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }
}
