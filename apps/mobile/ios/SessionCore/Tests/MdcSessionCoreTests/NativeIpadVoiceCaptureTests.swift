import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeIpadVoiceCaptureTests: XCTestCase {
    func testSpeechMeterShowsQuietSpeechAboveTheMinimumBarHeight() {
        for power in [Double.nan, .infinity, -.infinity, -160, -60] {
            XCTAssertEqual(NativeIpadVoiceProgress.meterLevel(decibels: power), 0)
        }
        let quiet = NativeIpadVoiceProgress.meterLevel(decibels: -48)
        XCTAssertGreaterThan(quiet, 0.09)
        XCTAssertLessThan(quiet, NativeIpadVoiceProgress.meterLevel(decibels: -33))
        XCTAssertEqual(NativeIpadVoiceProgress.meterLevel(decibels: -33), 0.5)
        XCTAssertEqual(NativeIpadVoiceProgress.meterLevel(decibels: -6), 1)
        XCTAssertEqual(NativeIpadVoiceProgress.meterLevel(decibels: 0), 1)
    }

    func testPermissionDenyAndLatePermissionAfterSignOutNeverBegin() async {
        let f = VoiceFixture()
        f.driver.permission = false
        do {
            try await f.capture.start()
            XCTFail("Denied microphone started")
        } catch { XCTAssertEqual(error as? NativeIpadVoiceCapture.Failure, .permissionDenied) }
        XCTAssertEqual(f.driver.started.count, 0)
        XCTAssertEqual(f.capture.snapshot().phase, .idle)

        f.driver.waitPermission = true
        let pending = Task { @MainActor in try await f.capture.start() }
        await waitUntil { f.driver.permissionWaiter != nil }
        f.scope = nil
        f.capture.invalidate()
        f.scope = VoiceFixture.makeScope(generation: 2)
        do { try await f.capture.start(); XCTFail("Overlapping microphone permission prompt") }
        catch { XCTAssertEqual(error as? NativeIpadVoiceCapture.Failure, .busy) }
        f.driver.permissionWaiter?.resume(returning: true)
        do {
            try await pending.value
            XCTFail("Stale microphone permission started")
        } catch { XCTAssertEqual(error as? NativeIpadVoiceCapture.Failure, .notAuthorized) }
        XCTAssertEqual(f.driver.started.count, 0)
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
    }

    func testStopSavesBoundedMetadataAndCancelDiscardsWithoutOverwriting() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        f.clock.time = .milliseconds(1234)
        f.driver.progress = .init(byteCount: 800, level: 4)
        let progress = await f.capture.sample()
        XCTAssertEqual(progress.phase, .recording)
        XCTAssertEqual(progress.elapsedMs, 1234)
        XCTAssertEqual(progress.level, 1)
        let record = try await f.capture.stopAndSave(id: try XCTUnwrap(progress.id))
        XCTAssertEqual(record.durationMs, 1234)
        XCTAssertEqual(record.byteCount, 800)
        XCTAssertEqual(record.contentType, "audio/mp4")
        XCTAssertEqual(f.capture.snapshot().phase, .saved)
        do { try await f.capture.start(); XCTFail("Overwrote saved take") }
        catch { XCTAssertEqual(error as? NativeIpadVoiceCapture.Failure, .busy) }
        f.capture.enteredBackground()
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
        XCTAssertEqual(f.driver.discarded, [])
        f.capture.enteredForeground()
        XCTAssertEqual(f.capture.snapshot().recording, record)
        f.capture.cancel(id: record.id)
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
        XCTAssertEqual(f.driver.discarded, [record.id])
    }

    func testTwoHourTimerFinalizesWithoutAnyUIProgressPoll() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        await waitUntil { f.clock.deadlines == [.seconds(7200)] }
        f.driver.artifact = .init(byteCount: 800, contentType: "audio/mp4", durationMs: 7_200_000)
        f.clock.time = .seconds(7201)
        await waitUntil { f.capture.snapshot().phase == .saved }
        XCTAssertEqual(f.capture.snapshot().recording?.durationMs, 7_200_000)
        XCTAssertEqual(f.driver.finished.count, 1)
    }

    func testBytesAndCorruptOrEmptyFinalizationAreFailClosed() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        XCTAssertEqual(f.driver.maximums, [104_857_600])
        XCTAssertEqual(f.driver.durationLimits, [.seconds(7200)])
        f.clock.time = .seconds(1)
        f.driver.progress = .init(byteCount: 104_857_600, level: .nan)
        f.driver.artifact = .init(byteCount: 104_857_601, contentType: "audio/mp4", durationMs: 1_234)
        let overLimit = await f.capture.sample()
        XCTAssertEqual(overLimit.phase, .idle)
        XCTAssertEqual(f.driver.discarded.count, 1)
        for artifact in [NativeIpadVoiceArtifact(byteCount: 0, contentType: "audio/mp4", durationMs: 1_234), .init(byteCount: 42, contentType: "text/plain", durationMs: 1_234)] {
            try await f.capture.start()
            f.clock.time += .seconds(1)
            f.driver.artifact = artifact
            let id = try XCTUnwrap(f.capture.snapshot().id)
            do { _ = try await f.capture.stopAndSave(id: id); XCTFail("Unsafe artifact passed") }
            catch { XCTAssertEqual(error as? NativeIpadVoiceCapture.Failure, .invalidRecording) }
            XCTAssertEqual(f.capture.snapshot().phase, .idle)
        }
    }

    func testInterruptionBackgroundAndOwnerSwitchDiscardOldGeneration() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        f.capture.interrupted()
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
        try await f.capture.start()
        f.capture.enteredBackground()
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
        do { try await f.capture.start(); XCTFail("Background started the microphone") }
        catch { XCTAssertEqual(error as? NativeIpadVoiceCapture.Failure, .notAuthorized) }
        f.capture.enteredForeground()
        try await f.capture.start()
        f.driver.waitFinish = true
        f.clock.time = .seconds(2)
        let savingID = try XCTUnwrap(f.capture.snapshot().id)
        let saving = Task { @MainActor in try await f.capture.stopAndSave(id: savingID) }
        await waitUntil { f.driver.finishWaiter != nil }
        let abandoned = f.driver.started.last!
        f.scope = VoiceFixture.makeScope(generation: 2, owner: "fixture-owner-two")
        f.capture.invalidate()
        try await f.capture.start()
        f.driver.finishWaiter?.resume(returning: .init(byteCount: 700, contentType: "audio/mp4", durationMs: 1_234))
        do { _ = try await saving.value; XCTFail("Late old-owner save was admitted") }
        catch { XCTAssertEqual(error as? NativeIpadVoiceCapture.Failure, .notAuthorized) }
        XCTAssertEqual(f.capture.snapshot().phase, .recording)
        XCTAssertNotEqual(f.capture.snapshot().id, abandoned)
        await waitUntil { f.driver.discarded.filter { $0 == abandoned }.count == 2 }
        XCTAssertEqual(f.driver.discarded.filter { $0 == abandoned }.count, 2)
        f.capture.cancel(id: abandoned)
        XCTAssertEqual(f.capture.snapshot().phase, .recording)
        f.capture.cancel(id: try XCTUnwrap(f.capture.snapshot().id))
    }

    func testScopeLossInvalidatesWithoutPublishingOrStoppingAnyNewTake() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        let old = try XCTUnwrap(f.capture.snapshot().id)
        f.scope = nil
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
        XCTAssertEqual(f.driver.discarded, [old])
        f.scope = VoiceFixture.makeScope(generation: 2)
        try await f.capture.start()
        let current = try XCTUnwrap(f.capture.snapshot().id)
        f.clock.time = .seconds(1)
        do { _ = try await f.capture.stopAndSave(id: old); XCTFail("Stale stop controls a new take") }
        catch { XCTAssertEqual(error as? NativeIpadVoiceCapture.Failure, .busy) }
        XCTAssertEqual(f.capture.snapshot().id, current)
        XCTAssertTrue(f.driver.finished.isEmpty)
        f.capture.cancel(id: current)
    }

    func testCancellingStopTaskDiscardsHeldFinishAndDoesNotTouchReplacement() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        let old = try XCTUnwrap(f.capture.snapshot().id)
        f.clock.time = .seconds(2)
        f.driver.waitFinish = true
        var outcome: String?
        let stop = Task { @MainActor in
            do { _ = try await f.capture.stopAndSave(id: old); outcome = "saved" }
            catch { outcome = String(describing: error) }
        }
        await waitUntil { f.driver.finishWaiter != nil }
        stop.cancel()
        await waitUntil { outcome != nil }
        XCTAssertEqual(outcome, "cancelled")
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
        XCTAssertEqual(f.driver.discarded, [old])
        // Always release the deliberately uncooperative driver, even on RED.
        guard f.capture.snapshot().phase == .idle else {
            f.driver.finishWaiter?.resume(returning: f.driver.artifact)
            await stop.value
            return
        }
        try await f.capture.start()
        let replacement = try XCTUnwrap(f.capture.snapshot().id)
        f.driver.finishWaiter?.resume(returning: f.driver.artifact)
        await stop.value
        await waitUntil { f.driver.discarded.count == 2 }
        XCTAssertEqual(f.driver.discarded, [old, old])
        XCTAssertEqual(f.capture.snapshot().id, replacement)
        XCTAssertNil(f.capture.snapshot().recording)
        f.capture.cancel(id: replacement)
    }

    func testMonotonicFinalizationDeadlineDiscardsHeldFinishAndRejectsLateArtifact() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        let old = try XCTUnwrap(f.capture.snapshot().id)
        f.clock.time = .seconds(2)
        f.driver.waitFinish = true
        var outcome: String?
        let stop = Task { @MainActor in
            do { _ = try await f.capture.stopAndSave(id: old); outcome = "saved" }
            catch { outcome = String(describing: error) }
        }
        await waitUntil { f.driver.finishWaiter != nil }
        f.clock.time = .seconds(20)
        await waitUntil { outcome != nil }
        XCTAssertEqual(outcome, "timedOut")
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
        XCTAssertEqual(f.driver.discarded, [old])
        guard f.capture.snapshot().phase == .idle else {
            f.driver.finishWaiter?.resume(returning: f.driver.artifact)
            await stop.value
            return
        }
        try await f.capture.start()
        let replacement = try XCTUnwrap(f.capture.snapshot().id)
        f.driver.finishWaiter?.resume(returning: f.driver.artifact)
        await stop.value
        await waitUntil { f.driver.discarded.count == 2 }
        XCTAssertEqual(f.driver.discarded, [old, old])
        XCTAssertEqual(f.capture.snapshot().id, replacement)
        XCTAssertNil(f.capture.snapshot().recording)
        f.capture.cancel(id: replacement)
    }

    func testNativeQuotaEndUsesBoundedFinalizationAndMeasuredDurationWithoutProgressPoll() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        let id = try XCTUnwrap(f.capture.snapshot().id)
        f.clock.time = .seconds(120)
        f.driver.artifact = .init(byteCount: 6_400, contentType: "audio/mp4", durationMs: 108_250)
        f.driver.end(id, as: .limitReached)
        f.driver.end(id, as: .limitReached)
        await waitUntil { f.capture.snapshot().phase == .saved }
        XCTAssertEqual(f.driver.finished, [id])
        XCTAssertEqual(f.capture.snapshot().recording?.durationMs, 108_250)
        XCTAssertEqual(f.capture.snapshot().elapsedMs, 108_250)
    }

    func testDelayedOrRevokedNativeEndCannotAffectReplacementOrFinishUnauthorizedTake() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        let old = try XCTUnwrap(f.capture.snapshot().id)
        f.capture.invalidate()
        f.scope = VoiceFixture.makeScope(generation: 2)
        try await f.capture.start()
        let current = try XCTUnwrap(f.capture.snapshot().id)
        f.clock.time = .seconds(60)
        f.driver.end(old, as: .limitReached)
        f.driver.end(old, as: .limitReached, reporting: current)
        f.driver.end(old, as: .failed, reporting: current)
        try await Task.sleep(for: .milliseconds(5))
        XCTAssertEqual(f.capture.snapshot().id, current)
        XCTAssertEqual(f.capture.snapshot().phase, .recording)
        f.scope = nil
        f.driver.end(current, as: .limitReached)
        await waitUntil { f.driver.discarded.contains(current) }
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
        XCTAssertTrue(f.driver.finished.isEmpty)
    }

    func testExplicitStopRequiresBoundedMeasuredAudioEvenWhenMonotonicTimeElapsed() async throws {
        let f = VoiceFixture()
        for duration in [0, -1, 7_200_001] {
            try await f.capture.start()
            let id = try XCTUnwrap(f.capture.snapshot().id)
            f.clock.time += .seconds(1)
            f.driver.artifact = .init(byteCount: 800, contentType: "audio/mp4", durationMs: duration)
            do { _ = try await f.capture.stopAndSave(id: id); XCTFail("Wall clock passed unverified media") }
            catch { XCTAssertEqual(error as? NativeIpadVoiceCapture.Failure, .invalidRecording) }
            XCTAssertEqual(f.capture.snapshot().phase, .idle)
        }
    }

    func testNativeFailureWhileFinishingDiscardsAndIgnoresLateArtifact() async throws {
        let f = VoiceFixture()
        try await f.capture.start()
        let id = try XCTUnwrap(f.capture.snapshot().id)
        f.clock.time = .seconds(2)
        f.driver.waitFinish = true
        var failure: NativeIpadVoiceCapture.Failure?
        let stop = Task { @MainActor in
            do { _ = try await f.capture.stopAndSave(id: id) }
            catch { failure = error as? NativeIpadVoiceCapture.Failure }
        }
        await waitUntil { f.driver.finishWaiter != nil }
        f.driver.end(id, as: .failed)
        await waitUntil { failure != nil }
        XCTAssertEqual(failure, .unavailable)
        XCTAssertEqual(f.capture.snapshot().phase, .idle)
        XCTAssertEqual(f.driver.discarded, [id])
        f.driver.finishWaiter?.resume(returning: f.driver.artifact)
        await stop.value
        await waitUntil { f.driver.discarded.count == 2 }
        XCTAssertNil(f.capture.snapshot().recording)
    }

    private func waitUntil(_ predicate: @MainActor () -> Bool) async {
        for _ in 0..<300 {
            if predicate() { return }
            try? await Task.sleep(for: .milliseconds(2))
        }
        XCTFail("Synthetic capture did not reach expected state")
    }
}

@MainActor private final class VoiceFixture {
    var scope: NativeIpadVoiceScope? = makeScope(generation: 1)
    let driver = VoiceDriverFixture()
    let clock = VoiceClockFixture()
    lazy var capture: NativeIpadVoiceCapture = {
        let model = NativeIpadVoiceCapture(driver: driver, clock: clock, currentScope: { [weak self] in self?.scope })
        model.enteredForeground()
        return model
    }()
    static func makeScope(generation: UInt64, owner: String = "fixture-owner") -> NativeIpadVoiceScope {
        .init(owner: owner, installation: UUID(uuidString: "11111111-1111-4111-8111-111111111111")!,
              context: UUID(uuidString: "22222222-2222-4222-8222-222222222222")!, generation: generation)
    }
}

@MainActor private final class VoiceDriverFixture: NativeIpadVoiceCaptureDriver {
    var permission = true
    var waitPermission = false
    var permissionWaiter: CheckedContinuation<Bool, Never>?
    var waitFinish = false
    var finishWaiter: CheckedContinuation<NativeIpadVoiceArtifact, Never>?
    var started: [UUID] = []
    var endings: [UUID: @MainActor @Sendable (UUID, NativeIpadVoiceRecorderEnd) -> Void] = [:]
    func end(_ id: UUID, as outcome: NativeIpadVoiceRecorderEnd, reporting claimedID: UUID? = nil) {
        endings[id]?(claimedID ?? id, outcome)
    }
    var maximums: [Int] = []
    var durationLimits: [Duration] = []
    var finished: [UUID] = []
    var discarded: [UUID] = []
    var progress = NativeIpadVoiceProgress(byteCount: 800, level: 0)
    var artifact = NativeIpadVoiceArtifact(byteCount: 800, contentType: "audio/mp4", durationMs: 1_234)
    func requestPermission() async -> Bool {
        guard waitPermission else { return permission }
        return await withCheckedContinuation { permissionWaiter = $0 }
    }
    func begin(id: UUID, scope: NativeIpadVoiceScope, durationLimit: Duration, byteLimit: Int,
               onEnded: @escaping @MainActor @Sendable (UUID, NativeIpadVoiceRecorderEnd) -> Void) throws {
        endings[id] = onEnded
        started.append(id)
        maximums.append(byteLimit)
        durationLimits.append(durationLimit)
    }
    func progress(id: UUID) throws -> NativeIpadVoiceProgress { progress }
    func finish(id: UUID) async throws -> NativeIpadVoiceArtifact {
        finished.append(id)
        guard waitFinish else { return artifact }
        return await withCheckedContinuation { finishWaiter = $0 }
    }
    func discard(id: UUID) { discarded.append(id) }
}

@MainActor private final class VoiceClockFixture: NativeIpadVoiceClock {
    var time: Duration = .zero
    var deadlines: [Duration] = []
    var now: Duration { time }
    func sleep(until deadline: Duration) async throws {
        deadlines.append(deadline)
        while time < deadline { try await Task.sleep(for: .milliseconds(1)) }
    }
}
