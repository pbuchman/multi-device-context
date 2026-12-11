import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeAttachmentDownloadTests: XCTestCase {
    private let origin = URL(string: "https://mdc.example.test")!
    private let context = "11111111-1111-4111-8111-111111111111"
    private let item = "22222222-2222-4222-8222-222222222222"

    func testNativeBearerAndFixedRouteStageAndDeleteExactBytes() async throws {
        let root = try fixtureRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let expected = URL(string: origin.absoluteString + "/api/contexts/\(context)/items/\(item)/content")!
        let downloader = try NativeAttachmentDownload(origin: origin, scratchRoot: root) { request, head, body in
            XCTAssertEqual(request.url, expected)
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer firebase-fixture")
            XCTAssertFalse(request.httpShouldHandleCookies)
            XCTAssertNil(request.value(forHTTPHeaderField: "Origin"))
            try await head(.init(url: expected, status: 200, length: "4", type: "application/pdf", encoding: nil))
            #if os(iOS)
            let directory = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil).first)
            let url = directory.appendingPathComponent("Fixture.pdf")
            XCTAssertEqual(try url.resourceValues(forKeys: [.fileProtectionKey]).fileProtection, .complete)
            #endif
            try await body(Data([1, 2]))
            try await body(Data([3, 4]))
        }
        let staged = try await downloader.download(item: fixture(), bearer: "firebase-fixture")
        XCTAssertEqual(staged.url.lastPathComponent, "Fixture.pdf")
        XCTAssertEqual(try Data(contentsOf: staged.url), Data([1, 2, 3, 4]))
        #if os(iOS)
        XCTAssertEqual(try URL(fileURLWithPath: staged.url.path).resourceValues(forKeys: [.fileProtectionKey]).fileProtection,
                       .complete)
        #endif
        try staged.cleanup()
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testRejectsUntrustedHeaderOverrunTruncationOrCancellationAndAlwaysCleans() async throws {
        let root = try fixtureRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        for scenario in 0...6 {
            let downloader = try NativeAttachmentDownload(origin: origin, scratchRoot: root) { request, head, body in
                let url = scenario == 0 ? URL(string: "https://redirect.example.test/file") : request.url
                let length = scenario == 1 ? "5" : "4"
                let type = scenario == 2 ? "text/html" : "application/pdf"
                try await head(.init(url: url, status: 200, length: length, type: type, encoding: scenario == 6 ? "gzip" : nil))
                switch scenario {
                case 3: try await body(Data([1, 2, 3, 4, 5]))
                case 4: try await body(Data([1, 2, 3]))
                case 5: try await body(Data([1, 2])); throw CancellationError()
                default: XCTFail("Untrusted headers reached file body")
                }
            }
            do {
                _ = try await downloader.download(item: fixture(), bearer: "firebase-fixture")
                XCTFail("Scenario \(scenario) returned an unsafe staging URL")
            } catch { XCTAssertTrue(try leftovers(root).isEmpty) }
        }
    }

    func testRejectsUnsafeFilenameOrIdentityBeforeRequest() async throws {
        let root = try fixtureRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let downloader = try NativeAttachmentDownload(origin: origin, scratchRoot: root) { _, _, _ in
            XCTFail("Invalid item hit the network")
            throw URLError(.unsupportedURL)
        }
        for value in [fixture(name: "../Fixture.pdf"), fixture(name: ".."), fixture(contextID: "https://elsewhere.test"),
                      fixture(itemID: "x"), fixture(ready: false)] {
            do {
                _ = try await downloader.download(item: value, bearer: "firebase-fixture")
                XCTFail("Untrusted metadata accepted")
            } catch { XCTAssertTrue(try leftovers(root).isEmpty) }
        }
    }

    func testPortableFallbackKeepsOnlySafeExtensionForHistoricallyValidName() async throws {
        let root = try fixtureRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let downloader = try NativeAttachmentDownload(origin: origin, scratchRoot: root) { request, head, body in
            try await head(.init(url: request.url, status: 200, length: "4", type: "application/pdf", encoding: nil))
            try await body(Data([1, 2, 3, 4]))
        }
        let originalName = String(repeating: "長", count: 100) + ": notes.PDF"
        let file = try await downloader.download(item: fixture(name: originalName), bearer: "firebase-fixture")
        XCTAssertEqual(file.url.lastPathComponent, "Attachment.pdf")
        try file.cleanup()
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    func testCleanupDoesNotTouchReplacementDirectory() async throws {
        let root = try fixtureRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let downloader = try NativeAttachmentDownload(origin: origin, scratchRoot: root) { request, head, body in
            try await head(.init(url: request.url, status: 200, length: "4", type: "application/pdf", encoding: nil))
            try await body(Data([1, 2, 3, 4]))
        }
        let file = try await downloader.download(item: fixture(), bearer: "firebase-fixture")
        let folder = file.url.deletingLastPathComponent()
        let fm = FileManager.default
        try fm.moveItem(at: folder, to: root.appendingPathComponent("displaced"))
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        let control = folder.appendingPathComponent("keep")
        try Data([42]).write(to: control)
        XCTAssertThrowsError(try file.cleanup())
        XCTAssertEqual(try Data(contentsOf: control), Data([42]))
    }

    func testNativeShareAdmissionRejectsReplacedLeafAndDoesNotDeleteIt() async throws {
        let root = try fixtureRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let downloader = try NativeAttachmentDownload(origin: origin, scratchRoot: root) { request, head, body in
            try await head(.init(url: request.url, status: 200, length: "4", type: "application/pdf", encoding: nil))
            try await body(Data([1, 2, 3, 4]))
        }
        let file = try await downloader.download(item: fixture(), bearer: "firebase-fixture")
        try file.requireShareable()
        let fm = FileManager.default
        let moved = root.appendingPathComponent("outside-take")
        try fm.moveItem(at: file.url, to: moved)
        let replacement = Data([4, 3, 2, 1])
        try replacement.write(to: file.url)
        try NativeStagedFileProtection.protect(file.url)
        XCTAssertThrowsError(try file.requireShareable())
        XCTAssertThrowsError(try file.cleanup())
        XCTAssertEqual(try Data(contentsOf: file.url), replacement)
        XCTAssertEqual(try Data(contentsOf: moved), Data([1, 2, 3, 4]))
    }

    func testNativeShareAdmissionRejectsSameInodeLengthChange() async throws {
        let root = try fixtureRoot()
        defer { try? FileManager.default.removeItem(at: root) }
        let downloader = try NativeAttachmentDownload(origin: origin, scratchRoot: root) { request, head, body in
            try await head(.init(url: request.url, status: 200, length: "4", type: "application/pdf", encoding: nil))
            try await body(Data([1, 2, 3, 4]))
        }
        let file = try await downloader.download(item: fixture(), bearer: "firebase-fixture")
        let handle = try FileHandle(forWritingTo: file.url)
        try handle.truncate(atOffset: 3)
        try handle.close()
        XCTAssertThrowsError(try file.requireShareable())
        try file.cleanup()
        XCTAssertTrue(try leftovers(root).isEmpty)
    }

    private func fixture(name: String = "Fixture.pdf", contextID: String? = nil, itemID: String? = nil,
                         ready: Bool = true) -> NativeFirebaseItem {
        .init(id: itemID ?? item, contextID: contextID ?? context, deviceID: context, deviceName: "Synthetic",
              createdAt: 1, ready: ready, content: .attachment(name: name, contentType: "application/pdf", size: 4))
    }

    private func fixtureRoot() throws -> URL {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        return root
    }

    private func leftovers(_ root: URL) throws -> [URL] {
        try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
    }
}
