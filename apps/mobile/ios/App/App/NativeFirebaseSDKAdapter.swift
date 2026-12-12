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
    private let workspaceEnabled: Bool
    // Bound to the current authenticated read, including attachment revalidation.
    @TaskLocal static var before: String?
    private(set) var nextContext: String?
    private(set) var nextItem: String?
    private(set) var workspaceContextsLimited = false
    private(set) var workspaceItemsLimited = false
    private var revision = UUID()
    private var activeWrite: NativeFirebasePreparedWrite?
    private var workspaceWrite: NativeIpadCloudWriteLease?

    private init(app: FirebaseApp, projectID: String, workspaceEnabled: Bool) {
        auth = Auth.auth(app: app)
        let store = Firestore.firestore(app: app)
        let settings = store.settings
        settings.cacheSettings = MemoryCacheSettings()
        store.settings = settings
        firestore = store
        self.projectID = projectID
        self.workspaceEnabled = workspaceEnabled
    }

    /// Missing or mismatched native configuration leaves the release unavailable.
    /// The caller retains one adapter for the lifetime of the app.
    static func makeFromBundledConfiguration(workspaceEnabled: Bool = false) -> NativeFirebaseSDKAdapter? {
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
        return NativeFirebaseSDKAdapter(app: app, projectID: projectID, workspaceEnabled: workspaceEnabled)
    }

    // Retain a fixed diagnostic category only. Firebase errors and token
    // values must never reach WebKit, app diagnostics or console output.
    private(set) var grantDiagnostic: String?

    func signIn(customToken: String) async throws -> String {
        grantDiagnostic = "sign-in"
        do {
            let uid = try await auth.signIn(withCustomToken: customToken).user.uid
            grantDiagnostic = nil
            return uid
        } catch { classifyAuthError(error); throw error }
    }

    private func classifyAuthError(_ error: Error) {
        let ns = error as NSError
        guard ns.domain == "FIRAuthErrorDomain" else { return }
        switch AuthErrorCode(rawValue: ns.code) {
        case .keychainError: grantDiagnostic = "keychain"
        case .malformedJWT: grantDiagnostic = "malformed"
        case .networkError: grantDiagnostic = "network"
        case .invalidCustomToken, .customTokenMismatch: grantDiagnostic = "custom-token"
        case .appNotAuthorized, .invalidAPIKey: grantDiagnostic = "client"
        case .userTokenExpired, .invalidUserToken: grantDiagnostic = "expired"
        default: break
        }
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
        suspendWorkspaceWrites()
        try auth.signOut()
    }

    func readContexts(scope: NativeFirebaseScope) async throws -> NativeFirebaseRead<NativeFirebaseContext> {
        try await authenticate(scope)
        try scope.requireCurrent()
        var query = contexts(scope).whereField("deleting", isEqualTo: false)
        if scope.mode == .own {
            query = query.whereField("originDeviceId", isEqualTo: scope.deviceID)
        }
        let limit = NativeFirebaseDataSession.maximumRecords
        guard workspaceEnabled else {
            let snapshot = try await query.limit(to: limit + 1).getDocuments(source: .server)
            return try confirmed(snapshot) { try context($0) }
        }
        // A pinned preview is additive. The chronological cursor never skips
        // records to make room for pinned rows at the front of the first page.
        let pageSize = limit / 2
        var recent = query.order(by: "createdAt", descending: true)
        var pinned: [QueryDocumentSnapshot] = []
        if let before = Self.before {
            let anchor = try await contexts(scope).document(before).getDocument(source: .server)
            try scope.requireCurrent()
            try requireServer(anchor.metadata)
            guard anchor.exists else { throw NativeFirebaseDataSession.Failure.invalidRecord }
            recent = recent.start(afterDocument: anchor)
        } else {
            let pins = try await query.whereField("pinnedAt", isGreaterThan: Timestamp(seconds: 0, nanoseconds: 0))
                .order(by: "pinnedAt", descending: true).limit(to: pageSize / 2).getDocuments(source: .server)
            try scope.requireCurrent()
            try requireServer(pins.metadata)
            pinned = pins.documents
        }
        let latest = try await recent.limit(to: pageSize + 1).getDocuments(source: .server)
        try scope.requireCurrent()
        try requireServer(latest.metadata)
        let page = latest.documents.prefix(pageSize)
        var ids: Set<String> = []
        let matches = (pinned + page).filter { ids.insert($0.documentID).inserted }
        let records = try matches.map { document in
            try requireServer(document.metadata)
            return try context(document)
        }
        workspaceContextsLimited = latest.documents.count > pageSize
        nextContext = workspaceContextsLimited ? page.last?.documentID : nil
        return .init(records: records)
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
        let items = contexts(scope).document(contextID).collection("items").whereField("deleting", isEqualTo: false)
        let count = NativeFirebaseDataSession.maximumRecords
        guard workspaceEnabled else {
            let snapshot = try await items.limit(to: count + 1).getDocuments(source: .server)
            return try confirmed(snapshot) { try item($0, contextID: contextID) }
        }
        var query = items.order(by: "createdAt", descending: true)
        if let before = Self.before {
            let anchor = try await contexts(scope).document(contextID).collection("items").document(before).getDocument(source: .server)
            try scope.requireCurrent()
            try requireServer(anchor.metadata)
            guard anchor.exists else { throw NativeFirebaseDataSession.Failure.invalidRecord }
            query = query.start(afterDocument: anchor)
        }
        let pageSize = count / 2
        let snapshot = try await query.limit(to: pageSize + 1).getDocuments(source: .server)
        try scope.requireCurrent()
        try requireServer(snapshot.metadata)
        var bytes = 0
        var records: [NativeFirebaseItem] = []
        for document in snapshot.documents.prefix(pageSize) {
            try requireServer(document.metadata)
            let record = try item(document, contextID: contextID)
            switch record.content {
            case let .text(value), let .code(value): bytes += value.utf8.count
            case let .attachment(name, type, _): bytes += name.utf8.count + type.utf8.count
            }
            if case let .completed(text) = record.transcription { bytes += text.utf8.count }
            guard bytes <= NativeFirebaseDataSession.maximumProjectedItemBytes else { break }
            records.append(record)
        }
        workspaceItemsLimited = records.count != snapshot.documents.count
        nextItem = workspaceItemsLimited ? records.last?.id : nil
        return .init(records: records)
    }

    private func verifiedCredential(forcingRefresh: Bool) async throws -> (grant: FirebaseVerifiedGrant, token: String) {
        try Task.checkCancellation()
        let current = revision
        grantDiagnostic = "current-user"
        guard let user = auth.currentUser else { throw NativeFirebaseSession.Failure.unavailable }
        grantDiagnostic = "id-token"
        let result: AuthTokenResult
        do { result = try await user.getIDTokenResult(forcingRefresh: forcingRefresh) }
        catch { classifyAuthError(error); throw error }
        try Task.checkCancellation()
        func verify(_ condition: Bool, _ label: String) throws {
            guard condition else {
                grantDiagnostic = label
                throw NativeFirebaseSession.Failure.invalidGrant
            }
        }
        try verify(current == revision && auth.currentUser?.uid == user.uid, "session-changed")
        try verify(result.claims["sub"] as? String == user.uid, "subject")
        try verify(result.claims["aud"] as? String == projectID, "audience")
        try verify(result.claims["iss"] as? String == "https://securetoken.google.com/" + projectID, "issuer")
        try verify(result.expirationDate > Date(), "expired")
        grantDiagnostic = "device-claim"
        guard let deviceID = result.claims["mdcDeviceId"] as? String else {
            throw NativeFirebaseSession.Failure.invalidGrant
        }
        grantDiagnostic = nil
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
        let voiceNote: Bool
        if case let .attachment(_, type, _) = content { voiceNote = bool(fields["voiceNote"]) == true && type.hasPrefix("audio/") }
        else { voiceNote = false }
        let duration = voiceNote ? (fields["durationMs"] as? NSNumber)?.intValue : nil
        let transcription: NativeFirebaseVoiceTranscription?
        switch (voiceNote ? fields["transcription"] as? [String: Any] : nil)?["state"] as? String {
        case "queued": transcription = .queued
        case "processing": transcription = .processing
        case "completed":
            if let body = (fields["transcription"] as? [String: Any])?["text"] as? String,
               !body.isEmpty, body.utf8.count <= 262_144 { transcription = .completed(body) }
            else { transcription = nil }
        case "failed": transcription = .failed(retryable: bool((fields["transcription"] as? [String: Any])?["retryable"]) == true)
        default: transcription = nil
        }
        return .init(id: document.documentID, contextID: contextID, deviceID: deviceID, deviceName: deviceName,
                     createdAt: createdAt, ready: ready, content: content, voiceNote: voiceNote,
                     durationMS: duration.flatMap { (1...7_200_000).contains($0) ? $0 : nil }, transcription: transcription)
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

private final class NativeIpadCloudWriteLease: @unchecked Sendable {
    private let lock = NSLock()
    private var revoked = false

    func close() {
        lock.lock()
        revoked = true
        lock.unlock()
    }

    func check() throws {
        lock.lock()
        defer { lock.unlock() }
        guard !revoked else { throw CancellationError() }
    }
}

extension NativeFirebaseSDKAdapter {
    func suspendWorkspaceWrites() { workspaceWrite?.close() }

    /// The local SQLite row is the only outbox. SDK mutations use online
    /// transactions and exact document IDs so a lost completion is observable.
    func publishWorkspace(
        _ job: NativeIpadWorkspaceJob,
        authority: NativeIpadWorkspaceAuthority,
        fileURL: URL?
    ) async throws {
        let c = job.contextID
        switch job.command {
        case let .send(i, title, text, code, new):
            _ = try await workspaceItem(c, i, title: title, content: code ? .code(text) : .text(text),
                                        createsContext: new, authority: authority)
        case let .importFile(i, title, file, new):
            guard let fileURL else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
            let ready = try await workspaceItem(c, i, title: title,
                content: .attachment(name: file.name, contentType: file.contentType, size: file.size),
                createsContext: new, authority: authority)
            if ready { return }
            do { _ = try await authority.call(.complete(c, i)); return }
            catch NativeIpadWorkspaceAuthority.Failure.missing {}
            do { _ = try await authority.call(.upload(c, i, fileURL)) }
            catch {
                do { _ = try await authority.call(.complete(c, i)); return }
                catch { throw error }
            }
            _ = try await authority.call(.complete(c, i))
        case let .voice(i, title, _, duration, new):
            guard let fileURL else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
            let response = try await authority.call(.voice(c, i, fileURL, newContext: new, durationMS: duration))
            struct Receipt: Decodable { let contextId: String; let itemId: String }
            let receipt = try JSONDecoder().decode(Receipt.self, from: response)
            guard receipt.contextId == c, receipt.itemId == i else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
            if new, title != "New context", title != "Voice note" {
                try await workspaceContextMutation(c, authority: authority) { data in
                    guard data["firstItemId"] as? String == i, data["titleState"] as? String != "manual" else { return nil }
                    return ["title": title, "titleState": "manual", "updatedAt": FieldValue.serverTimestamp()]
                }
            }
        case let .rename(expected, title):
            try await workspaceContextMutation(c, authority: authority) { data in
                guard let current = data["title"] as? String else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
                if current == title, data["titleState"] as? String == "manual" { return nil }
                guard current == expected else { throw NativeFirebaseWriteSession.Failure.conflict }
                return ["title": title, "titleState": "manual", "updatedAt": FieldValue.serverTimestamp()]
            }
        case let .pin(pinned):
            try await workspaceContextMutation(c, authority: authority) { data in
                guard (data["pinnedAt"] is Timestamp) != pinned else { return nil }
                return ["pinnedAt": pinned ? FieldValue.serverTimestamp() as Any : NSNull()]
            }
        case .deleteChat: _ = try await authority.call(.deleteContext(c))
        case let .deleteItem(i): _ = try await authority.call(.deleteItem(c, i))
        }
    }

    private func workspaceItem(
        _ contextID: String, _ id: String, title: String, content: NativeFirebaseItemContent,
        createsContext: Bool, authority: NativeIpadWorkspaceAuthority
    ) async throws -> Bool {
        let parent = writeContexts(uid: authority.uid).document(contextID)
        var query = writeContexts(uid: authority.uid).whereField("deleting", isEqualTo: false)
            .whereField(FieldPath.documentID(), isEqualTo: contextID)
        if authority.device.mode == .own {
            query = query.whereField("originDeviceId", isEqualTo: authority.device.id)
        }
        try authority.requireCurrent()
        let parents = try await query.limit(to: 1).getDocuments(source: .server)
        try authority.requireCurrent()
        try requireServer(parents.metadata)
        let item = parent.collection("items").document(id)
        if let observed = parents.documents.first {
            let origin = observed.data()["originDeviceId"] as? String
            if createsContext, origin != authority.device.id { throw NativeFirebaseWriteSession.Failure.conflict }
            let matches = try await parent.collection("items").whereField("deleting", isEqualTo: false)
                .whereField(FieldPath.documentID(), isEqualTo: id).limit(to: 1).getDocuments(source: .server)
            try authority.requireCurrent()
            try requireServer(matches.metadata)
            if let existing = matches.documents.first {
                let record = try self.item(existing, contextID: contextID)
                guard record.deviceID == authority.device.id, record.content == content else {
                    throw NativeFirebaseWriteSession.Failure.conflict
                }
                return record.ready
            }
        } else if !createsContext {
            throw NativeIpadWorkspaceAuthority.Failure.missing
        }

        let create = parents.documents.isEmpty
        let ready: Bool
        let payload: [String: Any]
        switch content {
        case let .text(text): payload = ["kind": "text", "text": text]; ready = true
        case let .code(text): payload = ["kind": "code", "text": text]; ready = true
        case let .attachment(name, type, size):
            payload = ["kind": "attachment", "name": name, "contentType": type, "size": size]; ready = false
        }
        let device = authority.device
        try await workspaceTransaction(authority) { transaction, lease in
            if !create {
                let context = try Self.writeParent(transaction.getDocument(parent))
                try Self.requireWorkspaceParent(context, device)
            }
            try lease.check()
            let now = FieldValue.serverTimestamp()
            if create {
                transaction.setData([
                    "title": title, "createdAt": now, "updatedAt": now, "deleting": false, "originDeviceId": device.id,
                    "firstItemId": id, "ready": ready, "titleState": "pending",
                ], forDocument: parent)
            } else {
                transaction.updateData(["updatedAt": now], forDocument: parent)
            }
            transaction.setData(["content": payload, "device": ["id": device.id, "name": device.name],
                                 "createdAt": now, "ready": ready, "deleting": false], forDocument: item)
        }
        return ready
    }

    private func workspaceContextMutation(
        _ id: String, authority: NativeIpadWorkspaceAuthority,
        fields: @escaping @Sendable ([String: Any]) throws -> [String: Any]?
    ) async throws {
        let reference = writeContexts(uid: authority.uid).document(id)
        let device = authority.device
        try await workspaceTransaction(authority) { transaction, lease in
            let snapshot = try transaction.getDocument(reference)
            try Self.requireWorkspaceParent(Self.writeParent(snapshot), device)
            guard let data = snapshot.data(), let updates = try fields(data) else { return }
            try lease.check()
            transaction.updateData(updates, forDocument: reference)
        }
    }

    private nonisolated static func requireWorkspaceParent(_ parent: NativeFirebaseWriteParent, _ device: InstallationDevice) throws {
        guard !parent.deleting, device.mode == .all || parent.originDeviceID == device.id else {
            throw NativeIpadWorkspaceAuthority.Failure.unauthorized
        }
    }

    private func workspaceTransaction(
        _ authority: NativeIpadWorkspaceAuthority,
        write: @escaping @Sendable (Transaction, NativeIpadCloudWriteLease) throws -> Void
    ) async throws {
        let grant = try await signedGrant(forcingRefresh: false)
        try authority.requireCurrent()
        guard grant.uid == authority.uid, grant.mdcDeviceId == authority.device.id, workspaceWrite == nil else {
            throw NativeIpadWorkspaceAuthority.Failure.unauthorized
        }
        let lease = NativeIpadCloudWriteLease()
        workspaceWrite = lease
        defer { lease.close(); workspaceWrite = nil }
        let options = TransactionOptions()
        options.maxAttempts = 1
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Void, any Error>) in
                firestore.runTransaction(with: options, block: { transaction, pointer in
                    do { try lease.check(); try write(transaction, lease) }
                    catch { pointer?.pointee = error as NSError }
                    return nil
                }, completion: { _, error in
                    if let error { reply.resume(throwing: error) }
                    else { reply.resume() }
                })
            }
        } onCancel: { lease.close() }
        try authority.requireCurrent()
    }
}
