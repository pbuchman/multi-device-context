import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeSessionLifecycleTests: XCTestCase {
    func testLateCompletionFromSignOutCannotPublishOrPersist() async throws {
        let session = NativeSessionLifecycle()
        let attempt = try session.begin()
        session.invalidate()
        let replacement = try session.begin()
        var writes = 0
        XCTAssertThrowsError(try session.complete(attempt) { writes += 1 })
        XCTAssertEqual(writes, 0)
        XCTAssertEqual(session.state, .working)
        try session.complete(replacement) { writes += 1 }
        XCTAssertEqual(writes, 1)
        XCTAssertEqual(session.state, .ready)
    }

    func testCancelledAttemptDoesNotInvalidateReplacement() async throws {
        let session = NativeSessionLifecycle()
        let attempt = try session.begin()
        XCTAssertThrowsError(try session.begin())
        session.cancel(attempt)
        let replacement = try session.begin()
        session.cancel(attempt)
        try session.complete(replacement) {}
        XCTAssertEqual(session.state, .ready)
    }

    func testFailedSecureWriteNeverPublishesReadyAndAttemptCannotReplay() async throws {
        let session = NativeSessionLifecycle()
        let attempt = try session.begin()
        XCTAssertThrowsError(try session.complete(attempt) { throw CocoaError(.fileWriteUnknown) })
        XCTAssertEqual(session.state, .signedOut)
        XCTAssertThrowsError(try session.complete(attempt) { XCTFail("replayed write") })
    }

    func testReentrantPersistenceCannotResetReplacement() async throws {
        let session = NativeSessionLifecycle()
        let attempt = try session.begin()
        var replacement: NativeSessionLifecycle.Attempt?
        XCTAssertThrowsError(try session.complete(attempt) {
            session.invalidate()
            replacement = try session.begin()
        })
        XCTAssertEqual(session.state, .working)
        try session.complete(XCTUnwrap(replacement)) {}
        XCTAssertEqual(session.state, .ready)
    }

    func testAccessSurfaceHasNoCredentialOrIdentifiers() async {
        let state = NativeSessionLifecycle.State.ready
        XCTAssertEqual(state.rawValue, "ready")
        XCTAssertEqual(NativeSessionLifecycle.State.allCases.map(\.rawValue), ["signedOut", "working", "ready"])
    }
}
