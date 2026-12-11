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
    private var activeWrite: NativeFirebasePreparedWrite?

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
        activeWrite?.revokeTransaction()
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

extension NativeFirebaseSDKAdapter: NativeIpadLiveDriver {
    func validateParent(scope: NativeIpadLiveScope, view: NativeIpadLiveView) async throws {
        try scope.requireCurrent()
        guard case let .items(contextID) = view else { return }
        guard UUID(uuidString: contextID)?.uuidString.lowercased() == contextID else {
            throw NativeFirebaseDataSession.Failure.invalidScope
        }
        let parent = firestore.collection("users").document(scope.uid).collection("contexts")
            .document(contextID)
        let snapshot = try await parent.getDocument(source: .server)
        try scope.requireCurrent()
        try requireServer(snapshot.metadata)
        guard snapshot.exists else { throw NativeFirebaseDataSession.Failure.invalidScope }
        let record = try context(snapshot)
        guard record.id == contextID, scope.mode != .own || record.originDeviceID == scope.deviceID else {
            throw NativeFirebaseDataSession.Failure.invalidScope
        }
    }

    func listen(
        scope: NativeIpadLiveScope, view: NativeIpadLiveView,
        emit: @escaping @MainActor @Sendable (NativeIpadLiveSignal) -> Void
    ) async throws -> NativeIpadLiveRegistration {
        try scope.requireCurrent()
        let contexts = firestore.collection("users").document(scope.uid).collection("contexts")
        let filtered: Query
        switch view {
        case .contexts:
            let active = contexts.whereField("deleting", isEqualTo: false)
            filtered = scope.mode == .own ? active.whereField("originDeviceId", isEqualTo: scope.deviceID) : active
        case let .items(contextID):
            guard UUID(uuidString: contextID)?.uuidString.lowercased() == contextID else {
                throw NativeFirebaseDataSession.Failure.invalidScope
            }
            filtered = contexts.document(contextID).collection("items").whereField("deleting", isEqualTo: false)
        }
        let maximum = NativeFirebaseDataSession.maximumRecords
        let callback: @Sendable (QuerySnapshot?, (any Error)?) -> Void = { snapshot, error in
                // Do not decode, buffer, or hand document data to WebKit.
                let event: NativeIpadLiveSignal
                if error != nil || snapshot == nil {
                    event = .unavailable
                } else if let snapshot {
                    let cache = snapshot.metadata.isFromCache || snapshot.documents.contains { $0.metadata.isFromCache }
                    let pending = snapshot.metadata.hasPendingWrites || snapshot.documents.contains { $0.metadata.hasPendingWrites }
                    event = !cache && !pending && snapshot.documents.count > maximum
                        ? .unavailable : .snapshot(fromCache: cache, hasPendingWrites: pending)
                } else { event = .unavailable }
                Task { @MainActor in
                    do { try scope.requireCurrent(); emit(event) }
                    catch { emit(.unavailable) }
                }
        }
        let registration = filtered.limit(to: maximum + 1)
            .addSnapshotListener(includeMetadataChanges: true, listener: callback)
        let cancellation = FirebaseLiveRegistrationBox(registration)
        return NativeIpadLiveRegistration { cancellation.remove() }
    }
}

@MainActor
private final class FirebaseLiveRegistrationBox {
    private let registration: any ListenerRegistration
    init(_ registration: any ListenerRegistration) { self.registration = registration }
    func remove() { registration.remove() }
}

extension NativeFirebaseSDKAdapter: NativeFirebaseWriteDriver {
    func observe(_ request: NativeFirebasePreparedWrite) async throws -> NativeFirebaseWriteObservation {
        try await observePending(request.probe)
    }

    func observePending(_ request: NativeFirebaseWriteProbe) async throws -> NativeFirebaseWriteObservation {
        try await authenticateWrite(request)
        try request.requireCurrent()
        let contexts = writeContexts(uid: request.uid)
        var query = contexts.whereField("deleting", isEqualTo: false)
            .whereField(FieldPath.documentID(), isEqualTo: request.contextID)
        if request.mode == .own {
            query = query.whereField("originDeviceId", isEqualTo: request.deviceID)
        }
        let parents = try await query.limit(to: 2).getDocuments(source: .server)
        try request.requireCurrent()
        try requireServer(parents.metadata)
        guard parents.documents.count <= 1 else { throw NativeFirebaseWriteSession.Failure.unavailable }
        guard let parentDocument = parents.documents.first else { return .init() }
        let parent = try Self.writeParent(parentDocument)
        guard let itemID = request.itemID else { return .init(parent: parent) }
        guard parent.id == request.contextID,
              request.mode != .own || parent.originDeviceID == request.deviceID else {
            throw NativeFirebaseWriteSession.Failure.denied
        }
        try request.requireCurrent()
        let items = try await parentDocument.reference.collection("items")
            .whereField("deleting", isEqualTo: false)
            .whereField(FieldPath.documentID(), isEqualTo: itemID)
            .limit(to: 2).getDocuments(source: .server)
        try request.requireCurrent()
        try requireServer(items.metadata)
        guard items.documents.count <= 1 else { throw NativeFirebaseWriteSession.Failure.unavailable }
        let observedItem: NativeFirebaseItem?
        if let document = items.documents.first {
            try requireServer(document.metadata)
            observedItem = try item(document, contextID: request.contextID)
        } else {
            observedItem = nil
        }
        return .init(parent: parent, item: observedItem)
    }

    func commit(_ request: NativeFirebasePreparedWrite) async throws {
        try await authenticateWrite(request.probe)
        try request.requireCurrent()
        guard activeWrite == nil else { throw NativeFirebaseWriteSession.Failure.busy }
        activeWrite = request
        defer { activeWrite = nil }

        let parent = writeContexts(uid: request.uid).document(request.command.contextID)
        let item = request.command.itemID.map { parent.collection("items").document($0) }
        let options = TransactionOptions()
        options.maxAttempts = 1

        // This is an online transaction, never a Firestore write batch or
        // offline queued mutation. The callback receives no app actor state.
        try await withCheckedThrowingContinuation { (completion: CheckedContinuation<Void, Error>) in
            firestore.runTransaction(with: options, block: { transaction, errorPointer in
                do {
                    try request.claimTransaction()
                    switch request.command {
                    case let .createText(_, itemID, title, text, manualTitle):
                        guard let item else { throw NativeFirebaseWriteSession.Failure.invalidInput }
                        // A missing direct parent get is denied by the existing
                        // rules. The scoped server query was the preflight; the
                        // rules make a collision (including a tombstone) fail
                        // the whole atomic context + immutable item transaction.
                        try request.authorizeMutation()
                        let now = FieldValue.serverTimestamp()
                        transaction.setData([
                            "title": title, "createdAt": now, "updatedAt": now, "deleting": false,
                            "originDeviceId": request.deviceID, "firstItemId": itemID,
                            "ready": true, "titleState": manualTitle ? "manual" : "pending",
                        ], forDocument: parent)
                        transaction.setData(Self.textItem(request, text: text), forDocument: item)
                    case let .replyText(_, _, text):
                        guard let item else { throw NativeFirebaseWriteSession.Failure.invalidInput }
                        let current = try transaction.getDocument(parent)
                        try request.validateExistingParent(Self.writeParent(current))
                        try request.authorizeMutation()
                        transaction.setData(Self.textItem(request, text: text), forDocument: item)
                        transaction.updateData(["updatedAt": FieldValue.serverTimestamp()], forDocument: parent)
                    case let .rename(_, _, title):
                        let current = try transaction.getDocument(parent)
                        try request.validateExistingParent(Self.writeParent(current))
                        try request.authorizeMutation()
                        transaction.updateData([
                            "title": title, "titleState": "manual", "updatedAt": FieldValue.serverTimestamp(),
                        ], forDocument: parent)
                    }
                } catch {
                    errorPointer?.pointee = error as NSError
                }
                return nil
            }, completion: { _, error in
                if let error { completion.resume(throwing: error) }
                else { completion.resume() }
            })
        }
    }

    private func authenticateWrite(_ request: NativeFirebaseWriteProbe) async throws {
        try request.requireCurrent()
        let grant = try await signedGrant(forcingRefresh: false)
        try request.requireCurrent()
        guard grant.uid == request.uid, grant.mdcDeviceId == request.deviceID else {
            throw NativeFirebaseWriteSession.Failure.authorityRevoked
        }
    }

    private func writeContexts(uid: String) -> CollectionReference {
        firestore.collection("users").document(uid).collection("contexts")
    }

    private nonisolated static func textItem(_ request: NativeFirebasePreparedWrite, text: String) -> [String: Any] {
        [
            "content": ["kind": "text", "text": text],
            "device": ["id": request.deviceID, "name": request.itemDeviceName],
            "createdAt": FieldValue.serverTimestamp(), "ready": true, "deleting": false,
        ]
    }

    private nonisolated static func writeParent(_ snapshot: DocumentSnapshot) throws -> NativeFirebaseWriteParent {
        guard !snapshot.metadata.isFromCache, !snapshot.metadata.hasPendingWrites,
              let fields = snapshot.data(), let deleting = writeBool(fields["deleting"]),
              let title = fields["title"] as? String else {
            throw NativeFirebaseWriteSession.Failure.unavailable
        }
        let origin = fields["originDeviceId"] as? String
        let first = fields["firstItemId"] as? String
        let state = fields["titleState"] as? String
        let ready = writeBool(fields["ready"])
        guard fields["originDeviceId"] == nil || origin != nil,
              fields["firstItemId"] == nil || first != nil,
              fields["titleState"] == nil || state != nil,
              fields["ready"] == nil || ready != nil else { throw NativeFirebaseWriteSession.Failure.unavailable }
        return .init(id: snapshot.documentID, title: title, originDeviceID: origin,
                     firstItemID: first, titleState: state, ready: ready, deleting: deleting)
    }

    private nonisolated static func writeBool(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }
}
