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
        f.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID, titleState: "manual"),
            item: .init(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                        deviceName: "Fixture", createdAt: 123, ready: true, content: .text("Synthetic note")))
        await rejects(f, and: create(), as: .outcomeUnknown)
        let reviewed = try await f.writer.reconcilePending(installation: f.installation, nativeAdmission: { true })
        XCTAssertEqual(reviewed, .confirmed)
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
        afterRelaunch.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID, titleState: "manual"),
            item: .init(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                        deviceName: "Fixture", createdAt: 123, ready: true, content: .text("Synthetic note")))
        let reviewed = try await afterRelaunch.writer.reconcilePending(installation: afterRelaunch.installation, nativeAdmission: { true })
        XCTAssertEqual(reviewed, .confirmed)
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
        f.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID, titleState: "manual"),
            item: .init(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                        deviceName: "Fixture", createdAt: 123, ready: true, content: .text("Synthetic note")))
        await rejects(f, and: create(), as: .outcomeUnknown)
        let reviewed = try await f.writer.reconcilePending(installation: f.installation, nativeAdmission: { true })
        XCTAssertEqual(reviewed, .confirmed)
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

    func testExplicitContinuationConfirmsUnknownCreateWithoutTheOriginalDraft() async throws {
        let f = try await fixture()
        f.driver.commitError = true
        await rejects(f, and: create(), as: .outcomeUnknown)
        let stored = try XCTUnwrap(f.receipts.records.values.first)
        XCTAssertEqual(stored.version, 2)
        let decoded = try JSONDecoder().decode(NativeFirebaseWriteReceipt.self, from: JSONEncoder().encode(stored))
        let wire = String(decoding: try JSONEncoder().encode(decoded), as: UTF8.self)
        XCTAssertFalse(wire.contains("Synthetic note"))
        XCTAssertFalse(wire.contains("Fixture"))
        XCTAssertFalse(wire.contains("fixture-owner"))
        let relaunched = try await fixture(receipts: f.receipts)
        await rejects(relaunched, and: .createText(contextID: foreign, itemID: context, title: "Fixture",
                                                  text: "Synthetic note", manualTitle: true), as: .outcomeUnknown)
        let missing = try await relaunched.writer.reconcilePending(installation: relaunched.installation, nativeAdmission: { true })
        XCTAssertEqual(missing, .unconfirmed)
        XCTAssertEqual(relaunched.receipts.records.count, 1)
        let item = NativeFirebaseItem(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                                      deviceName: "Fixture", createdAt: 123, ready: true, content: .text("Synthetic note"))
        relaunched.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID, titleState: "manual", title: "Not the requested title"),
                                             item: item)
        let wrongTitle = try await relaunched.writer.reconcilePending(installation: relaunched.installation, nativeAdmission: { true })
        XCTAssertEqual(wrongTitle, .unconfirmed)
        relaunched.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID, titleState: "manual"), item: item)
        let recovered = try await relaunched.writer.reconcilePending(installation: relaunched.installation, nativeAdmission: { true })
        XCTAssertEqual(recovered, .confirmed)
        XCTAssertEqual(relaunched.driver.lastProbe?.contextID, context)
        XCTAssertEqual(relaunched.driver.lastProbe?.itemID, reply)
        XCTAssertEqual(relaunched.driver.commits, 0)
        XCTAssertTrue(relaunched.receipts.records.isEmpty)
    }

    func testAutomaticTitleWorkerDoesNotHideExactFirstItemAfterRelaunch() async throws {
        let f = try await fixture()
        f.driver.commitError = true
        await rejects(f, and: .createText(contextID: context, itemID: reply, title: "Pending title",
                                          text: "Synthetic note", manualTitle: false), as: .outcomeUnknown)
        let relaunched = try await fixture(receipts: f.receipts)
        let recovered = NativeFirebaseItem(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                                           deviceName: "Fixture", createdAt: 123, ready: true, content: .text("Synthetic note"))
        relaunched.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID, titleState: "pending",
                                                                title: "Wrong pending title"), item: recovered)
        let changedWithoutWorker = try await relaunched.writer.reconcilePending(installation: relaunched.installation, nativeAdmission: { true })
        XCTAssertEqual(changedWithoutWorker, .unconfirmed)
        relaunched.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID, titleState: "generated",
                                                                title: "Generated title"), item: recovered)
        let changedByWorker = try await relaunched.writer.reconcilePending(installation: relaunched.installation, nativeAdmission: { true })
        XCTAssertEqual(changedByWorker, .confirmed)
        XCTAssertEqual(relaunched.driver.commits, 0)
    }

    func testContinuationCanReadOnlyConfirmReplyAndRename() async throws {
        let f = try await fixture()
        let replyCommand = NativeFirebaseWriteCommand.replyText(contextID: context, itemID: reply, text: "new reply")
        f.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID))
        f.driver.commitError = true
        await rejects(f, and: replyCommand, as: .outcomeUnknown)

        let relaunched = try await fixture(receipts: f.receipts)
        relaunched.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID),
            item: .init(id: reply, contextID: context, deviceID: FirebaseTestAuth.deviceID,
                        deviceName: "Fixture", createdAt: 123, ready: true, content: .text("new reply")))
        let replied = try await relaunched.writer.reconcilePending(installation: relaunched.installation, nativeAdmission: { true })
        XCTAssertEqual(replied, .confirmed)

        relaunched.driver.commitError = true
        let rename = NativeFirebaseWriteCommand.rename(contextID: context, expectedTitle: "Fixture", title: "Reviewed title")
        relaunched.driver.observation = .init(parent: makeParent(origin: FirebaseTestAuth.deviceID))
        await rejects(relaunched, and: rename, as: .outcomeUnknown)
        let nextLaunch = try await fixture(receipts: f.receipts)
        nextLaunch.driver.observation = .init(parent: .init(id: context, title: "Reviewed title",
            originDeviceID: FirebaseTestAuth.deviceID, firstItemID: reply, titleState: "pending", ready: true, deleting: false))
        let guessed = try await nextLaunch.writer.reconcilePending(installation: nextLaunch.installation, nativeAdmission: { true })
        XCTAssertEqual(guessed, .unconfirmed)
        nextLaunch.driver.observation = .init(parent: .init(id: context, title: "Reviewed title",
            originDeviceID: FirebaseTestAuth.deviceID, firstItemID: reply, titleState: "manual", ready: true, deleting: false))
        let renamed = try await nextLaunch.writer.reconcilePending(installation: nextLaunch.installation, nativeAdmission: { true })
        XCTAssertEqual(renamed, .confirmed)
        XCTAssertEqual(nextLaunch.driver.commits, 0)
        XCTAssertNil(nextLaunch.driver.lastProbe?.itemID)
    }

    func testContinuationIsNotAdmittedForDisabledOrDetachedPrincipal() async throws {
        let f = try await fixture()
        f.driver.commitError = true
        await rejects(f, and: create(), as: .outcomeUnknown)
        let disabled = try await fixture(receipts: f.receipts)
        let storedReads = f.receipts.reads
        do {
            _ = try await disabled.writer.reconcilePending(installation: disabled.installation, nativeAdmission: { false })
            XCTFail("disabled reconciliation accessed a private receipt")
        } catch { XCTAssertEqual(error as? NativeFirebaseWriteSession.Failure, .unavailable) }
        XCTAssertEqual(disabled.policy.requests, 0)
        XCTAssertEqual(f.receipts.reads, storedReads)
        XCTAssertEqual(disabled.driver.observations, 0)

        for other in [try await fixture(receipts: f.receipts, uid: "other-fixture-owner"),
                      try await fixture(receipts: f.receipts, apiOrigin: "https://different.example.test"),
                      try await fixture(receipts: f.receipts, deviceID: foreign)] {
            let mismatch = try await other.writer.reconcilePending(installation: other.installation, nativeAdmission: { true })
            XCTAssertEqual(mismatch, .noPending)
            XCTAssertEqual(other.driver.observations, 0)
            XCTAssertEqual(other.driver.commits, 0)
        }
        XCTAssertEqual(f.receipts.records.count, 1)
    }

    func testLegacyCorruptedOrLostSecureStateDoesNotGuessOrDispatch() async throws {
        let f = try await fixture()
        f.driver.commitError = true
        await rejects(f, and: create(), as: .outcomeUnknown)
        let row = try XCTUnwrap(f.receipts.records.first)
        f.receipts.records[row.key] = .init(commandDigest: row.value.commandDigest, deviceNameDigest: row.value.deviceNameDigest)
        let relaunched = try await fixture(receipts: f.receipts)
        let legacy = try await relaunched.writer.reconcilePending(installation: relaunched.installation, nativeAdmission: { true })
        XCTAssertEqual(legacy, .legacyReceipt)
        await rejects(relaunched, and: create(), as: .outcomeUnknown)
        XCTAssertEqual(relaunched.driver.observations, 0)
        XCTAssertEqual(f.receipts.records.count, 1)

        XCTAssertNil(try NativeFirebaseWriteKeychain.decodeStored(NativeFirebaseWriteKeychain.idleMarker))
        for invalid in [nil, Data("damaged receipt".utf8)] {
            XCTAssertThrowsError(try NativeFirebaseWriteKeychain.decodeStored(invalid))
        }
        f.receipts.failRead = true
        do {
            _ = try await relaunched.writer.reconcilePending(installation: relaunched.installation, nativeAdmission: { true })
            XCTFail("missing Keychain state looked idle")
        } catch { XCTAssertEqual(error as? NativeFirebaseWriteSession.Failure, .unavailable) }
        await rejects(relaunched, and: create(), as: .unavailable)
        XCTAssertEqual(relaunched.driver.observations, 0)
        XCTAssertEqual(relaunched.driver.commits, 0)
    }

    private func create() -> NativeFirebaseWriteCommand {
        .createText(contextID: context, itemID: reply, title: "Fixture", text: "Synthetic note", manualTitle: true)
    }

    private func makeParent(origin: String, titleState: String = "pending", title: String = "Fixture") -> NativeFirebaseWriteParent {
        .init(id: context, title: title, originDeviceID: origin, firstItemID: reply,
              titleState: titleState, ready: true, deleting: false)
    }

    private typealias Fixture = (writer: NativeFirebaseWriteSession, auth: NativeFirebaseSession,
                                 policy: TestPolicy, driver: TestWriteDriver, installation: InstallationSessionResult,
                                 receipts: TestReceipts)

    private func fixture(receipts: TestReceipts? = nil, uid: String = "fixture-owner",
                         apiOrigin: String = "https://mdc.example.test", deviceID: String = FirebaseTestAuth.deviceID) async throws -> Fixture {
        let sdk = FirebaseTestAuth()
        sdk.uid = uid
        sdk.grant = .init(uid: uid, mdcDeviceId: deviceID)
        let auth = NativeFirebaseSession(driver: sdk)
        _ = try await auth.signIn(customToken: "fixture-custom-token")
        let device = try self.device(id: deviceID)
        let policy = TestPolicy(device: device)
        let driver = TestWriteDriver()
        let receipts = receipts ?? TestReceipts()
        let writer = NativeFirebaseWriteSession(session: auth, driver: driver, apiOrigin: apiOrigin,
                                                receipts: receipts) { _, bearer in
            XCTAssertEqual(bearer, "fixture-native-bearer")
            return try policy.next()
        }
        let wire = try JSONEncoder().encode(device)
        let raw = String(decoding: wire, as: UTF8.self)
        let proof = try InstallationProof.recovered(
            from: Data("{\"device\":\(raw),\"credential\":\"\(String(repeating: "A", count: 43))\"}".utf8))
        let installation = try InstallationSessionResult.validate(
            Data("{\"uid\":\"\(uid)\",\"device\":\(raw),\"customToken\":\"fixture-custom-token\"}".utf8),
            owner: uid, proof: proof)
        return (writer, auth, policy, driver, installation, receipts)
    }

    private func device(version: Int = 1, name: String = "Fixture", id: String = FirebaseTestAuth.deviceID) throws -> InstallationDevice {
        let raw = """
        {"id":"\(id)","name":"\(name)","platform":"ios","mode":"own","version":\(version),"createdAt":0,"updatedAt":1}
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
    var lastProbe: NativeFirebaseWriteProbe?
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

    func observePending(_ probe: NativeFirebaseWriteProbe) async throws -> NativeFirebaseWriteObservation {
        try probe.requireCurrent()
        observations += 1
        lastProbe = probe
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
    var failRead = false
    var reads = 0

    func receipt(for key: String) throws -> NativeFirebaseWriteReceipt? {
        reads += 1
        if failRead { throw NativeFirebaseWriteSession.Failure.unavailable }
        return records[key]
    }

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
