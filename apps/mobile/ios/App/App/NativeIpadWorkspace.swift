import AVFoundation
import CoreFoundation
import Foundation
import MdcSessionCore
import Network
import UIKit
import UniformTypeIdentifiers
import WebKit

@MainActor
final class NativeIpadWorkspace: NSObject {
    private let coordinator: NativeIpadSessionCoordinator
    private let sdk: NativeFirebaseSDKAdapter
    private var store: NativeIpadWorkspaceStore?
    private let network = NWPathMonitor()
    private var connected = false
    private var rendererReady = false
    private var synced = false
    private var documentEpoch = UUID()
    private var contexts: [NativeFirebaseContext] = []
    private var contextsScope: String?
    private var openedContext: NativeFirebaseContext?
    private var localPlayer: AVAudioPlayer?
    private var listeningAlert: UIAlertController?
    private var sendRecording: UUID?
    private var playRecording: UUID?
    private var previousContexts: [NativeFirebaseContext] = []
    private var currentTimelineCursor: [String: String] = [:]
    private var contextsLimited = false
    private var limitedTimelines: Set<String> = []
    private var lastDevice: InstallationDevice?
    private var timeline: [String: [NativeFirebaseItem]] = [:]
    private var queueTask: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?
    private var voiceTask: Task<Void, Never>?
    private var inFlightJob: String?
    private var lifecycleEpoch = UUID()
    private var imports: [UUID: (NativeIpadWorkspaceFile, NativeIpadWorkspaceScope)] = [:]
    private var picker: WorkspacePresentation?
    private var sharing: NativeIpadSharePresenter?
    private weak var webView: WKWebView?
    var phaseText: String {
        coordinator.phase == .ready && coordinator.workspaceAccount == nil ? "signedOut" : coordinator.phase.rawValue
    }
    private var deliveredCount = 0
    private var queuedCount = 0
    private var draftCount = 0
    private var voiceTarget: VoiceTarget?
    private var capture: NativeIpadVoiceCapture?
    private var recorder: NativeIpadAVFoundationVoice?
    private var voiceFailure: String?
    private var voiceSaving = false
    private var voiceRecovery: NativeIpadVoiceRecovery?
    private var voiceRecoveryTask: Task<Void, Never>?
    private var voiceRecoveryAttempt: UUID?
    private var inspectedVoiceRecoveryEpoch: UUID?
    private weak var voiceRecoveryAlert: UIAlertController?


    private struct VoiceTarget {
        let scope: NativeIpadWorkspaceScope
        let contextID: String
        let itemID: String
        let title: String
        let createsContext: Bool
        let captureScope: NativeIpadVoiceScope
        let createdAt = Int64(Date().timeIntervalSince1970 * 1000)
    }

    private var foreground: Bool {
        guard let webView else { return false }
        return webView.window?.windowScene?.activationState == .foregroundActive && MdcBundledDocument.allows(webView.url)
    }

    init(coordinator: NativeIpadSessionCoordinator, sdk: NativeFirebaseSDKAdapter) {
        self.coordinator = coordinator
        self.sdk = sdk
        self.store = try? NativeIpadWorkspaceStore()
        super.init()
        network.pathUpdateHandler = { [weak self] path in
            let connected = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.connected = connected
                self.flushIfPossible()
                self.updateStatus()
            }
        }
        network.start(queue: DispatchQueue(label: "mdc-ipad-workspace-network"))
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(didBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(didBecomeActive), name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil)
        updateStatus()
    }

    deinit { network.cancel() }

    func suspend() {
        stopListening()
        lifecycleEpoch = UUID()
        retryTask?.cancel()
        sdk.suspendWorkspaceWrites()
        updateStatus()
    }

    func enteredBackground() {
        capture?.enteredBackground()
        closeVoiceRecoveryReview()
        updateStatus()
    }

    func resumeSession(force: Bool = false) async {
        if voiceTarget == nil { await coordinator.resumeIfNeeded(force: force) }
        sessionDidChange()
    }

    func documentDidChange() {
        rendererReady = false
        documentEpoch = UUID()
        queueTask?.cancel()
        closeVoiceRecoveryReview()
        suspend()
        resetPresentation()
        updateStatus()
    }

    func sessionDidChange() {
        if coordinator.phase == .signedOut {
            synced = false
            queueTask?.cancel()
            contexts = []
            timeline = [:]
            contextsLimited = false
            limitedTimelines.removeAll()
            openedContext = nil
            previousContexts.removeAll()
            currentTimelineCursor.removeAll()
            contextsScope = nil
            lastDevice = nil
            capture?.invalidate()
            closeVoiceRecoveryReview()
            voiceTarget = nil
            voiceFailure = nil
            resetPresentation()
        }
        updateStatus()
    }

    @objc private func didBecomeActive() {
        guard foreground, UIApplication.shared.isProtectedDataAvailable else { return }
        store = store ?? (try? NativeIpadWorkspaceStore())
        capture?.enteredForeground()
        if voiceTarget == nil {
            offerVoiceRecovery()
            flushIfPossible()
        } else {
            watchVoice()
        }
        updateStatus()
    }

    private func resetPresentation() {
        picker?.cancel()
        picker = nil
        for (file, _) in imports.values { try? store?.discard(file) }
        imports.removeAll()
    }

    func handle(_ action: String, request: [String: Any], webView: WKWebView) async throws -> [String: Any] {
        self.webView = webView
        guard foreground else { throw NativeIpadWorkspaceAuthority.Failure.unauthorized }
        let epoch = lifecycleEpoch
        let document = documentEpoch
        let owner = coordinator.workspaceOwnerFingerprint
        if action != "uiReady" && action != "snapshot" && coordinator.workspaceAccount == nil {
            if action == "items" { return ["protocolVersion": 1, "items": [], "sessionChanged": true] }
            throw NativeIpadWorkspaceAuthority.Failure.unauthorized
        }
        alignProjections()
        let result = try await perform(action, request)
        let systemPresentationMayDeactivate = action == "prepareImport" || action == "openAccess" ||
            (action == "voice" && (request["kind"] as? String) == "start")
        guard documentEpoch == document, (systemPresentationMayDeactivate || lifecycleEpoch == epoch),
              MdcBundledDocument.allows(webView.url) else {
            throw CancellationError()
        }
        if action != "uiReady" && action != "snapshot" &&
            (owner != coordinator.workspaceOwnerFingerprint || coordinator.workspaceAccount == nil) {
            if action == "items" { return ["protocolVersion": 1, "items": [], "sessionChanged": true] }
            throw CancellationError()
        }
        updateStatus()
        offerVoiceRecovery()
        return result.merging(["protocolVersion": 1]) { old, _ in old }
    }

    private func perform(_ action: String, _ request: [String: Any]) async throws -> [String: Any] {
        switch action {
        case "uiReady":
            rendererReady = true
            return [:]
        case "snapshot":
            let before = try optionalID(request["before"])
            return try await NativeFirebaseSDKAdapter.$before.withValue(before) { try await snapshot() }
        case "items":
            let before = try optionalID(request["before"])
            return try await NativeFirebaseSDKAdapter.$before.withValue(before) { try await items(id(request["contextId"])) }
        case "diagnostics":
            refreshCounts()
            var summary: [String: Any] = ["build": Self.build, "pendingCount": queuedCount, "draftCount": draftCount,
                    "synced": synced, "writesEnabled": coordinator.workspaceScope != nil && store != nil]
            summary["version"] = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
            summary["expires"] = Self.profileExpiry
            return summary
        case "openAccess":
            _ = await UIApplication.shared.open(coordinator.workspaceAccessURL)
            return [:]
        case "attachment":
            let before = try currentTimelineCursor[id(request["contextId"])]
            return try await NativeFirebaseSDKAdapter.$before.withValue(before) { try await attachment(request) }
        case "copyText":
            guard coordinator.workspaceInstallation != nil else { throw NativeIpadWorkspaceAuthority.Failure.unauthorized }
            UIPasteboard.general.string = try string(request["text"], maxBytes: 262_144)
            return [:]
        default:
            break
        }

        guard let scope = coordinator.workspaceScope, let store else { throw NativeIpadWorkspaceAuthority.Failure.unauthorized }
        switch action {
        case "draft":
            let contextID = try optionalID(request["contextId"])
            try validateDraftContext(contextID, scope: scope)
            let draft = try store.draft(scope: scope.partition, contextID: contextID)
            if let draft { return ["draft": ["text": draft.text, "code": draft.code]] }
            return [:]
        case "saveDraft":
            let contextID = try optionalID(request["contextId"])
            try validateDraftContext(contextID, scope: scope)
            let draft = try NativeIpadWorkspaceDraft(text: string(request["text"], maxBytes: 262_144), code: flag(request["code"]))
            try store.saveDraft(scope: scope.partition, contextID: contextID, value: draft)
            return [:]
        case "write":
            return try write(request, scope: scope, store: store)
        case "prepareImport":
            return try await prepareImport(request, scope: scope, store: store)
        case "discardImport":
            let handle = try uuid(request["handle"])
            if let imported = imports[handle], imported.1.epoch == scope.epoch {
                imports.removeValue(forKey: handle)
                try store.discard(imported.0)
            }
            return [:]
        case "sendImport":
            let handle = try uuid(request["handle"])
            guard let imported = imports[handle], imported.1.epoch == scope.epoch else {
                throw NativeIpadWorkspaceAuthority.Failure.invalid
            }
            let job = try NativeIpadWorkspaceJob(contextID: id(request["contextId"]), command: .importFile(
                itemID: id(request["itemId"]), title: title(request["title"]), file: imported.0,
                createsContext: flag(request["createsContext"])))
            try store.enqueue(scope: scope.partition, job: job)
            imports.removeValue(forKey: handle)
            flushIfPossible()
            return queued(job)
        case "readClipboard":
            guard let text = UIPasteboard.general.string, text.utf8.count <= 262_144 else { return [:] }
            return ["text": text]
        case "voice":
            return try await voice(request, scope: scope, store: store)
        case "renameDevice":
            let name = try string(request["name"], maxBytes: 320).trimmingCharacters(in: .whitespacesAndNewlines)
            guard (1...80).contains(name.utf16.count) else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
            let data = try await call(.renameDevice(json(["name": name])), scope: scope)
            if let device = try? JSONDecoder().decode(InstallationDevice.self, from: data) {
                lastDevice = device
                return ["device": Self.device(device)]
            }
            throw NativeIpadWorkspaceAuthority.Failure.invalid
        case "getDictionary":
            let data = try await call(.getDictionary, scope: scope)
            return ["dictionary": try dictionary(data)]
        case "putDictionary":
            guard let value = request["dictionary"] as? [String: Any] else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
            let data = try await call(.putDictionary(json(value, maximumBytes: 700 * 1024)), scope: scope)
            return ["dictionary": try dictionary(data)]
        case "getSettings":
            return try await settings(.getSettings, scope: scope)
        case "putSettings":
            return try await settings(.putSettings(json(["aiTitlesEnabled": flag(request["aiTitlesEnabled"])])), scope: scope)
        default:
            throw NativeIpadWorkspaceAuthority.Failure.invalid
        }
    }

    private var closedSnapshot: [String: Any] {
        ["phase": "signedOut", "contexts": [], "online": connected, "writesEnabled": false, "pendingCount": 0]
    }

    private func snapshot() async throws -> [String: Any] {
        rendererReady = true
        await resumeSession()
        alignProjections()
        guard let owner = coordinator.workspaceOwnerFingerprint, coordinator.workspaceAccount != nil else {
            return ["phase": phaseText, "contexts": [], "online": connected, "writesEnabled": false, "pendingCount": 0]
        }
        let device = coordinator.workspaceInstallation
        let older = NativeFirebaseSDKAdapter.before != nil
        var next: String?
        if older && !connected && device != nil { throw NativeIpadWorkspaceAuthority.Failure.retryLater }
        if connected, device != nil {
            let previousBinding = contextsScope
            do {
                try await coordinator.deliverWorkspaceContexts { rows in
                    guard foreground else { throw CancellationError() }
                    alignProjections()
                    if contexts.map(\.id) != rows.map(\.id) {
                        previousContexts = Array((contexts + previousContexts.filter { prior in
                            !contexts.contains { $0.id == prior.id }
                        }).prefix(300))
                    }
                    contexts = rows
                    contextsLimited = sdk.workspaceContextsLimited
                    next = sdk.nextContext
                    if !older, let current = coordinator.workspaceScope {
                        saveCache(Projection(rows: rows, limited: contextsLimited), scope: current, key: "contexts")
                    }
                    synced = true
                }
            } catch {
                alignProjections()
                if coordinator.workspaceInstallation == nil { sessionDidChange() }
                guard owner == coordinator.workspaceOwnerFingerprint, coordinator.workspaceAccount != nil else { return closedSnapshot }
                if older, coordinator.phase == .ready, previousBinding == contextsScope { throw error }
                if coordinator.phase == .ready, previousBinding == contextsScope,
                   contexts.isEmpty, connected, !(error is CancellationError) { throw error }
            }
        }
        refreshCounts()
        flushIfPossible()
        guard owner == coordinator.workspaceOwnerFingerprint, let account = coordinator.workspaceAccount else {
            return closedSnapshot
        }
        var profile = ["name": account.name]
        if let email = account.email { profile["email"] = email }
        let visible = projectedContexts(includeNew: !older)
        let limit = NativeFirebaseDataSession.maximumRecords
        var payload: [String: Any] = [
            "account": profile, "phase": phaseText, "contexts": visible.prefix(limit).map(Self.context), "online": connected,
            "writesEnabled": coordinator.workspaceScope != nil && store != nil, "pendingCount": queuedCount,
        ]
        if contextsLimited || visible.count > limit { payload["limited"] = true }
        if let next { payload["next"] = next }
        if let device = coordinator.workspaceInstallation {
            let display = lastDevice.flatMap {
                $0.id == device.id && $0.mode == device.mode && $0.updatedAt > device.updatedAt ? $0 : nil
            } ?? device
            payload["device"] = Self.device(display)
        }
        return payload
    }

    private func items(_ contextID: String) async throws -> [String: Any] {
        let changed: [String: Any] = ["items": [], "sessionChanged": true]
        guard let device = coordinator.workspaceInstallation else { return changed }
        let scope = coordinator.workspaceScope
        let before = NativeFirebaseSDKAdapter.before
        var next: String?
        if before != nil && !connected { throw NativeIpadWorkspaceAuthority.Failure.retryLater }
        let pendingJobs = before == nil ? jobs().filter { $0.contextID == contextID } : []
        let pendingCreation = pendingJobs.contains { Self.localTitle($0) != nil }
        if let row = (contexts + previousContexts).first(where: { $0.id == contextID }) {
            openedContext = row
        }
        let confirmed = openedContext?.id == contextID
        guard confirmed || pendingCreation || device.mode == .all && connected else {
            throw NativeIpadWorkspaceAuthority.Failure.unauthorized
        }
        if currentTimelineCursor[contextID] != before {
            timeline.removeValue(forKey: contextID)
            limitedTimelines.remove(contextID)
        }
        if before == nil, let scope, timeline[contextID] == nil,
           let projection = cached(Projection<NativeFirebaseItem>.self, scope: scope, key: contextID) {
            timeline[contextID] = projection.rows
            if projection.limited { limitedTimelines.insert(contextID) }
        }
        if connected, confirmed || !pendingCreation {
            do {
                try await coordinator.deliverItems(contextID: contextID) { [self] records in
                    guard foreground else { return }
                    alignProjections()
                    timeline[contextID] = records
                    currentTimelineCursor[contextID] = before
                    next = sdk.nextItem
                    let limited = sdk.workspaceItemsLimited
                    if limited { limitedTimelines.insert(contextID) }
                    else { limitedTimelines.remove(contextID) }
                    if before == nil, let current = coordinator.workspaceScope {
                        saveCache(Projection(rows: records, limited: limited), scope: current, key: contextID)
                    }
                }
            } catch {
                let priorBinding = contextsScope
                alignProjections()
                guard priorBinding == contextsScope else { return changed }
                if coordinator.workspaceInstallation == nil {
                    sessionDidChange()
                    return changed
                }
                // During a connectivity transition the last projection is
                // usable only under the same known installation policy.
                guard !connected || pendingCreation else { throw error }
            }
        }
        if scope?.epoch != coordinator.workspaceScope?.epoch { return changed }
        let deleted = Set(pendingJobs.compactMap { job -> String? in
            if !job.requiresRetry, case let .deleteItem(id) = job.command { return id }
            return nil
        })
        let cloud = (timeline[contextID] ?? []).filter { !deleted.contains($0.id) }
        var entries = cloud.map(Self.item)
        if let scope {
            let existing = Set(cloud.filter(\.ready).map(\.id))
            for job in pendingJobs {
                guard let pending = Self.pendingItem(job, device: scope.device, existing: existing),
                      let id = pending["id"] as? String, !deleted.contains(id) else { continue }
                if let index = entries.firstIndex(where: { $0["id"] as? String == id }) { entries[index] = pending }
                else { entries.append(pending) }
            }
        }
        let limit = NativeFirebaseDataSession.maximumRecords
        entries.sort {
            let left = $0["createdAt"] as? Int64 ?? 0
            let right = $1["createdAt"] as? Int64 ?? 0
            if left != right { return left < right }
            return ($0["id"] as? String ?? "") < ($1["id"] as? String ?? "")
        }
        var payload: [String: Any] = ["items": Array(entries.suffix(limit))]
        if entries.count > limit || limitedTimelines.contains(contextID) { payload["limited"] = true }
        if let next { payload["next"] = next }
        return payload
    }

    private func alignProjections() {
        let device = coordinator.workspaceInstallation
        let scope = coordinator.workspaceScope
        let binding = scope.map(cacheScope) ?? device.map { "\($0.id):\($0.mode.rawValue):\($0.version)" }
        guard contextsScope != binding else { return }
        closeVoiceRecoveryReview()
        stopListening()
        openedContext = nil
        contextsScope = binding
        synced = false
        let saved = scope.flatMap { cached(Projection<NativeFirebaseContext>.self, scope: $0, key: "contexts") }
        contexts = saved?.rows ?? []
        contextsLimited = saved?.limited == true
        timeline = [:]
        previousContexts.removeAll()
        currentTimelineCursor.removeAll()
        limitedTimelines.removeAll()
    }

    private struct Projection<Row: Codable>: Codable {
        let rows: [Row]
        let limited: Bool
    }

    private func jobs() -> [NativeIpadWorkspaceJob] {
        guard let scope = coordinator.workspaceScope, let store else { return [] }
        return (try? store.jobs(scope: scope.partition)) ?? []
    }

    private static func localTitle(_ job: NativeIpadWorkspaceJob) -> String? {
        switch job.command {
        case let .send(_, title, _, _, true), let .importFile(_, title, _, true), let .voice(_, title, _, _, true): return title
        default: return nil
        }
    }

    private func projectedContexts(includeNew: Bool = true) -> [NativeFirebaseContext] {
        var projected = Dictionary(uniqueKeysWithValues: contexts.map { ($0.id, $0) })
        guard let scope = coordinator.workspaceScope else { return contexts }
        for job in jobs() {
            if includeNew, let title = Self.localTitle(job), projected[job.contextID] == nil {
                projected[job.contextID] = .init(id: job.contextID, title: title, originDeviceID: scope.device.id,
                    createdAt: job.createdAt, updatedAt: job.createdAt)
            }
            guard !job.requiresRetry, let current = projected[job.contextID] else { continue }
            switch job.command {
            case .deleteChat: projected.removeValue(forKey: job.contextID)
            case let .rename(_, title):
                projected[job.contextID] = .init(id: current.id, title: title, originDeviceID: current.originDeviceID,
                    createdAt: current.createdAt, updatedAt: job.createdAt, pinnedAt: current.pinnedAt)
            case let .pin(pinned):
                projected[job.contextID] = .init(id: current.id, title: current.title, originDeviceID: current.originDeviceID,
                    createdAt: current.createdAt, updatedAt: current.updatedAt, pinnedAt: pinned ? (current.pinnedAt ?? job.createdAt) : nil)
            default: break
            }
        }
        return projected.values.sorted {
            if $0.pinnedAt != $1.pinnedAt { return ($0.pinnedAt ?? -1) > ($1.pinnedAt ?? -1) }
            return $0.updatedAt == $1.updatedAt ? $0.id < $1.id : $0.updatedAt > $1.updatedAt
        }
    }

    private func cacheScope(_ scope: NativeIpadWorkspaceScope) -> String {
        "\(scope.partition):\(scope.device.mode.rawValue):\(scope.device.version)"
    }

    private func cached<T: Decodable>(_ type: T.Type, scope: NativeIpadWorkspaceScope, key: String) -> T? {
        guard let data = try? store?.cached(scope: cacheScope(scope), key: key) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    private func saveCache<T: Encodable>(_ value: T, scope: NativeIpadWorkspaceScope, key: String) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        try? store?.cache(scope: cacheScope(scope), key: key, data: data)
    }

    private func write(
        _ request: [String: Any], scope: NativeIpadWorkspaceScope, store: NativeIpadWorkspaceStore
    ) throws -> [String: Any] {
        let kind = try string(request["kind"], maxBytes: 40)
        if kind == "retry" {
            let c = try optionalID(request["contextId"])
            let i = try optionalID(request["itemId"])
            for var job in try store.jobs(scope: scope.partition)
            where (c == nil || job.contextID == c) && (i == nil || job.itemID == i) && job.id != inFlightJob {
                job.attempts = 0
                job.nextAttemptAt = 0
                job.requiresRetry = false
                try store.update(scope: scope.partition, job: job)
            }
            flushIfPossible()
            return [:]
        }
        let contextID = try id(request["contextId"])
        if kind != "send" || request["createsContext"] as? Bool != true {
            try validateDraftContext(contextID, scope: scope)
        }
        let command: NativeIpadWorkspaceJob.Command
        switch kind {
        case "send":
            let creates = try flag(request["createsContext"])
            let text = try string(request["text"], maxBytes: 262_144)
            let code = try flag(request["code"])
            command = try .send(itemID: id(request["itemId"]), title: title(request["title"]),
                                text: text, code: code, createsContext: creates)
        case "rename":
            command = try .rename(expectedTitle: string(request["expectedTitle"], maxBytes: 640), title: title(request["title"]))
        case "pin":
            command = try .pin(flag(request["pinned"]))
        case "deleteChat":
            command = .deleteChat
        case "deleteItem":
            command = try .deleteItem(id(request["itemId"]))
        default:
            throw NativeIpadWorkspaceAuthority.Failure.invalid
        }
        let job = try NativeIpadWorkspaceJob(contextID: contextID, command: command)
        let preserveDraft = try request["preserveDraft"].map { try flag($0) } ?? false
        try store.enqueue(scope: scope.partition, job: job, preserveDraft: preserveDraft)
        flushIfPossible()
        return queued(job)
    }

    private func queued(_ job: NativeIpadWorkspaceJob) -> [String: Any] {
        var result: [String: Any] = ["contextId": job.contextID, "queued": true]
        if let id = job.itemID { result["itemId"] = id }
        return result
    }

    private func validateDraftContext(_ id: String?, scope: NativeIpadWorkspaceScope) throws {
        if let id, scope.device.mode == .own {
            // Access downgrades must not reveal drafts from other devices.
            let hasOwnedParent = (contexts + previousContexts + [openedContext].compactMap { $0 }).contains { $0.id == id && $0.originDeviceID == scope.device.id }
            let jobs = try store?.jobs(scope: scope.partition) ?? []
            let localParent = jobs.contains { job in
                guard job.contextID == id else { return false }
                switch job.command {
                case let .send(_, _, _, _, creates), let .importFile(_, _, _, creates), let .voice(_, _, _, _, creates):
                    return creates
                default: return false
                }
            }
            guard hasOwnedParent || localParent else { throw NativeIpadWorkspaceAuthority.Failure.unauthorized }
        }
    }

    private func flushIfPossible() {
        guard coordinator.workspaceAccount != nil, queueTask == nil, connected, foreground, voiceTarget == nil,
              let scope = coordinator.workspaceScope, let store else { return }
        retryTask?.cancel()
        retryTask = nil
        let epoch = lifecycleEpoch
        queueTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.inFlightJob = nil; self.queueTask = nil; self.updateStatus() }
            while self.connected, self.foreground, self.lifecycleEpoch == epoch, !Task.isCancelled,
                  self.coordinator.workspaceScope?.epoch == scope.epoch {
                guard let jobs = try? store.jobs(scope: scope.partition) else { return }
                let now = Int64(Date().timeIntervalSince1970 * 1000)
                // Preserve per-context order without blocking unrelated work.
                var seenContexts: Set<String> = []
                let firstByContext = jobs.filter { seenContexts.insert($0.contextID).inserted }
                guard var job = firstByContext.first(where: { !$0.requiresRetry && $0.nextAttemptAt <= now }) else {
                    if let next = firstByContext.filter({ !$0.requiresRetry }).map(\.nextAttemptAt).min() {
                        self.scheduleRetry(after: max(250, next - now))
                    }
                    return
                }
                self.inFlightJob = job.id
                do {
                    let file = try job.stagedFile.map { try store.fileURL($0) }
                    let operation = job
                    try await self.coordinator.withWorkspaceAuthority(scope: scope, foregroundActive: self.fence(epoch)) { authority in
                        try await self.sdk.publishWorkspace(operation, authority: authority, fileURL: file)
                    }
                    try store.complete(scope: scope.partition, job: job)
                    switch job.command {
                    case .deleteChat:
                        self.contexts.removeAll { $0.id == job.contextID }
                        self.timeline.removeValue(forKey: job.contextID)
                        try? store.invalidateCache(scope: self.cacheScope(scope))
                    case let .deleteItem(id):
                        self.timeline[job.contextID]?.removeAll { $0.id == id }
                        try? store.invalidateCache(scope: self.cacheScope(scope))
                    default: break
                    }
                } catch {
                    guard !Task.isCancelled, self.lifecycleEpoch == epoch,
                          self.coordinator.workspaceScope?.epoch == scope.epoch, !(error is CancellationError) else { return }
                    if error as? NativeSessionLifecycle.Failure == .busy || error as? NativeSessionLifecycle.Failure == .stale {
                        self.scheduleRetry(after: 1_000)
                        return
                    }
                    job.attempts += 1
                    job.requiresRetry = self.isPermanent(error)
                    job.nextAttemptAt = now + min(60_000, Int64(1 << min(10, job.attempts)) * 1_000)
                    try? store.update(scope: scope.partition, job: job)
                }
                self.inFlightJob = nil
                self.updateStatus()
            }
        }
    }

    private func isPermanent(_ error: any Error) -> Bool {
        if let failure = error as? NativeIpadWorkspaceAuthority.Failure { return failure != .retryLater }
        if let failure = error as? NativeFirebaseWriteSession.Failure { return failure == .conflict || failure == .denied }
        if error is NativeIpadWorkspaceStore.Failure || error is DecodingError { return true }
        return false
    }

    private func scheduleRetry(after milliseconds: Int64) {
        retryTask?.cancel()
        retryTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .milliseconds(milliseconds)) }
            catch { return }
            self?.flushIfPossible()
        }
    }

    private func call(_ action: NativeIpadWorkspaceAuthority.Call, scope: NativeIpadWorkspaceScope) async throws -> Data {
        try await coordinator.withWorkspaceAuthority(scope: scope, foregroundActive: fence(lifecycleEpoch)) { authority in
            try await authority.call(action)
        }
    }

    private func fence(_ epoch: UUID) -> @MainActor @Sendable () -> Bool {
        { [weak self] in self?.foreground == true && self?.lifecycleEpoch == epoch }
    }

    private func settings(_ action: NativeIpadWorkspaceAuthority.Call, scope: NativeIpadWorkspaceScope) async throws -> [String: Any] {
        let values = try object(await call(action, scope: scope))
        return ["settings": ["aiTitlesEnabled": try flag(values["aiTitlesEnabled"])]]
    }

    private func prepareImport(_ request: [String: Any], scope: NativeIpadWorkspaceScope, store: NativeIpadWorkspaceStore) async throws -> [String: Any] {
        guard let root = rootPresenter, picker == nil, sharing == nil, imports.count < 4 else {
            throw NativeIpadWorkspaceAuthority.Failure.invalid
        }
        let presentation = WorkspacePresentation(root)
        picker = presentation
        defer { if picker === presentation { picker = nil } }
        let selection: WorkspaceImportSource?
        switch try request["source"].map({ try string($0, maxBytes: 16) }) ?? "files" {
        case "files":
            selection = try await presentation.pick().map { url in
                WorkspaceImportSource(url: url, name: url.lastPathComponent,
                                      type: UTType(filenameExtension: url.pathExtension) ?? .data)
            }
        case "photos": selection = try await presentation.pickPhoto()
        case "drop": selection = try await presentation.acceptDrop()
        case "clipboard": selection = try await presentation.pasteImage()
        default: throw NativeIpadWorkspaceAuthority.Failure.invalid
        }
        guard let selection else { return ["file": NSNull()] }
        defer { selection.removeTemporaryCopy() }
        guard foreground, coordinator.workspaceScope?.epoch == scope.epoch, picker === presentation else { throw CancellationError() }
        let type = selection.type.preferredMIMEType ?? "application/octet-stream"
        let safe = String(selection.name.unicodeScalars.filter {
            !CharacterSet.controlCharacters.contains($0) && $0 != "/" && $0 != "\\"
        })
        let name = String(decoding: safe.utf16.prefix(255), as: UTF16.self)
        let file = try await store.stage(source: selection.url, name: name.isEmpty ? "File" : name, type: type.lowercased())
        guard foreground, coordinator.workspaceScope?.epoch == scope.epoch, picker === presentation else {
            try? store.discard(file)
            throw CancellationError()
        }
        imports[file.handle] = (file, scope)
        return ["file": ["handle": file.handle.uuidString.lowercased(), "name": file.name, "contentType": file.contentType, "size": file.size]]
    }

    private var rootPresenter: UIViewController? {
        guard foreground, let root = webView?.window?.rootViewController, root.presentedViewController == nil,
              !root.isBeingDismissed else { return nil }
        return root
    }

    private func attachment(_ request: [String: Any]) async throws -> [String: Any] {
        let kind = try string(request["kind"], maxBytes: 32)
        let context = try id(request["contextId"])
        let item = try id(request["itemId"])
        let epoch = lifecycleEpoch
        guard let webView, let scene = webView.window?.windowScene, let root = rootPresenter,
              picker == nil, sharing == nil else { throw NativeAttachmentDownload.Failure.unavailable }
        if kind == "share" {
            let presenter = NativeIpadSharePresenter(webView: webView, scene: scene) { [weak self] url in
                self?.lifecycleEpoch == epoch && MdcBundledDocument.allows(url)
            }
            sharing = presenter
            defer { sharing = nil }
            let outcome = try await coordinator.shareAttachment(contextID: context, itemID: item,
                foregroundActive: { presenter.foregroundActive }) { try await presenter.share($0) }
            return ["outcome": outcome.rawValue]
        }
        let presentation = WorkspacePresentation(root)
        picker = presentation
        defer { if picker === presentation { picker = nil } }
        if kind == "preview" || kind == "play", let scope = coordinator.workspaceScope, let store {
            for job in try store.jobs(scope: scope.partition) where job.contextID == context {
                guard case let .voice(id, _, file, _, _) = job.command, id == item else { continue }
                try validateDraftContext(context, scope: scope)
                let source = try store.fileURL(file)
                guard voiceTarget == nil else { throw NativeIpadVoiceCapture.Failure.busy }
                try playLocal(source)
                let alert = UIAlertController(title: "Voice note", message: "Playing on this iPad", preferredStyle: .alert)
                alert.addAction(.init(title: "Done", style: .cancel) { [weak self] _ in self?.stopListening() })
                listeningAlert = alert
                root.present(alert, animated: true)
                return ["outcome": "completed"]
            }
        }
        let outcome = try await coordinator.shareAttachment(contextID: context, itemID: item,
            foregroundActive: fence(epoch)) { file in
            try file.requireShareable()
            switch kind {
            case "preview", "play": try await presentation.preview(file.url)
            case "save": try await presentation.export(file.url)
            case "copy":
                let type = UTType(filenameExtension: file.url.pathExtension) ?? .data
                let bytes = try Data(contentsOf: file.url, options: .mappedIfSafe)
                UIPasteboard.general.setData(bytes, forPasteboardType: type.identifier)
            default: throw NativeIpadWorkspaceAuthority.Failure.invalid
            }
            return .completed
        }
        return ["outcome": outcome.rawValue]
    }

    private func voice(_ request: [String: Any], scope: NativeIpadWorkspaceScope, store: NativeIpadWorkspaceStore) async throws -> [String: Any] {
        let kind = try string(request["kind"], maxBytes: 32)
        switch kind {
        case "play":
            let before = try currentTimelineCursor[id(request["contextId"])]
            return try await NativeFirebaseSDKAdapter.$before.withValue(before) { try await attachment(request) }
        case "retryTranscription":
            _ = try await call(.retryTranscription(id(request["contextId"]), id(request["itemId"])), scope: scope)
        case "start":
            guard #available(iOS 17.0, *), voiceTarget == nil, listeningAlert == nil, !voiceSaving, voiceRecoveryTask == nil, voiceRecoveryAlert == nil,
                  let installation = UUID(uuidString: scope.device.id) else {
                throw NativeIpadVoiceCapture.Failure.busy
            }
            let c = try uuid(request["contextId"])
            let itemID = try id(request["itemId"])
            let title = try title(request["title"])
            let new = try flag(request["createsContext"])
            guard new || (contexts + previousContexts + [openedContext].compactMap { $0 }).contains(where: { $0.id == c.uuidString.lowercased() }) else {
                throw NativeIpadVoiceCapture.Failure.notAuthorized
            }
            voiceFailure = nil
            voiceTarget = .init(scope: scope, contextID: c.uuidString.lowercased(), itemID: itemID,
                title: title, createsContext: new, captureScope: .init(owner: scope.partition, installation: installation,
                    context: c, generation: 1))
            do {
                if capture == nil {
                    let recovery = try recoveryStore()
                    let driver = try NativeIpadAVFoundationVoice(currentScope: { [weak self] in self?.currentVoiceScope },
                                                               foreground: { [weak self] in self?.foreground == true },
                                                               allowBackground: true, recovery: recovery,
                                                               recoveryTarget: { [weak self] in self?.recoveryTarget })
                    recorder = driver
                    capture = .init(driver: driver, clock: NativeIpadMonotonicVoiceClock(),
                                    currentScope: { [weak self] in self?.currentVoiceScope }, allowBackground: true,
                                    onPhaseChange: { [weak self] in self?.updateStatus() })
                }
                inspectedVoiceRecoveryEpoch = nil
                capture?.enteredForeground()
                try await capture?.start()
                watchVoice()
            } catch {
                voiceTarget = nil
                voiceFailure = error as? NativeIpadVoiceCapture.Failure == .permissionDenied ?
                    "Allow microphone access in Settings to record a voice note." : "The recording could not start."
                updateStatus()
                offerVoiceRecovery()
                throw error
            }
        case "status":
            _ = await capture?.sample()
            do { try await adoptRecordingIfReady() }
            catch { voiceFailure = "The recording could not be saved. Try again." }
        case "stop":
            if let recording = capture?.snapshot().id {
                let hold = UIApplication.shared.beginBackgroundTask(withName: "Save voice note")
                defer { if hold != .invalid { UIApplication.shared.endBackgroundTask(hold) } }
                do {
                    _ = try await capture?.stopAndSave(id: recording)
                    try await adoptRecordingIfReady()
                } catch {
                    voiceFailure = "The recording could not be saved. Try again."
                }
            }
        case "cancel":
            if let recording = capture?.snapshot().id { capture?.cancel(id: recording) }
            voiceTarget = nil
            voiceFailure = nil
        case "retry":
            for var job in try store.jobs(scope: scope.partition) where job.itemID == (request["itemId"] as? String) {
                job.requiresRetry = false
                job.nextAttemptAt = 0
                try store.update(scope: scope.partition, job: job)
            }
            try await adoptRecordingIfReady()
            flushIfPossible()
        default: throw NativeIpadWorkspaceAuthority.Failure.invalid
        }
        return ["capture": capturePayload()]
    }

    private var currentVoiceScope: NativeIpadVoiceScope? {
        guard let target = voiceTarget, coordinator.permitsContinuingWorkspaceVoice(target.scope) else { return nil }
        return target.captureScope
    }

    private func watchVoice() {
        guard voiceTask == nil else { return }
        voiceTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.voiceTask = nil; self.updateStatus() }
            while self.voiceTarget != nil {
                if self.foreground, UIApplication.shared.isProtectedDataAvailable {
                    _ = await self.capture?.sample()
                    do { try await self.adoptRecordingIfReady() }
                    catch { self.voiceFailure = "The recording could not be saved. Try again." }
                }
                if self.voiceTarget != nil, self.capture?.snapshot().phase == .idle {
                    self.voiceFailure = "Recording was interrupted."
                    self.voiceTarget = nil
                    self.offerVoiceRecovery()
                    self.flushIfPossible()
                }
                self.updateStatus()
                do { try await Task.sleep(for: .seconds(1)) }
                catch { return }
            }
        }
    }

    private func stopListening() {
        if let localPlayer {
            localPlayer.stop()
            try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        }
        localPlayer = nil
        listeningAlert?.dismiss(animated: false)
        listeningAlert = nil
        playRecording = nil
    }

    private func playLocal(_ url: URL) throws {
        let player = try AVAudioPlayer(contentsOf: url, fileTypeHint: AVFileType.m4a.rawValue)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback)
        try session.setActive(true)
        guard player.play() else {
            try? session.setActive(false, options: [.notifyOthersOnDeactivation])
            throw NativeAttachmentDownload.Failure.unavailable
        }
        localPlayer = player
    }

    // The foreground watcher revisits a sealed take. Never wait for a user
    // decision inside a bridge call or start audio without an explicit tap.
    private func confirmRecording(_ id: UUID, url: URL) {
        guard listeningAlert == nil, let root = rootPresenter else { return }
        let listen = playRecording == id
        playRecording = nil
        var message = "Saved on this iPad. Send this voice note to the chat?"
        if listen {
            do { try playLocal(url); message = "Playing on this iPad" }
            catch { message = "Could not play this recording." }
        }
        let alert = UIAlertController(title: "Voice note", message: message, preferredStyle: .alert)
        alert.addAction(.init(title: "Play", style: .default) { [weak self, weak alert] _ in
            guard let self, self.listeningAlert === alert else { return }
            self.stopListening()
            self.playRecording = id
        })
        alert.addAction(.init(title: "Send", style: .default) { [weak self, weak alert] _ in
            guard let self, self.listeningAlert === alert, self.currentVoiceScope != nil else { return }
            self.stopListening()
            self.sendRecording = id
        })
        alert.addAction(.init(title: "Discard", style: .destructive) { [weak self, weak alert] _ in
            guard let self, self.listeningAlert === alert, self.capture?.snapshot().recording?.id == id else { return }
            self.stopListening()
            self.capture?.cancel(id: id)
            self.voiceTarget = nil
            self.voiceFailure = nil
            self.flushIfPossible()
        })
        listeningAlert = alert
        root.present(alert, animated: true)
    }

    private func adoptRecordingIfReady() async throws {
        guard !voiceSaving, UIApplication.shared.isProtectedDataAvailable, let target = voiceTarget, let store,
              let recording = capture?.snapshot().recording, let recorder else { return }
        voiceSaving = true
        updateStatus()
        defer { voiceSaving = false; updateStatus() }
        let source = try recorder.savedFileURL(id: recording.id)
        guard sendRecording == recording.id else {
            confirmRecording(recording.id, url: source)
            return
        }
        let file = try await store.stage(source: source, name: "Voice note.m4a", type: recording.contentType)
        do {
            guard self.currentVoiceScope == target.captureScope, voiceTarget?.itemID == target.itemID,
                  file.size == recording.byteCount else { throw CancellationError() }
            let job = try NativeIpadWorkspaceJob(contextID: target.contextID, command: .voice(
                itemID: target.itemID, title: target.title, file: file, durationMS: recording.durationMs,
                createsContext: target.createsContext))
            try store.enqueue(scope: target.scope.partition, job: job)
        } catch { try? store.discard(file); throw error }
        sendRecording = nil
        capture?.cancel(id: recording.id)
        inspectedVoiceRecoveryEpoch = target.scope.epoch
        voiceTarget = nil
        voiceFailure = nil
        flushIfPossible()
    }

    private var recoveryTarget: (NativeIpadWorkspaceScope, NativeIpadVoiceRecovery.Target)? {
        guard let voiceTarget, currentVoiceScope == voiceTarget.captureScope,
              let target = try? NativeIpadVoiceRecovery.Target(contextID: voiceTarget.contextID, itemID: voiceTarget.itemID,
                                                               title: voiceTarget.title, createsContext: voiceTarget.createsContext) else { return nil }
        return (voiceTarget.scope, target)
    }

    private func recoveryStore() throws -> NativeIpadVoiceRecovery {
        if let voiceRecovery { return voiceRecovery }
        let recovery = try NativeIpadVoiceRecovery()
        voiceRecovery = recovery
        return recovery
    }

    private func offerVoiceRecovery() {
        guard coordinator.workspaceAccount != nil, rendererReady, foreground, UIApplication.shared.isProtectedDataAvailable,
              voiceTarget == nil, voiceRecoveryTask == nil, voiceRecoveryAlert == nil,
              let scope = coordinator.workspaceScope, inspectedVoiceRecoveryEpoch != scope.epoch,
              let store, let recovery = try? recoveryStore() else { return }
        let attempt = UUID()
        let document = documentEpoch
        voiceRecoveryAttempt = attempt
        voiceRecoveryTask = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.voiceRecoveryAttempt == attempt {
                    self.voiceRecoveryTask = nil
                    self.voiceRecoveryAttempt = nil
                }
            }
            do {
                let candidate = try await recovery.review(scope: scope) {
                    self.canReviewVoice(scope, document: document) && self.voiceRecoveryAttempt == attempt
                }
                guard self.canReviewVoice(scope, document: document), self.voiceRecoveryAttempt == attempt else { return }
                if let candidate {
                    if try store.hasAdoptedVoice(scope: scope.partition, itemID: candidate.target.itemID) {
                        try recovery.discard(candidate, scope: scope)
                    } else {
                        guard let root = self.rootPresenter else { return }
                        self.presentVoiceRecovery(candidate, scope: scope, document: document, root: root)
                    }
                }
                self.inspectedVoiceRecoveryEpoch = scope.epoch
            } catch {
                // A lock or account transition leaves the sealed note for
                // the next authorized foreground review.
                if self.canReviewVoice(scope, document: document), !(error is CancellationError) {
                    self.inspectedVoiceRecoveryEpoch = scope.epoch
                }
            }
        }
    }

    private func canReviewVoice(_ scope: NativeIpadWorkspaceScope, document: UUID) -> Bool {
        guard let current = coordinator.workspaceScope else { return false }
        return documentEpoch == document && foreground && UIApplication.shared.isProtectedDataAvailable &&
            voiceTarget == nil && current.partition == scope.partition && current.epoch == scope.epoch &&
            current.device.version == scope.device.version
    }

    private func closeVoiceRecoveryReview() {
        voiceRecoveryTask?.cancel()
        voiceRecoveryTask = nil
        voiceRecoveryAttempt = nil
        inspectedVoiceRecoveryEpoch = nil
        voiceRecoveryAlert?.dismiss(animated: false)
        voiceRecoveryAlert = nil
    }

    private func presentVoiceRecovery(_ candidate: NativeIpadVoiceRecovery.Candidate, scope: NativeIpadWorkspaceScope,
                                      document: UUID, root: UIViewController) {
        let seconds = (candidate.artifact.durationMs + 999) / 1000
        let formatter = DateComponentsFormatter()
        formatter.allowedUnits = [.hour, .minute, .second]
        formatter.unitsStyle = .full
        let runtime = formatter.string(from: TimeInterval(seconds)) ?? "\(seconds) seconds"
        let alert = UIAlertController(title: "Recovered voice note",
            message: "A recording (\(runtime)) is saved on this iPad. Send it to its original chat, discard it, or review it later.",
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Send voice note", style: .default) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.voiceRecoveryAlert = nil
                await self.sendRecoveredVoice(candidate, scope: scope, document: document)
            }
        })
        alert.addAction(UIAlertAction(title: "Discard", style: .destructive) { [weak self] _ in
            guard let self else { return }
            self.voiceRecoveryAlert = nil
            guard self.canReviewVoice(scope, document: document) else { return }
            do { try self.voiceRecovery?.discard(candidate, scope: scope) }
            catch { self.inspectedVoiceRecoveryEpoch = nil }
        })
        alert.addAction(UIAlertAction(title: "Later", style: .cancel) { [weak self] _ in self?.voiceRecoveryAlert = nil })
        voiceRecoveryAlert = alert
        root.present(alert, animated: true)
    }

    private func sendRecoveredVoice(_ candidate: NativeIpadVoiceRecovery.Candidate, scope: NativeIpadWorkspaceScope,
                                    document: UUID) async {
        guard canReviewVoice(scope, document: document), !voiceSaving, let store, let recovery = voiceRecovery else { return }
        voiceSaving = true
        updateStatus()
        defer { voiceSaving = false; updateStatus() }
        var stagedFile: NativeIpadWorkspaceFile?
        do {
            if try !store.hasAdoptedVoice(scope: scope.partition, itemID: candidate.target.itemID) {
                let source = try recovery.fileURL(candidate, scope: scope)
                let file = try await store.stage(source: source, name: "Voice note.m4a", type: candidate.artifact.contentType)
                stagedFile = file
                guard canReviewVoice(scope, document: document), file.size == candidate.artifact.byteCount else {
                    throw CancellationError()
                }
                let target = candidate.target
                let job = try NativeIpadWorkspaceJob(contextID: target.contextID, command: .voice(
                    itemID: target.itemID, title: target.title, file: file, durationMS: candidate.artifact.durationMs,
                    createsContext: target.createsContext))
                try store.enqueue(scope: scope.partition, job: job)
                stagedFile = nil
            }
            try? recovery.discard(candidate, scope: scope)
            voiceFailure = nil
            flushIfPossible()
        } catch {
            if let stagedFile { try? store.discard(stagedFile) }
            inspectedVoiceRecoveryEpoch = nil
            voiceFailure = "The recovered recording is still saved on this iPad. Try again."
        }
    }

    private func capturePayload() -> [String: Any] {
        let state = capture?.snapshot()
        let phase: String
        switch state?.phase {
        case .requestingPermission: phase = "requestingPermission"
        case .recording: phase = "recording"
        case .saving, .saved: phase = voiceFailure == nil ? "saving" : "failed"
        default: phase = voiceFailure == nil ? "idle" : "failed"
        }
        var payload: [String: Any] = ["phase": phase, "level": state?.level ?? 0, "elapsedMs": state?.elapsedMs ?? 0]
        if let voiceTarget {
            payload["contextId"] = voiceTarget.contextID
            payload["itemId"] = voiceTarget.itemID
            payload["createdAt"] = voiceTarget.createdAt
            payload["createsContext"] = voiceTarget.createsContext
        }
        if let voiceFailure { payload["error"] = voiceFailure }
        return payload
    }

    private func refreshCounts() {
        if let scope = coordinator.workspaceScope, let store, UIApplication.shared.isProtectedDataAvailable {
            if let total = try? store.deliveredCount(scope: scope.partition) { deliveredCount = total }
            if let jobs = try? store.jobs(scope: scope.partition) { queuedCount = jobs.count }
            if let count = try? store.draftCount(scope: scope.partition) { draftCount = count }
        } else if coordinator.workspaceInstallation == nil, coordinator.phase != .working {
            queuedCount = 0
            deliveredCount = 0
            draftCount = 0
        }
    }

    func updateStatus() {
        refreshCounts()
        let state = capture?.snapshot().phase
        let saving = voiceSaving || state == .saving || state == .saved
        var status: [String: Any] = [
            "build": Self.build, "ready": rendererReady, "recording": state == .recording,
            "saving": saving, "session": phaseText, "connected": connected,
            "queued": queuedCount, "delivered": deliveredCount, "drafts": draftCount, "updatedAt": Int64(Date().timeIntervalSince1970),
            "accountReady": coordinator.workspaceAccount != nil,
            "synced": synced && coordinator.workspaceAccount != nil, "writesEnabled": coordinator.workspaceAccount != nil && coordinator.workspaceScope != nil && store != nil,
        ]
        if let failure = coordinator.lastSignInFailure {
            status["signInFailure"] = failure
            if let detail = sdk.grantDiagnostic, failure.hasPrefix("firebase-") || failure.hasPrefix("grant-verification.") || failure.hasPrefix("device-bearer.") {
                status["grantFailure"] = detail
            }
        }
        if let fingerprint = coordinator.lastEnrollmentFingerprint { status["enrollmentFingerprint"] = fingerprint }
        Self.writeStatus(status)
    }

    static func reportUnavailableReady() {
        writeStatus(["build": build, "ready": true, "recording": false, "saving": false, "session": "unavailable",
                     "connected": false, "queued": 0, "drafts": 0, "updatedAt": Int64(Date().timeIntervalSince1970),
                     "synced": false, "writesEnabled": false])
    }

    private static func writeStatus(_ status: [String: Any]) {
        guard let path = try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                     appropriateFor: nil, create: true) else { return }
        let file = path.appendingPathComponent("mdc-status.json")
        guard let data = try? JSONSerialization.data(withJSONObject: status, options: [.sortedKeys]) else { return }
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var url = file
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try? url.setResourceValues(attributes)
    }

    // Display only. Signing checks use the verified CMS profile in the Mac installer.
    private static let profileExpiry: String? = {
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url), data.count <= 2_000_000,
              let start = data.range(of: Data("<?xml".utf8))?.lowerBound,
              let end = data.range(of: Data("</plist>".utf8), in: start..<data.endIndex)?.upperBound,
              let values = try? PropertyListSerialization.propertyList(from: data[start..<end], format: nil) as? [String: Any],
              let expiry = values["ExpirationDate"] as? Date else { return nil }
        return ISO8601DateFormatter().string(from: expiry)
    }()

    private static let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown"

    private static func context(_ record: NativeFirebaseContext) -> [String: Any] {
        var result: [String: Any] = ["id": record.id, "title": record.title, "createdAt": record.createdAt, "updatedAt": record.updatedAt]
        if let pinned = record.pinnedAt { result["pinnedAt"] = pinned }
        return result
    }

    private static func item(_ record: NativeFirebaseItem) -> [String: Any] {
        let content: [String: Any]
        switch record.content {
        case let .text(value): content = ["kind": "text", "text": value]
        case let .code(value): content = ["kind": "code", "text": value]
        case let .attachment(name, type, size):
            content = ["kind": "attachment", "name": name, "contentType": type, "size": size, "shareable": record.ready]
        }
        var result: [String: Any] = ["id": record.id, "contextId": record.contextID, "createdAt": record.createdAt,
            "content": content, "device": ["id": record.deviceID, "name": record.deviceName], "syncState": "synced"]
        if record.voiceNote { result["voiceNote"] = true }
        if let duration = record.durationMS { result["durationMs"] = duration }
        switch record.transcription {
        case .queued: result["transcription"] = ["state": "queued"]
        case .processing: result["transcription"] = ["state": "processing"]
        case let .completed(text): result["transcription"] = ["state": "completed", "text": text]
        case let .failed(retryable):
            result["transcription"] = ["state": "failed", "error": "Transcription failed", "retryable": retryable]
        case nil: break
        }
        return result
    }

    private static func pendingItem(_ job: NativeIpadWorkspaceJob, device: InstallationDevice, existing: Set<String>) -> [String: Any]? {
        guard let itemID = job.itemID, !existing.contains(itemID) else { return nil }
        let content: [String: Any]
        var payload: [String: Any] = [:]
        switch job.command {
        case let .send(_, _, text, code, _): content = ["kind": code ? "code" : "text", "text": text]
        case let .importFile(_, _, file, _):
            content = ["kind": "attachment", "name": file.name, "contentType": file.contentType, "size": file.size, "shareable": false]
        case let .voice(_, _, file, duration, _):
            content = ["kind": "attachment", "name": file.name, "contentType": file.contentType, "size": file.size, "shareable": false]
            payload["durationMs"] = duration
            payload["voiceNote"] = true
            payload["ready"] = true
        default: return nil
        }
        payload["id"] = itemID
        payload["contextId"] = job.contextID
        payload["createdAt"] = job.createdAt
        payload["device"] = ["id": device.id, "name": device.name]
        payload["content"] = content
        payload["syncState"] = job.requiresRetry ? "failed" : "pending"
        return payload
    }

    private static func device(_ value: InstallationDevice) -> [String: Any] {
        ["id": value.id, "name": value.name, "access": value.mode.rawValue, "version": value.version]
    }

    private func id(_ value: Any?) throws -> String { try uuid(value).uuidString.lowercased() }

    private func optionalID(_ value: Any?) throws -> String? {
        guard let value, !(value is NSNull) else { return nil }
        return try id(value)
    }

    private func uuid(_ value: Any?) throws -> UUID {
        guard let value = value as? String, let id = UUID(uuidString: value), id.uuidString.lowercased() == value else {
            throw NativeIpadWorkspaceAuthority.Failure.invalid
        }
        return id
    }

    private func string(_ value: Any?, maxBytes: Int) throws -> String {
        guard let value = value as? String, value.utf8.count <= maxBytes else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
        return value
    }

    private func title(_ value: Any?) throws -> String {
        let clean = try string(value, maxBytes: 640).trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...160).contains(clean.utf16.count) else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
        return clean
    }

    private func flag(_ value: Any?) throws -> Bool {
        guard let found = value as? NSNumber, CFGetTypeID(found) == CFBooleanGetTypeID() else {
            throw NativeIpadWorkspaceAuthority.Failure.invalid
        }
        return found.boolValue
    }

    private func json(_ data: [String: Any], maximumBytes: Int = 131_072) throws -> Data {
        let bytes = try JSONSerialization.data(withJSONObject: data)
        guard bytes.count <= maximumBytes else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
        return bytes
    }

    private func dictionary(_ data: Data) throws -> [String: Any] {
        let dictionary = try object(data)
        guard let revision = dictionary["revision"] as? NSNumber, CFGetTypeID(revision) != CFBooleanGetTypeID(),
              revision.doubleValue.rounded(.towardZero) == revision.doubleValue,
              (0...9_007_199_254_740_991).contains(revision.doubleValue),
              let entries = dictionary["entries"] as? [[String: Any]], entries.count <= 20_000 else {
            throw NativeIpadWorkspaceAuthority.Failure.invalid
        }
        let projected = try entries.map { entry -> [String: Any] in
            guard let content = entry["content"] as? String else { throw NativeIpadWorkspaceAuthority.Failure.invalid }
            var value: [String: Any] = ["content": content]
            if let sounds = entry["sounds_like"] as? [String] { value["sounds_like"] = sounds }
            return value
        }
        return ["revision": revision, "entries": projected]
    }

    private func object(_ data: Data) throws -> [String: Any] {
        guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw NativeIpadWorkspaceAuthority.Failure.invalid
        }
        return value
    }
}
