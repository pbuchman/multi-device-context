import Foundation
import XCTest
@testable import MdcSessionCore

final class WorkspaceCacheTests: XCTestCase {
    @MainActor func testReopenAndScopeIsolation() async throws {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: path) }
        let payload = Data("private".utf8)
        do {
            let store = try NativeIpadWorkspaceStore(directory: path)
            try store.cache(scope: "one-all-2", key: "contexts", data: payload)
            for i in 1...33 { try store.cache(scope: "one-all-2", key: String(i), data: payload) }
            try store.saveDraft(scope: "one", contextID: nil, value: .init(text: "draft", code: false))
        }
        let reopened = try NativeIpadWorkspaceStore(directory: path)
        XCTAssertEqual(try reopened.cached(scope: "one-all-2", key: "contexts"), payload)
        XCTAssertNil(try reopened.cached(scope: "one-own-3", key: "contexts"))
        XCTAssertNil(try reopened.cached(scope: "two-all-2", key: "contexts"))
        XCTAssertNil(try reopened.cached(scope: "one-all-2", key: "1"))
        XCTAssertEqual(try reopened.cached(scope: "one-all-2", key: "2"), payload)
        try reopened.invalidateCache(scope: "one-all-2")
        XCTAssertNil(try reopened.cached(scope: "one-all-2", key: "contexts"))
        XCTAssertEqual(try reopened.draft(scope: "one", contextID: nil)?.text, "draft")
    }
}
