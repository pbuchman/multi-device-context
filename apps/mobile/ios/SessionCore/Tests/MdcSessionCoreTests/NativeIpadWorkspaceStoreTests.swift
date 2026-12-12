import Foundation
import XCTest
@testable import MdcSessionCore

final class NativeIpadWorkspaceStoreTests: XCTestCase {
    @MainActor
    func testOrderedQueueAndMatchingDraftSurviveReopen() async throws {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: path) }
        let context = UUID().uuidString.lowercased()
        let id = UUID().uuidString.lowercased()
        let first = try NativeIpadWorkspaceJob(contextID: context,
            command: .send(itemID: id, title: "Test", text: "Draft", code: true, createsContext: true))
        let second = try NativeIpadWorkspaceJob(contextID: context, command: .pin(true))
        do {
            let store = try NativeIpadWorkspaceStore(directory: path)
            try store.saveDraft(scope: "primary", contextID: nil, value: .init(text: "Draft", code: true))
            try store.saveDraft(scope: "other", contextID: nil, value: .init(text: "Unrelated", code: false))
            try store.enqueue(scope: "primary", job: first, preserveDraft: true)
            XCTAssertEqual(try store.draft(scope: "primary", contextID: nil)?.text, "Draft")
            try store.enqueue(scope: "primary", job: first)
            try store.enqueue(scope: "primary", job: second)
        }
        let store = try NativeIpadWorkspaceStore(directory: path)
        XCTAssertNil(try store.draft(scope: "primary", contextID: nil))
        XCTAssertEqual(try store.draft(scope: "other", contextID: nil)?.text, "Unrelated")
        XCTAssertEqual(try store.jobs(scope: "primary"), [first, second])
        XCTAssertTrue(try store.jobs(scope: "other").isEmpty)
        var retry = first
        retry.requiresRetry = true
        retry.attempts = 2
        try store.update(scope: "primary", job: retry)
        XCTAssertEqual(try store.jobs(scope: "primary"), [retry, second])
        XCTAssertEqual(try store.deliveredCount(scope: "primary"), 0)
        try store.complete(scope: "primary", job: retry)
        XCTAssertThrowsError(try store.complete(scope: "primary", job: retry))
        XCTAssertEqual(try store.deliveredCount(scope: "primary"), 1)
        XCTAssertEqual(try store.deliveredCount(scope: "other"), 0)
        XCTAssertEqual(try store.jobs(scope: "primary"), [second])
    }

    @MainActor
    func testVoiceAdoptionPersistsAfterOutboxDelivery() async throws {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: path) }
        let context = UUID().uuidString.lowercased()
        let id = UUID().uuidString.lowercased()
        let metadata = try NativeIpadWorkspaceFile(handle: UUID(), name: "Voice note.m4a", contentType: "audio/mp4", size: 12)
        do {
            let store = try NativeIpadWorkspaceStore(directory: path)
            XCTAssertFalse(try store.hasAdoptedVoice(scope: "primary", itemID: id))
            let job = try NativeIpadWorkspaceJob(contextID: context,
                command: .voice(itemID: id, title: "Synthetic note", file: metadata, durationMS: 200, createsContext: true))
            try store.enqueue(scope: "primary", job: job)
            XCTAssertTrue(try store.hasAdoptedVoice(scope: "primary", itemID: id))
            try store.complete(scope: "primary", job: job)
        }
        let reopened = try NativeIpadWorkspaceStore(directory: path)
        XCTAssertTrue(try reopened.jobs(scope: "primary").isEmpty)
        XCTAssertTrue(try reopened.hasAdoptedVoice(scope: "primary", itemID: id))
        XCTAssertFalse(try reopened.hasAdoptedVoice(scope: "other", itemID: id))
    }
}
