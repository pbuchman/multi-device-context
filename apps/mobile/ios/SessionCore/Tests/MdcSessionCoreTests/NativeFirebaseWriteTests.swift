import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeFirebaseWriteTests: XCTestCase {
    let context = "9a7cb17b-fdf6-43d9-a1d9-15717588aad5"
    let reply = "a403c08f-5df3-4f71-9e90-50722ea4311b"
    let foreign = "0ffa0e1e-1bcd-4fbc-a5d7-32215aa7cb3a"

    func testCreateUsesFreshPolicyAndOnlyOneAtomicCommit() async throws {
        let f = try await fixture()
        try await assertWrite(f, command: create(), result: .applied)
        try await assertWrite(f, command: create(), result: .unchanged)
        XCTAssertEqual(f.driver.commits, 1)
        XCTAssertEqual(f.policy.requests, 4)
        XCTAssertEqual(f.driver.observation.parent?.firstItemID, reply)
        XCTAssertEqual(f.driver.observation.item?.content, .text("Synthetic note"))
    }

    func testMalformedCommandNeverRequestsPolicyOrDispatches() async throws {
        let f = try await fixture()
        await rejects(f, and: .replyText(contextID: "../devices", itemID: reply, text: "note"), as: .invalidInput)
        XCTAssertEqual(f.policy.requests, 0)
        XCTAssertEqual(f.driver.commits, 0)
    }

    func testOwnScopeCannotReplyToForeignParentEvenWithReadableFixture() async throws {
        let f = try await fixture()
        f.driver.observation = .init(parent: makeParent(origin: foreign))
        await rejects(f, and: .replyText(contextID: context, itemID: reply, text: "note"), as: .denied)
        XCTAssertEqual(f.driver.commits, 0)
    }

    func testPendingOrCachedObservationDoesNotPermitWrite() async throws {
        let f = try await fixture()
        for observation in [NativeFirebaseWriteObservation(fromCache: true),
                            NativeFirebaseWriteObservation(hasPendingWrites: true)] {
            f.driver.observation = observation
            await rejects(f, and: create(), as: .unavailable)
        }
        XCTAssertEqual(f.driver.commits, 0)
    }

    func testChangedPolicyBetweenObservationAndCommitCannotWrite() async throws {
        let f = try await fixture()
        f.policy.replies = [try device(version: 1), try device(version: 2)]
        await rejects(f, and: create(), as: .denied)
        XCTAssertEqual(f.driver.commits, 0)
    }

    func testUnknownOutcomeWithoutEvidenceNeverAutomaticallyWritesAgain() async throws {
        let f = try await fixture()
        f.driver.commitError = true
        await rejects(f, and: create(), as: .outcomeUnknown)
        await rejects(f, and: create(), as: .outcomeUnknown)
        XCTAssertEqual(f.driver.commits, 1)
        f.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID),
            item: .init(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                        deviceName: "Fixture", createdAt: 123, ready: true, content: .text("Synthetic note")))
        try await assertWrite(f, command: create(), result: .unchanged)
        XCTAssertEqual(f.driver.commits, 1)
    }

    func testCommittedButLostAcknowledgementReconcilesFromIndependentRead() async throws {
        let f = try await fixture()
        f.driver.commitError = true
        f.driver.applyBeforeError = true
        try await assertWrite(f, command: create(), result: .applied)
        XCTAssertEqual(f.driver.commits, 1)
    }

    func testImmutableItemCollisionDoesNotOverwriteEvenUnicodeEquivalentText() async throws {
        let f = try await fixture()
        f.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID),
            item: .init(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                        deviceName: "Fixture", createdAt: 123, ready: true, content: .text("e\u{301}")))
        await rejects(f, and: .replyText(contextID: context, itemID: reply, text: "é"), as: .conflict)
        XCTAssertEqual(f.driver.commits, 0)
    }

    func testRenameRequiresExpectedTitleAndManualState() async throws {
        let f = try await fixture()
        f.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID))
        await rejects(f, and: .rename(contextID: context, expectedTitle: "stale", title: "New"), as: .conflict)
        try await assertWrite(f, command: .rename(contextID: context, expectedTitle: "Fixture", title: "New"), result: .applied)
        XCTAssertEqual(f.driver.observation.parent?.title, "New")
        XCTAssertEqual(f.driver.observation.parent?.titleState, "manual")
        XCTAssertEqual(f.driver.commits, 1)
    }

    func testGenerationInvalidatedDuringPreflightPreventsCommit() async throws {
        let f = try await fixture()
        f.driver.onObserve = { try? f.auth.signOut() }
        await rejects(f, and: create(), as: .stale)
        XCTAssertEqual(f.driver.commits, 0)
    }

    func testReplyPublishesTextOnceAndDoesNotReplaceParent() async throws {
        let f = try await fixture()
        f.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID))
        let command = NativeFirebaseWriteCommand.replyText(contextID: context, itemID: reply, text: "new reply")
        try await assertWrite(f, command: command, result: .applied)
        try await assertWrite(f, command: command, result: .unchanged)
        XCTAssertEqual(f.driver.observation.parent?.title, "Fixture")
        XCTAssertEqual(f.driver.observation.item?.content, .text("new reply"))
        XCTAssertEqual(f.driver.commits, 1)
    }

    func testInvalidatingAClaimedTransactionPreventsMutationAndAllowsFreshAttempt() async throws {
        let f = try await fixture()
        f.driver.afterClaim = { f.writer.invalidate() }
        await rejects(f, and: create(), as: .stale)
        XCTAssertEqual(f.driver.commits, 0)
        f.driver.afterClaim = nil
        try await assertWrite(f, command: create(), result: .applied)
        XCTAssertEqual(f.driver.commits, 1)
    }

    func testUnknownReceiptSurvivesFreshSessionAndOnlyReadsBackSameCommand() async throws {
        let f = try await fixture()
        f.driver.commitError = true
        await rejects(f, and: create(), as: .outcomeUnknown)
        let stored = try XCTUnwrap(f.receipts.records.values.first)
        let wire = String(decoding: try JSONEncoder().encode(stored), as: UTF8.self)
        XCTAssertFalse(wire.contains("Synthetic note"))
        XCTAssertFalse(wire.contains("Fixture"))
        XCTAssertFalse(wire.contains("fixture-owner"))
        XCTAssertTrue(stored.valid)

        let afterRelaunch = try await fixture(receipts: f.receipts)
        await rejects(afterRelaunch, and: create(), as: .outcomeUnknown)
        await rejects(afterRelaunch, and: .replyText(contextID: context, itemID: foreign, text: "other"), as: .outcomeUnknown)
        await rejects(afterRelaunch, and: .createText(contextID: foreign, itemID: context, title: "Fixture",
                                                     text: "Synthetic note", manualTitle: true), as: .outcomeUnknown)
        XCTAssertEqual(afterRelaunch.driver.commits, 0)
        afterRelaunch.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID),
            item: .init(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                        deviceName: "Fixture", createdAt: 123, ready: true, content: .text("Synthetic note")))
        try await assertWrite(afterRelaunch, command: create(), result: .unchanged)
        XCTAssertTrue(f.receipts.records.isEmpty)
        XCTAssertEqual(afterRelaunch.driver.commits, 0)
    }

    func testReservationCollisionCannotDispatchAndUnavailableStoreFailsClosed() async throws {
        let f = try await fixture()
        f.receipts.rejectReservation = true
        await rejects(f, and: create(), as: .outcomeUnknown)
        f.receipts.rejectReservation = false
        f.receipts.failReserve = true
        await rejects(f, and: create(), as: .unavailable)
        XCTAssertEqual(f.driver.commits, 0)
    }

    func testReadUnderExclusiveReservationSeesConcurrentCommitWithoutWriting() async throws {
        let f = try await fixture()
        f.driver.onObserve = {
            if f.driver.observations == 2 {
                f.driver.observation = .init(parent: self.makeParent(origin: FirebaseTestAuth.deviceID),
                    item: .init(id: self.reply, contextID: self.context, deviceID: FirebaseTestAuth.deviceID,
                                deviceName: "Fixture", createdAt: 123, ready: true, content: .text("Synthetic note")))
            }
        }
        try await assertWrite(f, command: create(), result: .unchanged)
        XCTAssertEqual(f.driver.commits, 0)
        XCTAssertTrue(f.receipts.records.isEmpty)
    }

    func testSameVersionDisplayRenameKeepsAuthorityAndOriginalItemEvidence() async throws {
        let f = try await fixture()
        f.driver.commitError = true
        await rejects(f, and: create(), as: .outcomeUnknown)
        f.policy.device = try device(name: "Renamed iPad")
        f.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID),
            item: .init(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                        deviceName: "Fixture", createdAt: 123, ready: true, content: .text("Synthetic note")))
        try await assertWrite(f, command: create(), result: .unchanged)
        f.driver.commitError = false
        f.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID))
        try await assertWrite(f, command: .replyText(contextID: context, itemID: foreign, text: "new reply"), result: .applied)
        XCTAssertEqual(f.driver.observation.item?.deviceName, "Renamed iPad")
    }

    func testBackendAuthorityRevocationIsNotAnOutOfScopeTarget() async throws {
        let f = try await fixture()
        f.policy.revokeOn = 1
        await rejects(f, and: create(), as: .authorityRevoked)
        XCTAssertEqual(f.driver.observations, 0)
        XCTAssertEqual(f.driver.commits, 0)
    }

    func testAuthorityLossAfterMutationPreservesUncertaintyAndInvalidatesGrant() async throws {
        let f = try await fixture()
        f.policy.revokeOn = 3
        await rejects(f, and: create(), as: .outcomeUnknown)
        XCTAssertEqual(f.driver.commits, 1)
        XCTAssertEqual(f.receipts.records.count, 1)
        XCTAssertNil(f.auth.currentGrant)
    }

    private func create() -> NativeFirebaseWriteCommand {
        .createText(contextID: context, itemID: reply, title: "Fixture", text: "Synthetic note", manualTitle: true)
    }

    private func makeParent(origin: String) -> NativeFirebaseWriteParent {
        .init(id: context, title: "Fixture", originDeviceID: origin, firstItemID: reply,
              titleState: "pending", ready: true, deleting: false)
    }

    private typealias Fixture = (writer: NativeFirebaseWriteSession, auth: NativeFirebaseSession,
                                 policy: TestPolicy, driver: TestWriteDriver, installation: InstallationSessionResult,
                                 receipts: TestReceipts)

    private func fixture(receipts: TestReceipts? = nil) async throws -> Fixture {
        let auth = NativeFirebaseSession(driver: FirebaseTestAuth())
        _ = try await auth.signIn(customToken: "fixture-custom-token")
        let device = try self.device()
        let policy = TestPolicy(device: device)
        let driver = TestWriteDriver()
        let receipts = receipts ?? TestReceipts()
        let writer = NativeFirebaseWriteSession(session: auth, driver: driver, apiOrigin: "https://mdc.example.test",
                                                receipts: receipts) { _, bearer in
            XCTAssertEqual(bearer, "fixture-native-bearer")
            return try policy.next()
        }
        let wire = try JSONEncoder().encode(device)
        let raw = String(decoding: wire, as: UTF8.self)
        let proof = try InstallationProof.recovered(
            from: Data("{\"device\":\(raw),\"credential\":\"\(String(repeating: "A", count: 43))\"}".utf8))
        let installation = try InstallationSessionResult.validate(
            Data("{\"uid\":\"fixture-owner\",\"device\":\(raw),\"customToken\":\"fixture-custom-token\"}".utf8),
            owner: "fixture-owner", proof: proof)
        return (writer, auth, policy, driver, installation, receipts)
    }

    private func device(version: Int = 1, name: String = "Fixture") throws -> InstallationDevice {
        let raw = """
        {"id":"\(FirebaseTestAuth.deviceID)","name":"\(name)","platform":"ios","mode":"own","version":\(version),"createdAt":0,"updatedAt":1}
        """
        return try JSONDecoder().decode(InstallationDevice.self, from: Data(raw.utf8))
    }

    private func assertWrite(_ fixture: Fixture, command: NativeFirebaseWriteCommand, result: NativeFirebaseWriteResult) async throws {
        let output = try await fixture.writer.execute(command, installation: fixture.installation)
        XCTAssertEqual(output, result)
    }

    private func rejects(_ fixture: Fixture, and command: NativeFirebaseWriteCommand, as error: NativeFirebaseWriteSession.Failure,
                         file: StaticString = #filePath, line: UInt = #line) async {
        do { _ = try await fixture.writer.execute(command, installation: fixture.installation); XCTFail("allowed forbidden write", file: file, line: line) }
        catch let result { XCTAssertEqual(result as? NativeFirebaseWriteSession.Failure, error, file: file, line: line) }
    }
}

@MainActor
private final class TestPolicy {
    var device: InstallationDevice
    var replies: [InstallationDevice] = []
    var requests = 0
    var revokeOn: Int?

    init(device: InstallationDevice) { self.device = device }

    func next() throws -> InstallationDevice {
        requests += 1
        if revokeOn == requests { throw NativeMdcControlPlane.Failure.denied }
        return replies.isEmpty ? device : replies.removeFirst()
    }
}

@MainActor
private final class TestWriteDriver: NativeFirebaseWriteDriver {
    var observation = NativeFirebaseWriteObservation()
    var commits = 0
    var observations = 0
    var commitError = false
    var applyBeforeError = false
    var onObserve: (() -> Void)?
    var afterClaim: (() -> Void)?

    func observe(_ request: NativeFirebasePreparedWrite) async throws -> NativeFirebaseWriteObservation {
        try request.requireCurrent()
        observations += 1
        onObserve?()
        return observation
    }

    func commit(_ request: NativeFirebasePreparedWrite) async throws {
        try request.requireCurrent()
        try request.claimTransaction()
        afterClaim?()
        try request.authorizeMutation()
        commits += 1
        if !commitError || applyBeforeError {
            switch request.command {
            case let .createText(contextID, itemID, title, text, manualTitle):
                observation = .init(parent: .init(id: contextID, title: title, originDeviceID: request.deviceID,
                    firstItemID: itemID, titleState: manualTitle ? "manual" : "pending", ready: true, deleting: false),
                    item: .init(id: itemID, contextID: contextID, deviceID: request.deviceID,
                                deviceName: request.itemDeviceName, createdAt: 123, ready: true, content: .text(text)))
            case let .replyText(contextID, itemID, text):
                observation = .init(parent: observation.parent,
                    item: .init(id: itemID, contextID: contextID, deviceID: request.deviceID,
                                deviceName: request.itemDeviceName, createdAt: 123, ready: true, content: .text(text)))
            case let .rename(contextID, _, title):
                observation = .init(parent: .init(id: contextID, title: title, originDeviceID: request.deviceID,
                    firstItemID: observation.parent?.firstItemID, titleState: "manual", ready: true, deleting: false))
            }
        }
        if commitError { throw NSError(domain: "SyntheticUncertainWrite", code: 123) }
    }
}

@MainActor
private final class TestReceipts: NativeFirebaseWriteReceiptStorage {
    var records: [String: NativeFirebaseWriteReceipt] = [:]
    var rejectReservation = false
    var failReserve = false

    func receipt(for key: String) throws -> NativeFirebaseWriteReceipt? { records[key] }

    func reserve(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws -> Bool {
        if failReserve { throw NativeFirebaseWriteSession.Failure.unavailable }
        guard !rejectReservation, records[key] == nil else { return false }
        records[key] = receipt
        return true
    }

    func clear(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws {
        if let prior = records[key], prior != receipt { throw NativeFirebaseWriteSession.Failure.outcomeUnknown }
        records.removeValue(forKey: key)
    }
}
