import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeIpadFirstWriteEnablementTests: XCTestCase {
    func testDispatchRequiresDurableSameScopedEnablingAndKeepsOnlyAdmissionAfterAck() async throws {
        let f = try EnablementFixture()
        f.control.onDispatch = {
            XCTAssertEqual(try f.state(), .enabling(proofDigest: f.proofDigest, operationID: f.operation))
        }
        let result = try await f.make().enable(.start)
        XCTAssertEqual(result, .enabled)
        XCTAssertEqual(try f.state(), .admittedIdle(admissionID: f.admission))
        XCTAssertEqual(f.control.operations, [f.operation])
        XCTAssertEqual(f.control.liveChecks, 2)
        XCTAssertEqual(f.store.mutations, 2)
        let bytes = try XCTUnwrap(f.store.bytes)
        let raw = String(decoding: bytes, as: UTF8.self)
        XCTAssertFalse(raw.contains(f.operation))
        XCTAssertFalse(raw.contains(f.proof.credential))
    }

    func testLostReplySurvivesRelaunchAndExplicitResumeUsesSameOperationOnly() async throws {
        let f = try EnablementFixture()
        f.control.loseNextReply = true
        await assertFails(f.make(), intent: .start, as: .unavailable)
        XCTAssertEqual(try f.state(), .enabling(proofDigest: f.proofDigest, operationID: f.operation))
        let relaunched = f.make(generate: { XCTFail("resume must not generate a fresh operation"); return "" })
        await assertFails(relaunched, intent: .start, as: .unavailable)
        let result = try await relaunched.enable(.resume)
        XCTAssertEqual(result, .enabled)
        XCTAssertEqual(f.control.operations, [f.operation, f.operation])
        XCTAssertEqual(try f.state(), .admittedIdle(admissionID: f.admission))
    }

    func testMissingCorruptAndHistoricalBytesCannotStartOrResume() async throws {
        let f = try EnablementFixture()
        let record = f.pending()
        for bytes in [nil, Data("lost".utf8), NativeFirebaseWriteKeychain.idleMarker,
                      try JSONEncoder().encode(record)] as [Data?] {
            f.store.bytes = bytes
            await assertFails(f.make(), intent: .start, as: .unavailable)
            await assertFails(f.make(), intent: .resume, as: .unavailable)
            XCTAssertEqual(f.store.bytes, bytes)
        }
        XCTAssertEqual(f.control.liveChecks, 0)
        XCTAssertTrue(f.control.operations.isEmpty)
        XCTAssertEqual(f.store.mutations, 0)
    }

    func testDefaultOffBackgroundAndStaleOrForeignInitialScopeDoNotTouchStorageOrNetwork() async throws {
        let f = try EnablementFixture()
        for context in [f.context(optIn: false), f.context(foreground: false),
                        f.context(owner: "other-owner"), f.context(origin: "https://another.example"),
                        f.context(deviceID: "44444444-4444-4444-8444-444444444444")] {
            f.current = context
            await assertFails(f.make(), intent: .start, as: .unavailable)
        }
        XCTAssertEqual(f.store.reads, 0)
        XCTAssertEqual(f.store.mutations, 0)
        XCTAssertEqual(f.control.liveChecks, 0)
        XCTAssertTrue(f.control.operations.isEmpty)
    }

    func testLivePolicyAndBoundProofAreRequiredBeforeNetworkAdmission() async throws {
        let f = try EnablementFixture()
        f.control.replies = [.init(f.id, mode: .all)]
        await assertFails(f.make(), intent: .start, as: .ineligible)
        f.control.replies = [.init(f.id, version: 2)]
        await assertFails(f.make(), intent: .start, as: .ineligible)
        let rotated = try InstallationProof.restored(deviceID: f.id, credential: String(repeating: "A", count: 43))
        await assertFails(f.make(proof: rotated), intent: .start, as: .ineligible)
        XCTAssertEqual(try f.state(), .fresh(proofDigest: f.proofDigest))
        XCTAssertTrue(f.control.operations.isEmpty)
        XCTAssertEqual(f.store.mutations, 0)
    }

    func testMalformedOrUnexpectedAckCannotAdmit() async throws {
        let f = try EnablementFixture()
        let id = f.admission
        f.control.response = Data("{\"protocolVersion\":1,\"admissionId\":\"\(id)\",\"grant\":\"extra\"}".utf8)
        await assertFails(f.make(), intent: .start, as: .invalidAcknowledgment)
        f.control.response = Data("{\"protocolVersion\":2,\"admissionId\":\"\(id)\"}".utf8)
        await assertFails(f.make(), intent: .resume, as: .invalidAcknowledgment)
        f.control.response = Data("{\"protocolVersion\":1,\"admissionId\":\"\(id.uppercased())\"}".utf8)
        await assertFails(f.make(), intent: .resume, as: .invalidAcknowledgment)
        f.control.response = Data("{\"protocolVersion\":1,\"admissionId\":\"\(id)\",\"admissionId\":\"\(id)\"}".utf8)
        await assertFails(f.make(), intent: .resume, as: .invalidAcknowledgment)
        XCTAssertEqual(try f.state(), .enabling(proofDigest: f.proofDigest, operationID: f.operation))
        XCTAssertEqual(f.store.mutations, 1)
    }

    func testAcknowledgmentFromDifferentNativeExchangeCannotAdmit() async throws {
        let f = try EnablementFixture()
        f.control.wrongExchange = true
        await assertFails(f.make(), intent: .start, as: .invalidAcknowledgment)
        XCTAssertEqual(try f.state(), .enabling(proofDigest: f.proofDigest, operationID: f.operation))
    }

    func testPolicyChangedAfterAckPreventsLocalAdmission() async throws {
        let f = try EnablementFixture()
        f.control.replies = [.init(f.id), .init(f.id, version: 2)]
        await assertFails(f.make(), intent: .start, as: .ineligible)
        XCTAssertEqual(f.control.operations, [f.operation])
        XCTAssertEqual(try f.state(), .enabling(proofDigest: f.proofDigest, operationID: f.operation))
    }

    func testEpochChangeDuringPostAckPolicyCheckPreventsLocalAdmission() async throws {
        let f = try EnablementFixture()
        f.control.onLive = { if f.control.liveChecks == 2 { f.current = f.context(epoch: UUID()) } }
        await assertFails(f.make(), intent: .start, as: .stale)
        XCTAssertEqual(try f.state(), .enabling(proofDigest: f.proofDigest, operationID: f.operation))
    }

    func testCancelledTransportMayReplyButCannotCommitAdmission() async throws {
        let f = try EnablementFixture()
        f.control.pause = true
        let machine = f.make()
        let running = Task { try await machine.enable(.start) }
        await f.control.waitForHold()
        running.cancel()
        f.control.release()
        do { _ = try await running.value; XCTFail("cancelled attempt enabled"); }
        catch is CancellationError {}
        XCTAssertEqual(try f.state(), .enabling(proofDigest: f.proofDigest, operationID: f.operation))
        XCTAssertEqual(f.store.mutations, 1)
    }

    func testConcurrentPendingCannotBeOverwrittenByAcknowledgment() async throws {
        let f = try EnablementFixture()
        f.control.pause = true
        let machine = f.make()
        let running = Task { try await machine.enable(.start) }
        await f.control.waitForHold()
        await assertFails(machine, intent: .resume, as: .busy)
        let otherBytes = try f.bytes(.admittedPending(admissionID: f.admission, receipt: f.pending()))
        f.store.bytes = otherBytes
        f.control.release()
        do { _ = try await running.value; XCTFail("overwrote a pending receipt") }
        catch { XCTAssertEqual(error as? NativeIpadFirstWriteEnablement.Failure, .stale) }
        XCTAssertEqual(f.store.bytes, otherBytes)
        XCTAssertEqual(f.store.mutations, 1)
        XCTAssertEqual(f.control.operations, [f.operation])
    }

    func testLostLocalStateAfterServerConsumedCannotBeRecreatedByAckOrRelaunch() async throws {
        let f = try EnablementFixture()
        f.control.onDispatch = { f.store.bytes = nil }
        await assertFails(f.make(), intent: .start, as: .stale)
        await assertFails(f.make(), intent: .resume, as: .unavailable)
        await assertFails(f.make(), intent: .start, as: .unavailable)
        XCTAssertNil(f.store.bytes)
        XCTAssertEqual(f.store.mutations, 1)
        XCTAssertEqual(f.control.operations, [f.operation])
    }

    func testAdmittedPendingRemainsReservedAndIsNotReportedReadyByFirstEnable() async throws {
        let f = try EnablementFixture()
        let bytes = try f.bytes(.admittedPending(admissionID: f.admission, receipt: f.pending()))
        f.store.bytes = bytes
        await assertFails(f.make(), intent: .start, as: .unavailable)
        await assertFails(f.make(), intent: .resume, as: .unavailable)
        XCTAssertEqual(f.store.bytes, bytes)
        XCTAssertEqual(f.control.liveChecks, 0)
        XCTAssertTrue(f.control.operations.isEmpty)
    }

    func testChangingForegroundBeforeTransportActuallyDispatchesPreventsSend() async throws {
        let f = try EnablementFixture()
        f.control.beforeAuthorize = { f.current = f.context(foreground: false) }
        await assertFails(f.make(), intent: .start, as: .stale)
        XCTAssertEqual(try f.state(), .enabling(proofDigest: f.proofDigest, operationID: f.operation))
        XCTAssertTrue(f.control.operations.isEmpty)
    }

    func testCASFailureBeforeDispatchLeavesFreshAndNeverSends() async throws {
        let f = try EnablementFixture()
        f.store.failCAS = true
        await assertFails(f.make(), intent: .start, as: .stale)
        XCTAssertEqual(try f.state(), .fresh(proofDigest: f.proofDigest))
        XCTAssertTrue(f.control.operations.isEmpty)
    }

    func testEnvelopePreservesAdmissionOnReserveAndClearWithoutPromotingLegacy() throws {
        let f = try EnablementFixture()
        let pending = f.pending()
        let state = NativeFirebaseWriteState.admittedIdle(admissionID: f.admission)
        let reserved = try XCTUnwrap(state.reserving(pending))
        XCTAssertEqual(reserved, .admittedPending(admissionID: f.admission, receipt: pending))
        XCTAssertEqual(reserved.clearing(pending), state)
        XCTAssertNil(reserved.clearing(f.pending()))
        XCTAssertNil(NativeFirebaseWriteState.legacyIdle.reserving(pending))
        XCTAssertEqual(NativeFirebaseWriteState.legacyPending(pending).clearing(pending), .legacyIdle)
        let copied = try f.bytes(state)
        XCTAssertThrowsError(try NativeFirebaseWriteState.decode(copied, key: String(repeating: "0", count: 64)))
    }

    func testLegacyReceiptRejectsDuplicateMembersEvenWithEscapedSpelling() throws {
        let f = try EnablementFixture()
        let root = try legacyReceiptJSON(f.pending())
        let legacy = try legacyReceiptJSON(legacyReply())
        let digest = String(repeating: "a", count: 64)
        let duplicates = [
            root.replacingOccurrences(of: #""commandDigest":"\#(digest)""#,
                                      with: #""commandDigest":"\#(digest)","commandDigest":"\#(digest)""#),
            root.replacingOccurrences(of: #""commandDigest":"\#(digest)""#,
                                      with: #""commandDigest":"\#(digest)","command\u0044igest":"\#(digest)""#),
            legacy.replacingOccurrences(of: #""kind":"reply""#, with: #""kind":"reply","k\u0069nd":"reply""#),
        ]
        for (index, malformed) in duplicates.enumerated() {
            XCTAssertNotEqual(malformed, index == 2 ? legacy : root)
            XCTAssertThrowsError(try NativeFirebaseWriteKeychain.decodeStored(Data(malformed.utf8), key: f.scope.key))
        }
    }

    func testLegacyEvidenceRejectsUnknownOrIrrelevantFields() throws {
        let f = try EnablementFixture()
        let reply = try legacyReceiptJSON(legacyReply())
        for field in [#""resultScope":"foreign""#, #""createManualTitle":null"#, #""createTitleDigest":null"#] {
            let malformed = reply.replacingOccurrences(of: #""kind":"reply""#, with: #""kind":"reply",\#(field)"#)
            XCTAssertNotEqual(malformed, reply)
            XCTAssertThrowsError(try NativeFirebaseWriteKeychain.decodeStored(Data(malformed.utf8), key: f.scope.key))
        }
    }

    func testHistoricalReceiptShapesStayReadableAndNeverReserve() throws {
        let f = try EnablementFixture()
        let context = "22222222-2222-4222-8222-222222222222"
        let item = "33333333-3333-4333-8333-333333333333"
        let receipts: [NativeFirebaseWriteReceipt] = [
            f.pending(), legacyReply(),
            .init(commandDigest: String(repeating: "a", count: 64), deviceNameDigest: String(repeating: "b", count: 64),
                  evidence: .init(.createText(contextID: context, itemID: item, title: "title", text: "note", manualTitle: false))),
            .init(commandDigest: String(repeating: "a", count: 64), deviceNameDigest: String(repeating: "b", count: 64),
                  evidence: .init(.rename(contextID: context, expectedTitle: "old", title: "new"))),
        ]
        for receipt in receipts {
            let data = Data((" \n" + (try legacyReceiptJSON(receipt)) + "\t ").utf8)
            XCTAssertEqual(try NativeFirebaseWriteKeychain.decodeStored(data, key: f.scope.key), receipt)
            let state = try NativeFirebaseWriteState.decode(data, key: f.scope.key)
            XCTAssertEqual(state, .legacyPending(receipt))
            XCTAssertNil(state.reserving(f.pending()))
            XCTAssertEqual(state.clearing(receipt), .legacyIdle)
            XCTAssertNil(state.clearing(receipt)?.reserving(f.pending()))
        }
    }

    private func legacyReply() -> NativeFirebaseWriteReceipt {
        .init(commandDigest: String(repeating: "a", count: 64), deviceNameDigest: String(repeating: "b", count: 64),
              evidence: .init(.replyText(contextID: "22222222-2222-4222-8222-222222222222",
                                         itemID: "33333333-3333-4333-8333-333333333333", text: "synthetic note")))
    }

    private func legacyReceiptJSON(_ receipt: NativeFirebaseWriteReceipt) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .prettyPrinted
        return try XCTUnwrap(String(data: encoder.encode(receipt), encoding: .utf8))
            .replacingOccurrences(of: " : ", with: ":")
    }

    private func assertFails(_ machine: NativeIpadFirstWriteEnablement,
                             intent: NativeIpadFirstWriteEnablement.Intent,
                             as expected: NativeIpadFirstWriteEnablement.Failure, line: UInt = #line) async {
        do { _ = try await machine.enable(intent); XCTFail("enabled unexpectedly", line: line) }
        catch { XCTAssertEqual(error as? NativeIpadFirstWriteEnablement.Failure, expected, line: line) }
    }
}

@MainActor
private final class EnablementFixture {
    let owner = "fixture-owner"
    let origin = "https://fixture.example"
    let id = "11111111-1111-4111-8111-111111111111"
    let admission = "99999999-9999-4999-8999-99999999999a"
    let proof: InstallationProof
    let scope: NativeIpadFirstWriteEnablement.Scope
    let epoch = UUID()
    let operation = Data(repeating: 2, count: 32).base64EncodedString().replacingOccurrences(of: "=", with: "")
    let store = EnablementStorage()
    let control = EnablementControl()
    var current: NativeIpadFirstWriteEnablement.Context?

    init() throws {
        scope = try .init(origin: origin, owner: owner, installationID: id)
        proof = try .restored(deviceID: id, credential: Data(repeating: 1, count: 32).base64EncodedString().replacingOccurrences(of: "=", with: ""))
        current = context()
        store.bytes = try bytes(.fresh(proofDigest: proofDigest))
        control.fallback = .init(id)
        control.response = Data("{\"protocolVersion\":1,\"admissionId\":\"\(admission)\"}".utf8)
    }

    var proofDigest: String { nativeFirebaseWriteDigest(proof.credential) }
    func bytes(_ state: NativeFirebaseWriteState) throws -> Data { try state.encode(key: scope.key) }
    func state() throws -> NativeFirebaseWriteState { try .decode(store.bytes, key: scope.key) }
    func pending() -> NativeFirebaseWriteReceipt {
        .init(commandDigest: String(repeating: "a", count: 64), deviceNameDigest: String(repeating: "b", count: 64))
    }

    func context(optIn: Bool = true, foreground: Bool = true, owner customOwner: String? = nil,
                 origin customOrigin: String? = nil, deviceID: String? = nil,
                 epoch customEpoch: UUID? = nil) -> NativeIpadFirstWriteEnablement.Context {
        .init(scope: try! .init(origin: customOrigin ?? origin, owner: customOwner ?? owner, installationID: deviceID ?? id),
              epoch: customEpoch ?? epoch, bundleOptIn: optIn, foregroundActive: foreground)
    }

    func make(proof nativeProof: InstallationProof? = nil,
              generate: (@MainActor () throws -> String)? = nil) -> NativeIpadFirstWriteEnablement {
        .init(scope: scope, proof: nativeProof ?? proof, store: store, control: control,
              current: { self.current }, generateOperation: generate ?? { self.operation })
    }
}

@MainActor
private final class EnablementStorage: NativeIpadFirstWriteStore {
    var bytes: Data?
    var mutations = 0
    var reads = 0
    var failCAS = false

    func read(key: String) throws -> Data? {
        reads += 1
        return bytes
    }

    func replace(key: String, expected: Data, with replacement: Data) throws -> Bool {
        guard !failCAS, bytes == expected else { return false }
        bytes = replacement
        mutations += 1
        return true
    }
}

@MainActor
private final class EnablementControl: NativeIpadFirstWriteControl {
    var operations: [String] = []
    var liveChecks = 0
    var replies: [InstallationDevice] = []
    var fallback: InstallationDevice?
    var response = Data()
    var wrongExchange = false
    var loseNextReply = false
    var pause = false
    var beforeAuthorize: (() -> Void)?
    var onDispatch: (() throws -> Void)?
    var onLive: (() -> Void)?
    private var held: CheckedContinuation<Void, Never>?
    private var waiter: CheckedContinuation<Void, Never>?

    func policy(for scope: NativeIpadFirstWriteEnablement.Scope) async throws -> InstallationDevice {
        liveChecks += 1
        onLive?()
        if !replies.isEmpty { return replies.removeFirst() }
        return try XCTUnwrap(fallback)
    }

    func admit(_ request: NativeIpadFirstWriteEnablement.Request,
               authorize: @MainActor @Sendable () throws -> Void) async throws -> NativeIpadFirstWriteEnablement.Acknowledgment {
        beforeAuthorize?()
        try authorize()
        operations.append(request.operationID)
        try onDispatch?()
        if loseNextReply { loseNextReply = false; throw FixtureFailure.lostReply }
        if pause {
            await withCheckedContinuation { continuation in
                held = continuation
                waiter?.resume()
                waiter = nil
            }
        }
        return .init(exchange: wrongExchange ? UUID() : request.exchange, body: response)
    }

    func waitForHold() async {
        guard held == nil else { return }
        await withCheckedContinuation { waiter = $0 }
    }

    func release() { held?.resume(); held = nil }

    private enum FixtureFailure: Error { case lostReply }
}

private extension InstallationDevice {
    init(_ id: String, mode: Mode = .own, version: Int = 1) {
        self.init(id: id, name: "Synthetic iPad", platform: "ios", mode: mode, version: version, createdAt: 1, updatedAt: 1)
    }
}
