import AVFoundation
import Foundation
#if os(iOS)
import UIKit
#endif

enum NativeIpadAudioRecorderEvent: Sendable { case completed(success: Bool), failed }

@MainActor
protocol NativeIpadAudioRecorderBackend: AnyObject {
    func prepare() throws
    func start(forDuration duration: TimeInterval) -> Bool
    func level() -> Double
    func stop()
}

/// AVFoundation capture with separate foreground-only and workspace policies.
/// The app owns renderer admission and durable queue adoption.
@MainActor
public final class NativeIpadAVFoundationVoice: NativeIpadVoiceCaptureDriver {
    public enum Failure: Error, Equatable { case unavailable, invalidMedia, limitExceeded }
    typealias Factory = @MainActor (
        URL, @escaping @MainActor @Sendable (NativeIpadAudioRecorderEvent) -> Void
    ) throws -> any NativeIpadAudioRecorderBackend

    typealias ValidatedMedia = (bytes: Int, durationMs: Int)
    typealias Validator = @Sendable (NativeIpadVoiceStage, TimeInterval, Int) async throws -> ValidatedMedia

    @MainActor
    private final class Take {
        let id: UUID
        let instance: UUID
        let scope: NativeIpadVoiceScope
        let stage: NativeIpadVoiceStage
        let backend: any NativeIpadAudioRecorderBackend
        let durationLimit: TimeInterval
        let byteLimit: Int
        let deadline: ContinuousClock.Instant
        let onEnded: @MainActor @Sendable (UUID, NativeIpadVoiceRecorderEnd) -> Void
        var reachedStop = false
        var limitStop = false
        var finishing = false
        var completed = false
        var saved = false
        var waiter: CheckedContinuation<Void, any Error>?
        var validationReply: CheckedContinuation<ValidatedMedia, any Error>?
        var validationWorker: Task<Void, Never>?
        var monitor: Task<Void, Never>?
        var timeout: Task<Void, Never>?
        var expiresAt: ContinuousClock.Instant?

        init(id: UUID, instance: UUID, scope: NativeIpadVoiceScope, stage: NativeIpadVoiceStage,
             backend: any NativeIpadAudioRecorderBackend, durationLimit: TimeInterval, byteLimit: Int, stop: Duration,
             onEnded: @escaping @MainActor @Sendable (UUID, NativeIpadVoiceRecorderEnd) -> Void) {
            self.id = id
            self.instance = instance
            self.scope = scope
            self.stage = stage
            self.backend = backend
            self.durationLimit = durationLimit
            self.byteLimit = byteLimit
            self.onEnded = onEnded
            self.deadline = ContinuousClock.now.advanced(by: stop)
        }
    }

    public typealias RecoveryTargetProvider = @MainActor () -> (NativeIpadWorkspaceScope, NativeIpadVoiceRecovery.Target)?
    private let recovery: NativeIpadVoiceRecovery?
    private let recoveryTarget: RecoveryTargetProvider
    private let root: NativeIpadVoiceStage.DirectoryIdentity
    private let currentScope: @MainActor () -> NativeIpadVoiceScope?
    private let foreground: @MainActor () -> Bool
    private let permissionGranted: @MainActor () -> Bool
    private let permitRecording: @MainActor () async -> Bool
    private let allowBackground: Bool
    private let protectedDataAvailable: @MainActor () -> Bool
    private let factory: Factory
    private let budgetBytesPerSecond: Double
    private let validate: Validator
    private let finalizationNow: @MainActor () -> ContinuousClock.Instant
    private var active: Take?
    private var validatingInstance: UUID?

    #if os(iOS)
    private static let systemRoot: Result<NativeIpadVoiceStage.DirectoryIdentity, any Error> = Result {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("mdc-native-voice-capture-v1", isDirectory: true)
        return try NativeIpadVoiceStage.prepareRoot(root, create: true, sweep: true)
    }

    /// The workspace may request microphone permission from its active scene
    /// and keep a recording open when the iPad is locked.
    @available(iOS 17.0, *)
    public convenience init(currentScope: @escaping @MainActor () -> NativeIpadVoiceScope?,
                            foreground: @escaping @MainActor () -> Bool, allowBackground: Bool = false,
                            recovery: NativeIpadVoiceRecovery? = nil,
                            recoveryTarget: @escaping RecoveryTargetProvider = { nil }) throws {
        try self.init(root: Self.systemRoot.get(), currentScope: currentScope,
            foreground: foreground, permissionGranted: { AVAudioApplication.shared.recordPermission == .granted },
            permitRecording: {
                if allowBackground { return await AVAudioApplication.requestRecordPermission() }
                return AVAudioApplication.shared.recordPermission == .granted
            },
            allowBackground: allowBackground, protectedDataAvailable: { UIApplication.shared.isProtectedDataAvailable },
            recovery: recovery, recoveryTarget: recoveryTarget,
            budgetBytesPerSecond: allowBackground ? 8_192 : 32_768,
            factory: { try NativeIpadSystemAudioRecorder(url: $0, allowBackground: allowBackground, emit: $1) })
    }
    #endif

    convenience init(scratchRoot: URL, sweep: Bool = true, currentScope: @escaping @MainActor () -> NativeIpadVoiceScope?,
         foreground: @escaping @MainActor () -> Bool, permissionGranted: @escaping @MainActor () -> Bool,
         allowBackground: Bool = false, recovery: NativeIpadVoiceRecovery? = nil,
         recoveryTarget: @escaping RecoveryTargetProvider = { nil },
         budgetBytesPerSecond: Double = 32_768,
         finalizationNow: @escaping @MainActor () -> ContinuousClock.Instant = { .now },
         validate: @escaping Validator = { try $0.confirmPlayable(maximumDuration: $1, byteLimit: $2) },
         factory: @escaping Factory) throws {
        try self.init(root: NativeIpadVoiceStage.prepareRoot(scratchRoot, create: false, sweep: sweep),
                      currentScope: currentScope, foreground: foreground, permissionGranted: permissionGranted,
                      allowBackground: allowBackground, recovery: recovery, recoveryTarget: recoveryTarget,
                      budgetBytesPerSecond: budgetBytesPerSecond, finalizationNow: finalizationNow, validate: validate, factory: factory)
    }

    private init(root: NativeIpadVoiceStage.DirectoryIdentity,
                 currentScope: @escaping @MainActor () -> NativeIpadVoiceScope?,
                 foreground: @escaping @MainActor () -> Bool, permissionGranted: @escaping @MainActor () -> Bool,
                 permitRecording: (@MainActor () async -> Bool)? = nil,
                 allowBackground: Bool = false,
                 protectedDataAvailable: @escaping @MainActor () -> Bool = { true },
                 recovery: NativeIpadVoiceRecovery? = nil,
                 recoveryTarget: @escaping RecoveryTargetProvider = { nil },
                 budgetBytesPerSecond: Double = 32_768,
                 finalizationNow: @escaping @MainActor () -> ContinuousClock.Instant = { .now },
                 validate: @escaping Validator = { try $0.confirmPlayable(maximumDuration: $1, byteLimit: $2) },
                 factory: @escaping Factory) throws {
        try root.requireStillOwned()
        self.root = root
        self.currentScope = currentScope
        self.foreground = foreground
        self.permissionGranted = permissionGranted
        self.permitRecording = permitRecording ?? { permissionGranted() }
        self.allowBackground = allowBackground
        self.protectedDataAvailable = protectedDataAvailable
        self.recovery = recovery
        self.recoveryTarget = recoveryTarget
        self.factory = factory
        self.budgetBytesPerSecond = budgetBytesPerSecond
        self.validate = validate
        self.finalizationNow = finalizationNow
    }

    deinit {
        if let take = active {
            Task { @MainActor in
                take.monitor?.cancel()
                take.timeout?.cancel()
                take.validationWorker?.cancel()
                take.validationReply?.resume(throwing: CancellationError())
                take.validationReply = nil
                take.backend.stop()
                if !take.stage.isRecoverable { try? take.stage.cleanup() }
                take.waiter?.resume(throwing: CancellationError())
                take.waiter = nil
            }
        }
    }

    public func requestPermission() async -> Bool {
        guard foreground() else { return false }
        return await permitRecording()
    }

    public func begin(id: UUID, scope: NativeIpadVoiceScope, durationLimit: Duration, byteLimit: Int,
                      onEnded: @escaping @MainActor @Sendable (UUID, NativeIpadVoiceRecorderEnd) -> Void = { _, _ in }) throws {
        try Task.checkCancellation()
        guard active == nil, validatingInstance == nil, !scope.owner.isEmpty, foreground(), permissionGranted(), currentScope() == scope,
              durationLimit > .zero, durationLimit <= NativeIpadVoiceCapture.maximumDuration,
              (32_769...NativeIpadVoiceCapture.maximumByteCount).contains(byteLimit) else { throw Failure.unavailable }
        let parts = durationLimit.components
        let maximum = Double(parts.seconds) + Double(parts.attoseconds) / 1e18
        // Add an encoding and container allowance beyond the fixed AAC bitrate.
        // The size watchdog independently enforces the hard limit.
        let stopAfter = min(maximum - 0.1, Double(byteLimit - 32_768) / budgetBytesPerSecond)
        guard stopAfter.isFinite, stopAfter > 0 else { throw Failure.limitExceeded }
        let instance = UUID()
        let stage: NativeIpadVoiceStage
        if let recovery {
            guard let (installation, target) = recoveryTarget(), installation.partition == scope.owner,
                  UUID(uuidString: installation.device.id) == scope.installation,
                  UUID(uuidString: target.contextID) == scope.context else { throw Failure.unavailable }
            stage = try recovery.begin(scope: installation, target: target, id: instance)
        } else {
            stage = try NativeIpadVoiceStage(root: root, id: instance)
        }
        let backend: any NativeIpadAudioRecorderBackend
        do {
            backend = try factory(stage.url) { [weak self] in self?.receive($0, id: id, instance: instance) }
        } catch { try? stage.cleanup(); throw error }
        let take = Take(id: id, instance: instance, scope: scope, stage: stage, backend: backend, durationLimit: maximum,
                        byteLimit: byteLimit, stop: .seconds(stopAfter), onEnded: onEnded)
        active = take
        do {
            try stage.restrictFile(whileOpen: allowBackground)
            try backend.prepare()
            try stage.restrictFile(whileOpen: allowBackground)
            try require(take)
            guard !take.completed, backend.start(forDuration: stopAfter), active === take else { throw Failure.unavailable }
            try require(take)
            try stage.requireProtected(whileOpen: allowBackground)
            take.monitor = Task { @MainActor [weak self, weak take] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                    guard !Task.isCancelled, let self, let take, self.active === take else { return }
                    do {
                        try self.require(take)
                        guard self.protectedDataAvailable() else { continue }
                        let bytes = try take.stage.size(whileOpen: self.allowBackground)
                        guard bytes <= take.byteLimit else { throw Failure.limitExceeded }
                        if !take.reachedStop, !take.completed,
                           ContinuousClock.now >= take.deadline || bytes >= take.byteLimit - 32_768 {
                            take.limitStop = true
                            self.armCompletionTimeout(take)
                            self.stop(take)
                        }
                    } catch { self.fail(take, error: error); return }
                }
            }
        } catch {
            abandon(take, error: error)
            throw error
        }
    }

    public func progress(id: UUID) throws -> NativeIpadVoiceProgress {
        guard let take = active, take.id == id, !take.saved else { throw Failure.unavailable }
        do {
            try require(take)
            let bytes = try take.stage.size(whileOpen: allowBackground)
            guard bytes <= take.byteLimit else { throw Failure.limitExceeded }
            let level = take.completed ? 0 : take.backend.level()
            return .init(byteCount: bytes, level: level.isFinite ? min(1, max(0, level)) : 0)
        } catch {
            abandon(take, error: error)
            throw error
        }
    }

    public func finish(id: UUID) async throws -> NativeIpadVoiceArtifact {
        guard let take = active, take.id == id, !take.finishing, !take.saved else { throw Failure.unavailable }
        take.finishing = true
        do {
            try require(take)
            try take.stage.requireProtected(whileOpen: allowBackground)
            if !take.completed {
                let instance = take.instance
                try await withTaskCancellationHandler {
                    try await withCheckedThrowingContinuation { (reply: CheckedContinuation<Void, any Error>) in
                        guard !Task.isCancelled, active === take else {
                            reply.resume(throwing: CancellationError())
                            return
                        }
                        take.waiter = reply
                        armCompletionTimeout(take)
                        stop(take)
                    }
                } onCancel: { [weak self] in
                    Task { @MainActor [weak self] in
                        guard let self, let current = self.active, current.id == id, current.instance == instance else { return }
                        self.abandon(current, error: CancellationError())
                    }
                }
            }
            try require(take)
            take.monitor?.cancel()
            take.monitor = nil
            try take.stage.restrictFile()
            let validation = try await validateMedia(take)
            try require(take)
            try take.stage.requireProtected()
            guard validation.bytes == (try take.stage.size()) else { throw Failure.invalidMedia }
            take.saved = true
            take.monitor?.cancel()
            take.monitor = nil
            return .init(byteCount: validation.bytes, contentType: "audio/mp4", durationMs: validation.durationMs)
        } catch {
            let canRecover = take.completed && !(error is CancellationError) && error as? Failure != .invalidMedia
            abandon(take, error: error, recover: canRecover)
            throw error
        }
    }

    /// Only the native queue can adopt this protected artifact. The app
    /// releases the original only after committing its corresponding job.
    public func savedFileURL(id: UUID) throws -> URL {
        guard let take = active, take.id == id, take.saved else { throw Failure.unavailable }
        try require(take)
        try take.stage.requireProtected()
        return take.stage.url
    }

    public func discard(id: UUID) {
        guard let take = active, take.id == id else { return }
        abandon(take, error: CancellationError())
    }

    private func require(_ take: Take) throws {
        try Task.checkCancellation()
        guard active === take, (allowBackground || foreground()), currentScope() == take.scope else { throw CancellationError() }
    }

    private func stop(_ take: Take) {
        guard !take.reachedStop else { return }
        take.reachedStop = true
        take.backend.stop()
    }

    private func receive(_ event: NativeIpadAudioRecorderEvent, id: UUID, instance: UUID) {
        guard let take = active, take.id == id, take.instance == instance, !take.completed else { return }
        do {
            try require(take)
            guard case .completed(success: true) = event,
                  take.expiresAt.map({ finalizationNow() < $0 }) ?? true else { throw Failure.unavailable }
            let spontaneousLimit = !take.reachedStop &&
                ContinuousClock.now >= take.deadline.advanced(by: .milliseconds(-100))
            guard take.reachedStop || spontaneousLimit else { throw Failure.unavailable }
            take.completed = true
            take.timeout?.cancel()
            take.timeout = nil
            take.expiresAt = nil
            let waiter = take.waiter
            take.waiter = nil
            waiter?.resume()
            if !take.finishing && (take.limitStop || spontaneousLimit) { take.onEnded(id, .limitReached) }
        } catch { fail(take, error: error, recover: true) }
    }

    private func validateMedia(_ take: Take) async throws -> ValidatedMedia {
        let instance = take.instance
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (reply: CheckedContinuation<ValidatedMedia, any Error>) in
                guard !Task.isCancelled, active === take, validatingInstance == nil else {
                    reply.resume(throwing: CancellationError())
                    return
                }
                validatingInstance = instance
                take.validationReply = reply
                let stage = take.stage
                let durationLimit = take.durationLimit
                let byteLimit = take.byteLimit
                // AV parsing and decoding may block; the actor's recovery
                // remains independent and can remove the published path.
                take.validationWorker = Task.detached { [validate, weak self] in
                    let result: Result<ValidatedMedia, any Error>
                    do { result = .success(try await validate(stage, durationLimit, byteLimit)) }
                    catch { result = .failure(error) }
                    await self?.didValidate(instance: instance, result: result)
                }
                armCompletionTimeout(take)
            }
        } onCancel: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, let current = self.active, current.instance == instance else { return }
                self.abandon(current, error: CancellationError())
            }
        }
    }

    private func didValidate(instance: UUID, result: Result<ValidatedMedia, any Error>) {
        guard validatingInstance == instance else { return }
        validatingInstance = nil
        guard let take = active, take.instance == instance else { return }
        guard let expiresAt = take.expiresAt, finalizationNow() < expiresAt else {
            fail(take, error: Failure.unavailable)
            return
        }
        take.timeout?.cancel()
        take.timeout = nil
        take.expiresAt = nil
        take.validationWorker = nil
        let reply = take.validationReply
        take.validationReply = nil
        reply?.resume(with: result)
    }

    private func armCompletionTimeout(_ take: Take) {
        guard take.timeout == nil else { return }
        let expiresAt = finalizationNow().advanced(by: .seconds(3))
        take.expiresAt = expiresAt
        take.timeout = Task { @MainActor [weak self, weak take] in
            do { try await Task.sleep(until: expiresAt, clock: .continuous) } catch { return }
            if let self, let take { self.fail(take, error: Failure.unavailable, recover: take.completed) }
        }
    }

    private func fail(_ take: Take, error: any Error, recover: Bool = false) {
        guard active === take else { return }
        let notifyCore = !take.finishing && !take.saved
        abandon(take, error: error, recover: recover)
        if notifyCore { take.onEnded(take.id, .failed) }
    }

    private func abandon(_ take: Take, error: any Error, recover: Bool = false) {
        guard active === take else { return }
        active = nil
        take.monitor?.cancel()
        take.timeout?.cancel()
        take.validationWorker?.cancel()
        take.validationWorker = nil
        let validationReply = take.validationReply
        take.validationReply = nil
        stop(take)
        if recover, take.stage.isRecoverable, currentScope() == take.scope {
            if protectedDataAvailable() { try? take.stage.restrictFile() }
        } else {
            try? take.stage.cleanup()
        }
        let waiter = take.waiter
        take.waiter = nil
        waiter?.resume(throwing: error)
        validationReply?.resume(throwing: error)
    }
}
