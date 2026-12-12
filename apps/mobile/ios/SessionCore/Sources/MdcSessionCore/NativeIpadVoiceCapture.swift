import Foundation

/// Supplied only by an authorized native workspace, never by renderer fields.
public struct NativeIpadVoiceScope: Equatable, Sendable {
    public let owner: String
    public let installation: UUID
    public let context: UUID
    public let generation: UInt64

    public init(owner: String, installation: UUID, context: UUID, generation: UInt64) {
        self.owner = owner
        self.installation = installation
        self.context = context
        self.generation = generation
    }
}

public struct NativeIpadVoiceProgress: Equatable, Sendable {
    public let byteCount: Int
    public let level: Double

    // Display only. Linear amplitude left everything below -21 dBFS at
    // the waveform's minimum height. Keep headroom for loud speech.
    static func meterLevel(decibels: Double) -> Double {
        guard decibels.isFinite else { return 0 }
        let floor = -60.0
        let ceiling = -6.0
        return min(1, max(0, (decibels - floor) / (ceiling - floor)))
    }
    public init(byteCount: Int, level: Double) { self.byteCount = byteCount; self.level = level }
}

public enum NativeIpadVoiceRecorderEnd: Equatable, Sendable { case limitReached, failed }

public struct NativeIpadVoiceArtifact: Equatable, Sendable {
    public let byteCount: Int
    public let contentType: String
    public let durationMs: Int
    public init(byteCount: Int, contentType: String, durationMs: Int) {
        self.byteCount = byteCount
        self.contentType = contentType
        self.durationMs = durationMs
    }
}

/// The adapter owns the microphone and the file. It must create only a
/// scope-bound protected, no-backup file, independently enforce duration and byte
/// limits during capture, and verify finalized byte count/type and decoded
/// media duration before returning. Report a spontaneous normal quota/time
/// close or a failure exactly for its own take. Explicit finish/discard must
/// not send another end event. Discard is synchronous and idempotent and removes only the given take.
/// Finalization must suspend rather than block the MainActor. A finish
/// completing after discard must not leave a file; the controller also
/// discards a late result. No paths or bytes cross this port.
@MainActor
public protocol NativeIpadVoiceCaptureDriver: AnyObject {
    func requestPermission() async -> Bool
    func begin(id: UUID, scope: NativeIpadVoiceScope, durationLimit: Duration, byteLimit: Int,
               onEnded: @escaping @MainActor @Sendable (UUID, NativeIpadVoiceRecorderEnd) -> Void) throws
    func progress(id: UUID) throws -> NativeIpadVoiceProgress
    func finish(id: UUID) async throws -> NativeIpadVoiceArtifact
    func discard(id: UUID)
}

@MainActor
public protocol NativeIpadVoiceClock: AnyObject {
    var now: Duration { get }
    func sleep(until deadline: Duration) async throws
}

@MainActor
public final class NativeIpadMonotonicVoiceClock: NativeIpadVoiceClock {
    private let origin = ContinuousClock.now
    public init() {}
    public var now: Duration { origin.duration(to: .now) }
    public func sleep(until deadline: Duration) async throws {
        try await ContinuousClock().sleep(until: origin.advanced(by: deadline))
    }
}

/// A Foundation-only capture state machine. The app supplies scope, permissions,
/// microphone access and durable storage for completed recordings.
@MainActor
public final class NativeIpadVoiceCapture {
    public enum Failure: Error, Equatable { case permissionDenied, notAuthorized, busy, invalidRecording, unavailable, cancelled, timedOut }
    public enum Phase: Equatable, Sendable { case idle, requestingPermission, recording, saving, saved }

    public struct Recording: Equatable, Sendable {
        public let id: UUID
        public let durationMs: Int
        public let byteCount: Int
        public let contentType: String
    }

    public struct Snapshot: Equatable, Sendable {
        public let phase: Phase
        public let id: UUID?
        public let elapsedMs: Int
        public let byteCount: Int
        public let level: Double
        public let recording: Recording?
    }

    public static let maximumDuration: Duration = .seconds(2 * 60 * 60)
    public static let maximumByteCount = 100 * 1024 * 1024
    public static let finalizationTimeout: Duration = .seconds(10)

    private struct Take: Sendable {
        let id: UUID
        let scope: NativeIpadVoiceScope
        var phase: Phase
        var startedAt: Duration?
        var elapsedMs = 0
        var byteCount = 0
        var level = 0.0
        var recording: Recording?
    }

    private struct Finalization {
        let id: UUID
        let expiresAt: Duration
        let reply: CheckedContinuation<Recording, any Error>
        let operation: Task<Void, Never>
        let timer: Task<Void, Never>
    }

    private let driver: any NativeIpadVoiceCaptureDriver
    private let clock: any NativeIpadVoiceClock
    private let currentScope: @MainActor () -> NativeIpadVoiceScope?
    private let allowBackground: Bool
    private var pendingLimit: UUID?
    private var foregroundActive = false
    private var permissionInFlight = false
    private let onPhaseChange: @MainActor () -> Void
    private var take: Take? {
        didSet { if oldValue?.phase != take?.phase { onPhaseChange() } }
    }
    private var deadline: Task<Void, Never>?
    private var finalization: Finalization?

    public init(driver: any NativeIpadVoiceCaptureDriver, clock: any NativeIpadVoiceClock,
                currentScope: @escaping @MainActor () -> NativeIpadVoiceScope?, allowBackground: Bool = false,
                onPhaseChange: @escaping @MainActor () -> Void = {}) {
        self.driver = driver
        self.clock = clock
        self.allowBackground = allowBackground
        self.onPhaseChange = onPhaseChange
        self.currentScope = currentScope
    }

    deinit {
        deadline?.cancel()
        if let id = take?.id { Task { @MainActor [driver] in driver.discard(id: id) } }
    }

    public func start() async throws {
        checkScope()
        guard take == nil, !permissionInFlight else { throw Failure.busy }
        guard foregroundActive, !Task.isCancelled, let scope = currentScope(), !scope.owner.isEmpty else { throw Failure.notAuthorized }
        let id = UUID()
        take = Take(id: id, scope: scope, phase: .requestingPermission)
        permissionInFlight = true
        let allowed = await driver.requestPermission()
        permissionInFlight = false
        guard authorized(id), !Task.isCancelled else {
            abandon(id)
            throw Failure.notAuthorized
        }
        guard allowed else {
            take = nil
            throw Failure.permissionDenied
        }
        do {
            try driver.begin(id: id, scope: scope, durationLimit: Self.maximumDuration, byteLimit: Self.maximumByteCount,
                             onEnded: { [weak self] reported, outcome in
                guard reported == id else { return }
                self?.recorderEnded(id: id, outcome: outcome)
            })
        } catch {
            abandon(id)
            throw Failure.unavailable
        }
        guard authorized(id), take?.phase == .requestingPermission else {
            abandon(id)
            throw Failure.notAuthorized
        }
        // Clock starts when recording actually begins, not before permission UI.
        let now = clock.now
        take?.startedAt = now
        take?.phase = .recording
        let maximum = now + Self.maximumDuration
        deadline = Task { @MainActor [weak self, clock] in
            do { try await clock.sleep(until: maximum) }
            catch {
                if !Task.isCancelled, self?.take?.id == id { self?.abandon(id) }
                return
            }
            guard !Task.isCancelled, let self, self.take?.id == id,
                  self.take?.phase == .recording else { return }
            self.deadline = nil
            // Do not cancel the task that is now performing the finalization.
            if self.allowBackground && !self.foregroundActive { self.pendingLimit = id }
            else { _ = try? await self.stopAndSave(id: id) }
        }
    }

    private func recorderEnded(id: UUID, outcome: NativeIpadVoiceRecorderEnd) {
        guard let active = take, active.id == id, active.phase != .saved else { return }
        guard authorized(id), foregroundActive || allowBackground else {
            abandon(id)
            return
        }
        switch outcome {
        case .failed:
            abandon(id, cause: .unavailable)
        case .limitReached:
            guard active.phase == .recording || active.phase == .requestingPermission else { return }
            if allowBackground && !foregroundActive { pendingLimit = id; return }
            // Even a driver closing synchronously during begin is serialized
            // after begin returns. Stop itself rechecks scope and phase.
            Task { @MainActor [weak self] in
                guard let self, self.take?.id == id, self.take?.phase == .recording else { return }
                _ = try? await self.stopAndSave(id: id)
            }
        }
    }

    public func snapshot() -> Snapshot {
        checkScope()
        guard (foregroundActive || allowBackground), let take else {
            return Snapshot(phase: .idle, id: nil, elapsedMs: 0, byteCount: 0, level: 0, recording: nil)
        }
        return Snapshot(phase: take.phase, id: take.id, elapsedMs: take.elapsedMs,
                        byteCount: take.byteCount, level: take.level, recording: take.recording)
    }

    /// The deadline is independent of UI sampling (including while the meter
    /// is hidden). A reached byte limit also stops; oversize output never saves.
    public func sample() async -> Snapshot {
        checkScope()
        guard foregroundActive, let active = take, active.phase == .recording else { return snapshot() }
        guard let elapsed = elapsed(for: active) else {
            abandon(active.id)
            return snapshot()
        }
        do {
            let progress = try driver.progress(id: active.id)
            guard authorized(active.id), take?.phase == .recording else {
                if take?.id == active.id && !authorized(active.id) { abandon(active.id) }
                return snapshot()
            }
            guard progress.byteCount >= 0, progress.byteCount <= Self.maximumByteCount else {
                abandon(active.id)
                return snapshot()
            }
            take?.elapsedMs = milliseconds(elapsed)
            take?.byteCount = progress.byteCount
            take?.level = progress.level.isFinite ? min(1, max(0, progress.level)) : 0
            if elapsed >= Self.maximumDuration || progress.byteCount == Self.maximumByteCount {
                _ = try? await stopAndSave(id: active.id)
            }
        } catch { abandon(active.id) }
        return snapshot()
    }

    @discardableResult
    public func stopAndSave(id: UUID) async throws -> Recording {
        guard let active = take, active.id == id else { throw Failure.busy }
        guard authorized(active.id) else {
            abandon(active.id)
            throw Failure.notAuthorized
        }
        guard active.phase == .recording else { throw Failure.busy }
        guard !Task.isCancelled else {
            abandon(active.id, cause: .cancelled)
            throw Failure.cancelled
        }
        guard let elapsed = elapsed(for: active) else {
            abandon(active.id)
            throw Failure.invalidRecording
        }
        deadline?.cancel()
        deadline = nil
        take?.phase = .saving
        take?.elapsedMs = milliseconds(elapsed)
        take?.level = 0
        let expiresAt = clock.now + Self.finalizationTimeout
        let recording = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Recording, any Error>) in
                // Cancellation can arrive before the MainActor handler is enqueued.
                guard !Task.isCancelled else {
                    abandon(id, cause: .cancelled)
                    reply.resume(throwing: Failure.cancelled)
                    return
                }
                // Independent tasks: a structured race would wait for an
                // uncooperative child on exit, defeating the bound.
                let operation = Task { @MainActor [weak self, driver] in
                    guard !Task.isCancelled else { return }
                    let result: Result<NativeIpadVoiceArtifact, any Error>
                    do { result = .success(try await driver.finish(id: id)) }
                    catch { result = .failure(error) }
                    guard let self else { driver.discard(id: id); return }
                    self.finish(id: id, result: result)
                }
                let timer = Task { @MainActor [weak self, clock] in
                    let cause: Failure
                    do { try await clock.sleep(until: expiresAt); cause = .timedOut }
                    catch { cause = .unavailable }
                    guard !Task.isCancelled, let self, self.finalization?.id == id else { return }
                    self.abandon(id, cause: self.authorized(id) ? cause : .notAuthorized)
                }
                finalization = Finalization(id: id, expiresAt: expiresAt, reply: reply, operation: operation, timer: timer)
            }
        } onCancel: { [weak self] in
            Task { @MainActor in
                // Do not touch a replacement or a take not owned by this Stop.
                guard let self, self.take?.id == id,
                      self.take?.phase == .saving || self.take?.phase == .saved else { return }
                self.abandon(id, cause: .cancelled)
            }
        }
        guard !Task.isCancelled else {
            if take?.id == id { abandon(id, cause: .cancelled) }
            throw Failure.cancelled
        }
        guard authorized(id), take?.phase == .saved else {
            if take?.id == id { abandon(id) }
            throw Failure.notAuthorized
        }
        return recording
    }

    private func finish(id: UUID, result: Result<NativeIpadVoiceArtifact, any Error>) {
        guard let pending = finalization, pending.id == id else {
            // The caller already exited; a late artifact still belongs to the old take only.
            driver.discard(id: id)
            return
        }
        guard authorized(id), take?.phase == .saving else {
            abandon(id)
            return
        }
        guard clock.now < pending.expiresAt else {
            abandon(id, cause: .timedOut)
            return
        }
        guard case let .success(artifact) = result else {
            abandon(id, cause: .unavailable)
            return
        }
        guard artifact.contentType == "audio/mp4", (1...Self.maximumByteCount).contains(artifact.byteCount),
              (1...milliseconds(Self.maximumDuration)).contains(artifact.durationMs) else {
            abandon(id, cause: .invalidRecording)
            return
        }
        let recording = Recording(id: id, durationMs: artifact.durationMs, byteCount: artifact.byteCount,
                                  contentType: artifact.contentType)
        finalization = nil
        pending.timer.cancel()
        take?.phase = .saved
        take?.elapsedMs = artifact.durationMs
        take?.byteCount = artifact.byteCount
        take?.recording = recording
        pending.reply.resume(returning: recording)
    }

    /// Explicit Discard after any UI confirmation. Typed drafts are outside this module.
    public func cancel(id: UUID) {
        guard take?.id == id else { return }
        abandon(id, cause: .cancelled)
    }
    /// An interrupted in-flight take is discarded rather than ambiguously
    /// saved. A completed take remains private while the same scope holds.
    public func interrupted() { discardUnfinished() }
    public func enteredBackground() {
        foregroundActive = false
        if !allowBackground || take?.phase == .requestingPermission { discardUnfinished() }
    }
    /// Re-admit explicit capture only; never restart the microphone.
    public func enteredForeground() {
        checkScope()
        foregroundActive = true
        if let id = pendingLimit {
            pendingLimit = nil
            Task { @MainActor [weak self] in _ = try? await self?.stopAndSave(id: id) }
        }
    }
    /// Sign-out, account or installation switch, revoked scope and owner teardown.
    public func invalidate() {
        guard let take else { return }
        abandon(take.id)
    }

    private func discardUnfinished() {
        checkScope()
        if let take, take.phase != .saved { abandon(take.id) }
    }

    private func authorized(_ id: UUID) -> Bool {
        guard let take, take.id == id else { return false }
        return currentScope() == take.scope
    }

    private func checkScope() {
        if let take, !authorized(take.id) { abandon(take.id) }
    }

    private func abandon(_ id: UUID, cause: Failure = .notAuthorized) {
        if pendingLimit == id { pendingLimit = nil }
        let ending = finalization?.id == id ? finalization : nil
        if let ending {
            finalization = nil
            ending.timer.cancel()
            ending.operation.cancel()
        }
        if take?.id == id {
            take = nil
            deadline?.cancel()
            deadline = nil
        }
        driver.discard(id: id)
        ending?.reply.resume(throwing: cause)
    }

    private func elapsed(for active: Take) -> Duration? {
        let now = clock.now
        guard let started = active.startedAt, now >= started else { return nil }
        return min(now - started, Self.maximumDuration)
    }

    private func milliseconds(_ elapsed: Duration) -> Int {
        let parts = elapsed.components
        return Int(parts.seconds * 1_000 + parts.attoseconds / 1_000_000_000_000_000)
    }
}
