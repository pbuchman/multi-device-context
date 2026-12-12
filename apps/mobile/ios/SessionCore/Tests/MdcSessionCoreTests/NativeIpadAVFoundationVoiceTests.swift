import AVFoundation
import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeIpadAVFoundationVoiceTests: XCTestCase {
    let owner = NativeIpadVoiceScope(owner: "synthetic-owner", installation: UUID(), context: UUID(), generation: 1)

    func testGenuineSyntheticAACIsPlayableAndExactStageClosesOnDiscard() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        let recorder = try adapter(root, fixture: fixture)
        let id = UUID()
        try recorder.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        let artifact = try await recorder.finish(id: id)
        let file = try XCTUnwrap(fixture.recorder?.url)
        XCTAssertEqual(file.lastPathComponent, "voice.m4a")
        XCTAssertNotNil(UUID(uuidString: file.deletingLastPathComponent().lastPathComponent))
        let attrs = try FileManager.default.attributesOfItem(atPath: file.path)
        XCTAssertEqual((attrs[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        XCTAssertEqual((attrs[.size] as? NSNumber)?.intValue, artifact.byteCount)
        #if os(iOS)
        XCTAssertEqual(try URL(fileURLWithPath: file.path).resourceValues(forKeys: [.fileProtectionKey]).fileProtection,
                       .complete)
        XCTAssertEqual(try file.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)
        #endif
        XCTAssertEqual(artifact.contentType, "audio/mp4")
        let audio = try AVAudioFile(forReading: file)
        let duration = Double(audio.length) / audio.processingFormat.sampleRate
        XCTAssertEqual(duration, 0.25, accuracy: 0.1)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: audio.processingFormat,
                                                    frameCapacity: AVAudioFrameCount(audio.length)))
        try audio.read(into: buffer)
        XCTAssertGreaterThan(buffer.frameLength, 100)
        let pcm = try XCTUnwrap(buffer.floatChannelData?[0])
        XCTAssertGreaterThan((0..<Int(buffer.frameLength)).map { abs(pcm[$0]) }.max() ?? 0, Float(0.01))
        recorder.discard(id: id)
        recorder.discard(id: id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testArtifactWithActualAudioLongerThanLimitIsRejectedNotClamped() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        fixture.seconds = 0.8
        let recorder = try adapter(root, fixture: fixture)
        let id = UUID()
        try recorder.begin(id: id, scope: owner, durationLimit: .milliseconds(500), byteLimit: 2_000_000)
        do {
            _ = try await recorder.finish(id: id)
            XCTFail("oversize media timeline accepted")
        } catch { XCTAssertEqual(error as? NativeIpadAVFoundationVoice.Failure, .invalidMedia) }
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testDiscardDuringFinishResumesOnceAndLateCompletionDoesNotResurrect() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        fixture.holdCompletion = true
        let recorder = try adapter(root, fixture: fixture)
        let id = UUID()
        try recorder.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        let finisher = Task { @MainActor in try await recorder.finish(id: id) }
        let old = try XCTUnwrap(fixture.recorder)
        await old.awaitStop()
        recorder.discard(id: id)
        old.emit(.completed(success: true))
        do { _ = try await finisher.value; XCTFail("cancelled capture returned artifact") }
        catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testOrphanSweepRemovesOnlyPrivateUUIDDirectoriesAndUnauthorizedCaptureNeverStarts() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let orphan = root.appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
        let unrelated = root.appendingPathComponent("preserve-other-data", isDirectory: true)
        try FileManager.default.createDirectory(at: orphan, withIntermediateDirectories: false)
        try FileManager.default.createDirectory(at: unrelated, withIntermediateDirectories: false)
        let fixture = VoiceAdapterFixture()
        fixture.foreground = false
        let recorder = try adapter(root, fixture: fixture)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: unrelated.path))
        XCTAssertThrowsError(try recorder.begin(id: UUID(), scope: owner, durationLimit: .seconds(1), byteLimit: 2_000_000))
        XCTAssertNil(fixture.recorder)
    }

    func testNativeQuotaWatchdogErasesOversizeWithoutUISampling() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        fixture.holdCompletion = true
        let driver = try adapter(root, fixture: fixture)
        try driver.begin(id: UUID(), scope: owner, durationLimit: .seconds(2), byteLimit: 65_536)
        let active = try XCTUnwrap(fixture.recorder)
        XCTAssertEqual(active.configuredDuration, 1)
        try Data(repeating: 0x11, count: 70_000).write(to: active.url)
        for _ in 0..<30 where FileManager.default.fileExists(atPath: active.url.path) {
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: active.url.path))
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testMissingSystemCompletionFailsBoundedlyAndErases() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        fixture.holdCompletion = true
        let driver = try adapter(root, fixture: fixture)
        let id = UUID()
        try driver.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        do {
            _ = try await driver.finish(id: id)
            XCTFail("Missing native callback returned an artifact")
        } catch { XCTAssertEqual(error as? NativeIpadAVFoundationVoice.Failure, .unavailable) }
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testLateCallbackAndDeinitCannotTouchReplacementEvenIfCallerReusesID() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        fixture.holdCompletion = true
        let driver = try adapter(root, fixture: fixture)
        let id = UUID()
        try driver.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        let first = try XCTUnwrap(fixture.recorder)
        let finisher = Task { @MainActor in try await driver.finish(id: id) }
        await first.awaitStop()
        driver.discard(id: id)
        fixture.holdCompletion = false
        try driver.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        let second = try XCTUnwrap(fixture.recorder)
        XCTAssertNotEqual(first.url, second.url)
        do { _ = try await finisher.value; XCTFail("The discarded attempt returned a result") }
        catch { XCTAssertTrue(error is CancellationError) }
        first.emit(.failed)
        XCTAssertTrue(FileManager.default.fileExists(atPath: second.url.path))
        _ = try await driver.finish(id: id)
        driver.discard(id: id)
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testHardLinkedTakeCannotChangeAnotherFilesPermissions() async throws {
        let root = try scratch()
        let outside = try scratch()
        defer { try? FileManager.default.removeItem(at: root); try? FileManager.default.removeItem(at: outside) }
        let sentinel = outside.appendingPathComponent("synthetic-control")
        let manager = FileManager.default
        XCTAssertTrue(manager.createFile(atPath: sentinel.path, contents: Data("keep".utf8),
                                         attributes: [.posixPermissions: 0o644]))
        let fixture = VoiceAdapterFixture()
        fixture.holdCompletion = true
        fixture.prepare = { url in
            try manager.removeItem(at: url)
            try manager.linkItem(at: sentinel, to: url)
        }
        let driver = try adapter(root, fixture: fixture)
        XCTAssertThrowsError(try driver.begin(id: UUID(), scope: owner, durationLimit: .seconds(1), byteLimit: 2_000_000))
        XCTAssertEqual(try Data(contentsOf: sentinel), Data("keep".utf8))
        let originalAttrs = try manager.attributesOfItem(atPath: sentinel.path)
        XCTAssertEqual((originalAttrs[.posixPermissions] as? NSNumber)?.intValue, 0o644)
        XCTAssertEqual(try leftovers(root).count, 1, "Foreign leaf is quarantined, not destructively swept during the take")
    }

    func testNativeQuotaCompletesCoreTakeWithMediaDurationWithoutUserStop() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        let driver = try adapter(root, fixture: fixture, budgetBytesPerSecond: 262_144_000)
        let core = NativeIpadVoiceCapture(driver: driver, clock: NativeIpadMonotonicVoiceClock(),
                                         currentScope: { self.owner })
        core.enteredForeground()
        try await core.start()
        XCTAssertEqual(core.snapshot().phase, .recording)
        for _ in 0..<40 where core.snapshot().phase != .saved {
            try await Task.sleep(for: .milliseconds(50))
        }
        let saved = try XCTUnwrap(core.snapshot().recording)
        let file = try AVAudioFile(forReading: XCTUnwrap(fixture.recorder?.url))
        let actualMs = Int((Double(file.length) / file.processingFormat.sampleRate * 1000).rounded())
        XCTAssertEqual(saved.durationMs, actualMs)
        XCTAssertLessThan(saved.durationMs, 350)
    }

    func testCompletedCoreStageSurvivesBackgroundUntilScopeLoss() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        let driver = try adapter(root, fixture: fixture)
        let core = NativeIpadVoiceCapture(driver: driver, clock: NativeIpadMonotonicVoiceClock(),
                                         currentScope: { fixture.scopeAllowed ? self.owner : nil })
        core.enteredForeground()
        try await core.start()
        let saved = try await core.stopAndSave(id: XCTUnwrap(core.snapshot().id))
        let staged = try XCTUnwrap(fixture.recorder?.url)
        let bytes = try Data(contentsOf: staged)
        fixture.foreground = false
        core.enteredBackground()
        try await Task.sleep(for: .milliseconds(250))
        fixture.foreground = true
        core.enteredForeground()
        XCTAssertEqual(core.snapshot().recording, saved)
        XCTAssertEqual(try Data(contentsOf: staged), bytes)
        fixture.scopeAllowed = false
        XCTAssertEqual(core.snapshot().phase, .idle)
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged.path))
    }

    func testDiscardDoesNotDeleteReplacedTakeDirectory() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        let driver = try adapter(root, fixture: fixture)
        let id = UUID()
        try driver.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        let take = try XCTUnwrap(fixture.recorder?.url).deletingLastPathComponent()
        let displaced = root.appendingPathComponent("displaced")
        let manager = FileManager.default
        try manager.moveItem(at: take, to: displaced)
        try manager.createDirectory(at: take, withIntermediateDirectories: false)
        let sentinel = take.appendingPathComponent("sentinel")
        try Data("keep".utf8).write(to: sentinel)
        driver.discard(id: id)
        XCTAssertEqual(try Data(contentsOf: sentinel), Data("keep".utf8))
    }

    func testRootReplacementCannotBeUsedForAnotherTake() async throws {
        let outer = try scratch()
        let root = outer.appendingPathComponent("stage-root")
        let manager = FileManager.default
        try manager.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? manager.removeItem(at: outer) }
        let fixture = VoiceAdapterFixture()
        let driver = try adapter(root, fixture: fixture)
        let displaced = outer.appendingPathComponent("displaced")
        try manager.moveItem(at: root, to: displaced)
        try manager.createDirectory(at: root, withIntermediateDirectories: false)
        XCTAssertThrowsError(try driver.begin(id: UUID(), scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000))
        XCTAssertNil(fixture.recorder)
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testHeldMediaValidationDoesNotBlockDiscardOrResurrect() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        let barrier = HeldVoiceValidation()
        let driver = try NativeIpadAVFoundationVoice(
            scratchRoot: root, currentScope: { self.owner }, foreground: { true }, permissionGranted: { true },
            validate: { _, _, _ in
                await barrier.wait()
                return (bytes: 2_000, durationMs: 250)
            }
        ) { url, emit in
            let recorder = FixtureAudioRecorder(url: url, seconds: 0.25, holdCompletion: false, emit: emit)
            fixture.recorder = recorder
            return recorder
        }
        let id = UUID()
        try driver.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        let finisher = Task { @MainActor in try await driver.finish(id: id) }
        await barrier.awaitReady()
        let url = try XCTUnwrap(fixture.recorder?.url)
        driver.discard(id: id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        do { _ = try await finisher.value; XCTFail("discarded file validated into a receipt") }
        catch { XCTAssertTrue(error is CancellationError) }
        await barrier.release()
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    #if os(iOS)
    func testFileControlAndClosedSyntheticM4AReadBackCompleteInSameSandbox() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let control = root.appendingPathComponent("control")
        XCTAssertTrue(FileManager.default.createFile(atPath: control.path, contents: nil))
        try NativeStagedFileProtection.protect(control)
        let fixture = VoiceAdapterFixture()
        let driver = try adapter(root, fixture: fixture)
        let id = UUID()
        try driver.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        let m4a = try XCTUnwrap(fixture.recorder?.url)
        func fileClass(_ url: URL) throws -> URLFileProtection? {
            try URL(fileURLWithPath: url.path).resourceValues(forKeys: [.fileProtectionKey]).fileProtection
        }
        XCTAssertEqual(try fileClass(control), .complete)
        XCTAssertEqual(try fileClass(m4a), .complete)
        _ = try await driver.finish(id: id)
        XCTAssertEqual(try fileClass(control), .complete)
        XCTAssertEqual(try fileClass(m4a), .complete)
        driver.discard(id: id)
    }
    #endif

    func testBackgroundTakeFinalizesAfterUnlockAndKeepsProtectedFileDuringSlowValidation() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        let barrier = HeldVoiceValidation()
        let driver = try NativeIpadAVFoundationVoice(
            scratchRoot: root, currentScope: { self.owner }, foreground: { fixture.foreground }, permissionGranted: { true },
            allowBackground: true, validate: { stage, duration, byteLimit in
                await barrier.wait()
                return try stage.confirmPlayable(maximumDuration: duration, byteLimit: byteLimit)
            }
        ) { url, emit in
            let recorder = FixtureAudioRecorder(url: url, seconds: 0.25, holdCompletion: false, emit: emit)
            fixture.recorder = recorder
            return recorder
        }
        let capture = NativeIpadVoiceCapture(driver: driver, clock: NativeIpadMonotonicVoiceClock(),
            currentScope: { self.owner }, allowBackground: true)
        capture.enteredForeground()
        try await capture.start()
        let recordingID = try XCTUnwrap(capture.snapshot().id)
        fixture.foreground = false
        capture.enteredBackground()
        XCTAssertEqual(capture.snapshot().phase, .recording)
        fixture.foreground = true
        capture.enteredForeground()
        let finish = Task { @MainActor in try await capture.stopAndSave(id: recordingID) }
        await barrier.awaitReady()
        try await Task.sleep(for: .milliseconds(260))
        await barrier.release()
        let saved = try await finish.value
        let actual = try driver.savedFileURL(id: saved.id)
        try NativeStagedFileProtection.requireProtected(actual, byteCount: saved.byteCount)
        capture.cancel(id: saved.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: actual.path))
    }

    func testFinalizeRejectsPlayableReplacementLeafAndPreservesBothPaths() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        fixture.holdCompletion = true
        let driver = try adapter(root, fixture: fixture)
        let id = UUID()
        try driver.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        let backend = try XCTUnwrap(fixture.recorder)
        let finisher = Task { @MainActor in try await driver.finish(id: id) }
        await backend.awaitStop()
        let moved = root.appendingPathComponent("outside-take.m4a")
        try FileManager.default.moveItem(at: backend.url, to: moved)
        let replacement = FixtureAudioRecorder(url: backend.url, seconds: 0.25, holdCompletion: false) { _ in }
        replacement.stop()
        try NativeStagedFileProtection.protect(backend.url)
        let replacementBytes = try Data(contentsOf: backend.url)
        XCTAssertGreaterThan(replacementBytes.count, 100)
        backend.emit(.completed(success: true))
        do { _ = try await finisher.value; XCTFail("Replaced playable M4A became a native receipt") }
        catch {}
        XCTAssertEqual(try Data(contentsOf: backend.url), replacementBytes)
        XCTAssertEqual(try Data(contentsOf: moved), Data())
    }

    func testExpiredValidatorCannotWinDeliveryBeforeTheWatchdogIsScheduled() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let fixture = VoiceAdapterFixture()
        let barrier = HeldVoiceValidation()
        let driver = try NativeIpadAVFoundationVoice(
            scratchRoot: root, currentScope: { self.owner }, foreground: { true }, permissionGranted: { true },
            finalizationNow: { .now.advanced(by: fixture.finalizationOffset) },
            validate: { stage, duration, bytes in
                let media = try stage.confirmPlayable(maximumDuration: duration, byteLimit: bytes)
                await barrier.wait()
                return media
            }
        ) { url, emit in FixtureAudioRecorder(url: url, seconds: 0.25, holdCompletion: false, emit: emit) }
        let id = UUID()
        try driver.begin(id: id, scope: owner, durationLimit: .seconds(2), byteLimit: 2_000_000)
        let finisher = Task { @MainActor in try await driver.finish(id: id) }
        await barrier.awaitReady()
        // Leap the decision clock without waking the real watchdog.
        fixture.finalizationOffset = .seconds(4)
        await barrier.release()
        do { _ = try await finisher.value; XCTFail("Expired validation returned a receipt") }
        catch { XCTAssertEqual(error as? NativeIpadAVFoundationVoice.Failure, .unavailable) }
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testInterruptedWorkspaceTakeRecoversOnlyForSameAuthorizedInstallationAndMode() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let journalRoot = root.appendingPathComponent("recovery", isDirectory: true)
        let journal = try NativeIpadVoiceRecovery(directory: journalRoot)
        let fixture = VoiceAdapterFixture()
        let scope = workspaceScope()
        let target = try recoveryTarget()
        let captureScope = NativeIpadVoiceScope(owner: scope.partition, installation: owner.installation,
                                               context: owner.context, generation: 1)
        let driver = try NativeIpadAVFoundationVoice(scratchRoot: root, currentScope: { captureScope },
            foreground: { true }, permissionGranted: { true }, allowBackground: true,
            recovery: journal, recoveryTarget: { (scope, target) }) { url, emit in
                let recorder = FixtureAudioRecorder(url: url, seconds: 0.25, holdCompletion: false, emit: emit)
                fixture.recorder = recorder
                return recorder
            }
        var end: NativeIpadVoiceRecorderEnd?
        let id = UUID()
        try driver.begin(id: id, scope: captureScope, durationLimit: .seconds(2), byteLimit: 2_000_000) { _, value in end = value }
        let interrupted = try XCTUnwrap(fixture.recorder)
        interrupted.emit(.failed)
        XCTAssertEqual(end, .failed)
        XCTAssertTrue(FileManager.default.fileExists(atPath: interrupted.url.path))

        let relaunched = try NativeIpadVoiceRecovery(directory: journalRoot)
        let otherOwner = try await relaunched.review(scope: workspaceScope(partition: String(repeating: "b", count: 64))) { true }
        XCTAssertNil(otherOwner)
        let otherMode = try await relaunched.review(scope: workspaceScope(mode: .own)) { true }
        XCTAssertNil(otherMode)
        let otherInstallation = try await relaunched.review(scope: workspaceScope(deviceID: UUID())) { true }
        XCTAssertNil(otherInstallation)
        let changedVersion = try await relaunched.review(scope: workspaceScope(version: 2)) { true }
        XCTAssertNil(changedVersion)
        do {
            _ = try await relaunched.review(scope: scope) { false }
            XCTFail("Outdated authority returned a recovery candidate")
        } catch { XCTAssertTrue(error is CancellationError) }

        let reviewed = try await relaunched.review(scope: scope) { true }
        let note = try XCTUnwrap(reviewed)
        XCTAssertEqual(note.target, target)
        XCTAssertGreaterThan(note.artifact.durationMs, 0)
        XCTAssertEqual(try relaunched.fileURL(note, scope: scope), interrupted.url)
        XCTAssertThrowsError(try relaunched.fileURL(note, scope: workspaceScope(mode: .own)))
        XCTAssertThrowsError(try relaunched.discard(note, scope: workspaceScope(version: 2)))
        let store = try NativeIpadWorkspaceStore(directory: root.appendingPathComponent("queue"))
        XCTAssertTrue(try store.jobs(scope: scope.partition).isEmpty)
        try relaunched.discard(note, scope: scope)
        XCTAssertFalse(FileManager.default.fileExists(atPath: interrupted.url.path))
    }

    func testAClosedTakeSurvivesProcessRestartUntilChoiceAndCorruptAACDoesNot() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let scope = workspaceScope()
        let target = try recoveryTarget()
        do {
            let journal = try NativeIpadVoiceRecovery(directory: root)
            let stage = try journal.begin(scope: scope, target: target, id: UUID())
            let recorder = FixtureAudioRecorder(url: stage.url, seconds: 0.25, holdCompletion: false, emit: { _ in })
            recorder.stop()
        }
        let restarted = try NativeIpadVoiceRecovery(directory: root)
        let pending = try await restarted.review(scope: scope) { true }
        let note = try XCTUnwrap(pending)
        XCTAssertEqual(note.target.itemID, target.itemID)
        XCTAssertThrowsError(try restarted.begin(scope: scope, target: target, id: UUID())) {
            XCTAssertEqual($0 as? NativeIpadVoiceRecovery.Failure, .pending)
        }
        try restarted.discard(note, scope: scope)
        let incomplete = try restarted.begin(scope: scope, target: target, id: UUID())
        try Data([0, 0, 0, 12, 102, 116, 121, 112, 0, 0, 0, 0]).write(to: incomplete.url)
        let corrupted = try await restarted.review(scope: scope) { true }
        XCTAssertNil(corrupted)
        XCTAssertFalse(FileManager.default.fileExists(atPath: incomplete.url.path))
    }

    func testExplicitDiscardDoesNotOfferRecovery() async throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let journalRoot = root.appendingPathComponent("recovery", isDirectory: true)
        let journal = try NativeIpadVoiceRecovery(directory: journalRoot)
        // The adapter's ordinary scratch directory can be shared with the
        // recovery root only because the journal uses non-UUID namespaces.
        let scope = workspaceScope()
        let target = try recoveryTarget()
        let captureScope = NativeIpadVoiceScope(owner: scope.partition, installation: owner.installation,
                                               context: owner.context, generation: 1)
        let driver = try NativeIpadAVFoundationVoice(scratchRoot: root, currentScope: { captureScope },
            foreground: { true }, permissionGranted: { true }, allowBackground: true,
            recovery: journal, recoveryTarget: { (scope, target) }) { url, emit in
                FixtureAudioRecorder(url: url, seconds: 0.25, holdCompletion: false, emit: emit)
            }
        let id = UUID()
        try driver.begin(id: id, scope: captureScope, durationLimit: .seconds(2), byteLimit: 2_000_000)
        driver.discard(id: id)
        let result = try await journal.review(scope: scope) { true }
        XCTAssertNil(result)
    }

    func testCreatingTakesAcrossManyPolicyChangesPrunesEmptyPartitions() throws {
        let root = try scratch()
        defer { try? FileManager.default.removeItem(at: root) }
        let journal = try NativeIpadVoiceRecovery(directory: root)
        let target = try recoveryTarget()
        for version in 1...10 {
            let stage = try journal.begin(scope: workspaceScope(version: version), target: target, id: UUID())
            try stage.cleanup()
        }
        XCTAssertEqual(try leftovers(root).count, 1)
    }

    private func workspaceScope(partition: String = String(repeating: "a", count: 64), mode: InstallationDevice.Mode = .all,
                                deviceID: UUID? = nil, version: Int = 1) -> NativeIpadWorkspaceScope {
        .init(partition: partition,
              device: .init(id: (deviceID ?? owner.installation).uuidString.lowercased(), name: "Synthetic iPad",
                            platform: "ios", mode: mode, version: version, createdAt: 0, updatedAt: 0),
              epoch: UUID())
    }

    private func recoveryTarget() throws -> NativeIpadVoiceRecovery.Target {
        try .init(contextID: owner.context.uuidString.lowercased(), itemID: UUID().uuidString.lowercased(),
                  title: "Synthetic voice note", createsContext: true)
    }

    private func adapter(_ root: URL, fixture: VoiceAdapterFixture, budgetBytesPerSecond: Double = 32_768) throws -> NativeIpadAVFoundationVoice {
        try .init(scratchRoot: root, currentScope: { self.owner }, foreground: { fixture.foreground }, permissionGranted: { true }, budgetBytesPerSecond: budgetBytesPerSecond) {
            url, emit in
            let recorder = FixtureAudioRecorder(url: url, seconds: fixture.seconds, holdCompletion: fixture.holdCompletion, emit: emit)
            fixture.recorder = recorder
            recorder.prepareHook = fixture.prepare
            return recorder
        }
    }

    private func scratch() throws -> URL {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        return root
    }

    private func leftovers(_ root: URL) throws -> [URL] {
        try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
    }
}

@MainActor private final class VoiceAdapterFixture {
    var recorder: FixtureAudioRecorder?
    var prepare: (@MainActor (URL) throws -> Void)?
    var seconds = 0.25
    var holdCompletion = false
    var foreground = true
    var scopeAllowed = true
    var finalizationOffset: Duration = .zero
}

@MainActor private final class FixtureAudioRecorder: NativeIpadAudioRecorderBackend {
    let url: URL
    let seconds: Double
    let holdCompletion: Bool
    let emit: @MainActor (NativeIpadAudioRecorderEvent) -> Void
    var configuredDuration: TimeInterval?
    var prepareHook: (@MainActor (URL) throws -> Void)?
    private var stopped = false
    private var listener: CheckedContinuation<Void, Never>?
    init(url: URL, seconds: Double, holdCompletion: Bool, emit: @escaping @MainActor (NativeIpadAudioRecorderEvent) -> Void) {
        self.url = url
        self.seconds = seconds
        self.holdCompletion = holdCompletion
        self.emit = emit
    }
    func prepare() throws { try prepareHook?(url) }
    func start(forDuration duration: TimeInterval) -> Bool { configuredDuration = duration; return true }
    func level() -> Double { 0.5 }
    func stop() {
        guard !stopped else { return }
        stopped = true
        listener?.resume()
        listener = nil
        guard !holdCompletion else { return }
        do { try writePCM(); emit(.completed(success: true)) }
        catch { emit(.failed) }
    }
    func awaitStop() async {
        if stopped { return }
        await withCheckedContinuation { listener = $0 }
    }
    private func writePCM() throws {
        let format = AVAudioFormat(standardFormatWithSampleRate: 22_050, channels: 1)!
        let frames = AVAudioFrameCount(22_050 * seconds)
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames)!
        buffer.frameLength = frames
        let samples = buffer.floatChannelData![0]
        for index in 0..<Int(frames) { samples[index] = 0.25 * sin(Float(index) / 8) }
        let writer = try AVAudioFile(forWriting: url, settings: [AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 22_050, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32_000])
        try writer.write(from: buffer)
    }
}


private actor HeldVoiceValidation {
    private var ready = false
    private var waiter: CheckedContinuation<Void, Never>?
    private var validator: CheckedContinuation<Void, Never>?

    func wait() async {
        await withCheckedContinuation {
            validator = $0
            ready = true
            waiter?.resume()
            waiter = nil
        }
    }

    func awaitReady() async {
        if ready { return }
        await withCheckedContinuation { waiter = $0 }
    }

    func release() {
        validator?.resume()
        validator = nil
    }
}
