import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeIpadLiveInvalidationTests: XCTestCase {
    func testOnlyAuthoritativeEventsCoalesceAndFirstClosesInitialReadRace() async throws {
        let live = NativeIpadLiveInvalidation(heartbeat: .seconds(1), freshness: .seconds(2), debounce: .milliseconds(5))
        let source = NativeLiveFixture()
        let id = try await live.start(isCurrent: { true }, mayPublishChanges: { true }, authorize: {}) { callback in
            source.register(callback)
        }
        source.notify(.snapshot(fromCache: true, hasPendingWrites: false))
        source.notify(.snapshot(fromCache: false, hasPendingWrites: true))
        source.notify(.snapshot(fromCache: false, hasPendingWrites: false))
        source.notify(.snapshot(fromCache: false, hasPendingWrites: false))
        let first = try await live.next(id)
        XCTAssertEqual(first, .changed)
        source.notify(.unavailable)
        let next = try await live.next(id)
        XCTAssertEqual(next, .unavailable)
        XCTAssertEqual(source.cancels, 1)
    }

    func testReplaceAndPauseNeverDeliverStaleSignals() async throws {
        let live = NativeIpadLiveInvalidation(heartbeat: .milliseconds(30), freshness: .seconds(2), debounce: .milliseconds(5))
        let original = NativeLiveFixture()
        let new = NativeLiveFixture()
        var paused = true
        let revoked: @MainActor () async throws -> Void = { if !paused { throw NativeMdcControlPlane.Failure.denied } }
        let oldID = try await live.start(isCurrent: { true }, mayPublishChanges: { true }, authorize: {}) { original.register($0) }
        let old = Task { @MainActor in try await live.next(oldID) }
        await Task.yield()
        let newID = try await live.start(isCurrent: { true }, mayPublishChanges: { false }, authorize: revoked) { new.register($0) }
        let replaced = try await old.value
        XCTAssertEqual(replaced, .unavailable)
        XCTAssertEqual(original.cancels, 1)
        original.notify(.snapshot(fromCache: false, hasPendingWrites: false))
        new.notify(.snapshot(fromCache: false, hasPendingWrites: false))
        live.stop(oldID)
        let idle = try await live.next(newID)
        XCTAssertEqual(idle, .idle)
        XCTAssertEqual(new.cancels, 0)
        paused = false
        let revokedResult = try await live.next(newID)
        XCTAssertEqual(revokedResult, .unavailable)
        XCTAssertEqual(new.cancels, 1)
    }

    func testHiddenSceneCancelsWaitAndLateCallbackCannotResurrect() async throws {
        let live = NativeIpadLiveInvalidation(heartbeat: .seconds(1), freshness: .seconds(2), debounce: .milliseconds(5))
        let source = NativeLiveFixture()
        var visible = true
        let id = try await live.start(isCurrent: { visible }, mayPublishChanges: { true }, authorize: {}) { source.register($0) }
        let wait = Task { @MainActor in try await live.next(id) }
        await Task.yield()
        visible = false
        live.stopAll()
        let hidden = try await wait.value
        XCTAssertEqual(hidden, .unavailable)
        source.notify(.snapshot(fromCache: false, hasPendingWrites: false))
        let stale = try await live.next(id)
        XCTAssertEqual(stale, .unavailable)
        XCTAssertEqual(source.cancels, 1)
    }
    func testCacheOnlyCannotRefreshAuthorityAndOnlineToCacheClosesEstablishedLease() async throws {
        let live = NativeIpadLiveInvalidation(heartbeat: .milliseconds(50), freshness: .seconds(2), debounce: .milliseconds(5))
        let source = NativeLiveFixture()
        let id = try await live.start(isCurrent: { true }, mayPublishChanges: { true }, authorize: {}) { source.register($0) }
        source.notify(.snapshot(fromCache: true, hasPendingWrites: false))
        source.notify(.snapshot(fromCache: false, hasPendingWrites: true))
        let first = try await live.next(id)
        XCTAssertEqual(first, .unavailable)
        XCTAssertEqual(source.cancels, 1)
        let replacement = try await live.start(isCurrent: { true }, mayPublishChanges: { true }, authorize: {}) { source.register($0) }
        source.notify(.snapshot(fromCache: false, hasPendingWrites: false))
        let initial = try await live.next(replacement)
        XCTAssertEqual(initial, .changed)
        source.notify(.snapshot(fromCache: true, hasPendingWrites: false))
        let disconnected = try await live.next(replacement)
        XCTAssertEqual(disconnected, .unavailable)
        XCTAssertEqual(source.cancels, 2)
    }

    func testValidHeartbeatDuringShareRetainsDirtyBitWithoutCancellation() async throws {
        let live = NativeIpadLiveInvalidation(heartbeat: .milliseconds(45), freshness: .seconds(2), debounce: .milliseconds(5))
        let source = NativeLiveFixture()
        var sharing = true
        var policyChecks = 0
        let id = try await live.start(isCurrent: { true }, mayPublishChanges: { !sharing }, authorize: {
            policyChecks += 1
        }) { source.register($0) }
        source.notify(.snapshot(fromCache: false, hasPendingWrites: false))
        let dirtyWhileSharing = try await live.next(id)
        XCTAssertEqual(dirtyWhileSharing, .idle)
        XCTAssertEqual(policyChecks, 2)
        XCTAssertEqual(source.cancels, 0)
        sharing = false
        let drained = try await live.next(id)
        XCTAssertEqual(drained, .changed)
        XCTAssertEqual(policyChecks, 3)
        XCTAssertEqual(source.cancels, 0)
        live.stop(id)
    }

}

@MainActor
private final class NativeLiveFixture {
    var cancels = 0
    private var callback: (@MainActor (NativeIpadLiveSignal) -> Void)?
    func register(_ callback: @escaping @MainActor (NativeIpadLiveSignal) -> Void) -> NativeIpadLiveRegistration {
        self.callback = callback
        return NativeIpadLiveRegistration { [weak self] in self?.cancels += 1 }
    }
    func notify(_ signal: NativeIpadLiveSignal) { callback?(signal) }
}
