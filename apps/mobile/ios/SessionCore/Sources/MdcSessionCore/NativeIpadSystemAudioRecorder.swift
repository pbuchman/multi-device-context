#if os(iOS)
import AVFoundation
import Foundation
import UIKit

@MainActor
final class NativeIpadSystemAudioRecorder: NSObject, NativeIpadAudioRecorderBackend, AVAudioRecorderDelegate {
    // AVAudioSession is process-global. A stale/released adapter cannot
    // deactivate another recorder's session, even across App scenes.
    private static var owner: UUID?
    private let lease = UUID()
    private let url: URL
    private let allowBackground: Bool
    private let emit: @MainActor @Sendable (NativeIpadAudioRecorderEvent) -> Void
    private let session = AVAudioSession.sharedInstance()
    private var recorder: AVAudioRecorder?
    private var activated = false
    private var didReport = false
    private var lifecycle: [any NSObjectProtocol] = []

    init(url: URL, allowBackground: Bool = false, emit: @escaping @MainActor @Sendable (NativeIpadAudioRecorderEvent) -> Void) throws {
        self.url = url
        self.allowBackground = allowBackground
        self.emit = emit
        super.init()
    }

    func prepare() throws {
        guard recorder == nil, !didReport, Self.owner == nil else {
            throw NativeIpadAVFoundationVoice.Failure.unavailable
        }
        Self.owner = lease
        do {
            try session.setCategory(.record, mode: .default, options: [])
            try session.setActive(true)
            activated = true
            let settings: [String: Any] = [
                AVFormatIDKey: kAudioFormatMPEG4AAC,
                AVSampleRateKey: 22_050,
                AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 32_000,
                AVEncoderBitRateStrategyKey: AVAudioBitRateStrategy_Constant,
            ]
            let candidate = try AVAudioRecorder(url: url, settings: settings)
            candidate.delegate = self
            candidate.isMeteringEnabled = true
            guard candidate.prepareToRecord() else { throw NativeIpadAVFoundationVoice.Failure.unavailable }
            recorder = candidate
            observeLifecycle()
        } catch {
            releaseSession()
            throw error
        }
    }

    func start(forDuration duration: TimeInterval) -> Bool {
        guard duration.isFinite, duration > 0 else { return false }
        return recorder?.record(forDuration: duration) ?? false
    }

    func level() -> Double {
        guard let recorder, recorder.isRecording else { return 0 }
        recorder.updateMeters()
        return NativeIpadVoiceProgress.meterLevel(decibels: Double(recorder.averagePower(forChannel: 0)))
    }

    func stop() {
        recorder?.stop()
        releaseSession()
    }

    private func observeLifecycle() {
        let center = NotificationCenter.default
        lifecycle = [
            center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: nil) { [weak self] note in
                guard (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue
                    == AVAudioSession.InterruptionType.began.rawValue else { return }
                Task { @MainActor [weak self] in self?.report(.failed) }
            },
            center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: nil) { [weak self] note in
                guard (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? NSNumber)?.uintValue
                    == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else { return }
                Task { @MainActor [weak self] in self?.report(.failed) }
            },
            center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: session, queue: nil) { [weak self] _ in
                Task { @MainActor [weak self] in self?.report(.failed) }
            },
        ]
        if !allowBackground {
            for name in [UIApplication.willResignActiveNotification, UIScene.willDeactivateNotification] {
                lifecycle.append(center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                    Task { @MainActor [weak self] in self?.report(.failed) }
                })
            }
        }
    }

    private func releaseSession() {
        let center = NotificationCenter.default
        for observer in lifecycle { center.removeObserver(observer) }
        lifecycle.removeAll()
        guard Self.owner == lease else { return }
        if activated {
            activated = false
            try? session.setActive(false, options: [.notifyOthersOnDeactivation])
        }
        Self.owner = nil
    }

    private func report(_ event: NativeIpadAudioRecorderEvent) {
        guard !didReport else { return }
        didReport = true
        if case .failed = event { recorder?.stop() }
        releaseSession()
        emit(event)
    }

    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        Task { @MainActor [weak self] in self?.report(.completed(success: flag)) }
    }

    nonisolated func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: (any Error)?) {
        Task { @MainActor [weak self] in self?.report(.failed) }
    }
}
#endif
