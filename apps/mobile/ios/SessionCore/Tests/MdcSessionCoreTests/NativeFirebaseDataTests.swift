import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeFirebaseDataTests: XCTestCase {
    private let contextID = "9a7cb17b-fdf6-43d9-a1d9-15717588aad5"
    private let foreignID = "a403c08f-5df3-4f71-9e90-50722ea4311b"

    func testDeviceAndBackendMustAgreeBeforeAnyRead() async throws {
        let auth = NativeFirebaseSession(driver: FirebaseTestAuth())
        let sdk = DataFixture()
        let data = NativeFirebaseDataSession(session: auth, driver: sdk)
        let result = try installation()
        XCTAssertThrowsError(try data.activate(installation: result, verifiedDevice: result.device))
        _ = try await auth.signIn(customToken: "fixture-custom-token")
        XCTAssertThrowsError(try data.activate(installation: result, verifiedDevice: try installation(id: foreignID).device))
        do { _ = try await data.refreshContexts(); XCTFail("used unauthorised data port") }
        catch { XCTAssertEqual(error as? NativeFirebaseDataSession.Failure, .unavailable) }
        XCTAssertTrue(sdk.scopes.isEmpty)
    }

    func testOwnScopeAndForeignParentNeverReachItemDispatch() async throws {
        let (data, sdk, _) = try await fixture()
        sdk.contexts = .init(records: [context(origin: FirebaseTestAuth.deviceID)])
        let contexts = try await data.refreshContexts()
        XCTAssertEqual(contexts.first?.id, contextID)
        XCTAssertEqual(sdk.scopes.first?.uid, "fixture-owner")
        XCTAssertEqual(sdk.scopes.first?.mode, .own)
        XCTAssertEqual(sdk.scopes.first?.deviceID, FirebaseTestAuth.deviceID)
        sdk.parent = .init(records: [context(origin: foreignID)])
        do { _ = try await data.refreshItems(contextID: contextID); XCTFail("returned foreign items") }
        catch { XCTAssertEqual(error as? NativeFirebaseDataSession.Failure, .invalidScope) }
        XCTAssertEqual(sdk.itemReads, 0)
    }

    func testVerifiedModeChangeAndFixedTypedItemProjection() async throws {
        let (data, sdk, _) = try await fixture(mode: "all")
        sdk.parent = .init(records: [context(origin: foreignID)])
        let item = NativeFirebaseItem(id: foreignID, contextID: contextID, deviceID: foreignID,
                                      deviceName: "Fixture", createdAt: 123, ready: true, content: .text("note"))
        sdk.items = .init(records: [item])
        let actual = try await data.refreshItems(contextID: contextID)
        XCTAssertEqual(actual, [item])
        XCTAssertTrue(sdk.scopes.allSatisfy { $0.mode == .all })
        do { _ = try await data.refreshItems(contextID: "../devices"); XCTFail("accepted unchecked path") }
        catch { XCTAssertEqual(error as? NativeFirebaseDataSession.Failure, .invalidScope) }
        XCTAssertEqual(sdk.itemReads, 1)
    }

    func testCachePendingWritesMalformedAndDuplicatesFailClosed() async throws {
        let (data, sdk, _) = try await fixture()
        let own = context(origin: FirebaseTestAuth.deviceID)
        for page in [NativeFirebaseRead(records: [own], fromCache: true),
                     NativeFirebaseRead(records: [own], hasPendingWrites: true),
                     NativeFirebaseRead(records: [own, own]),
                     NativeFirebaseRead(records: [context(origin: foreignID)])] {
            sdk.contexts = page
            do { _ = try await data.refreshContexts(); XCTFail("returned an unsafe page") }
            catch { XCTAssertNotNil(error as? NativeFirebaseDataSession.Failure) }
        }
    }

    func testLatePageCannotCrossSignOutOrARefreshedGeneration() async throws {
        let (data, sdk, auth) = try await fixture()
        sdk.contexts = .init(records: [context(origin: FirebaseTestAuth.deviceID)])
        sdk.suspendContexts = true
        let late = Task { try await data.refreshContexts() }
        await sdk.waitForContexts()
        _ = try await auth.refreshGrant()
        sdk.finishContexts()
        do { _ = try await late.value; XCTFail("returned a prior generation") }
        catch { XCTAssertEqual(error as? NativeFirebaseDataSession.Failure, .stale) }
        do { _ = try await data.refreshContexts(); XCTFail("refresh authorised data without backend check") }
        catch { XCTAssertEqual(error as? NativeFirebaseDataSession.Failure, .unavailable) }
    }

    func testExpiredScopeDoesNotDispatchAfterCredentialSuspension() async throws {
        let (data, sdk, _) = try await fixture()
        sdk.suspendContexts = true
        sdk.verifyBeforeDispatch = true
        let request = Task { try await data.refreshContexts() }
        await sdk.waitForContexts()
        data.invalidate()
        sdk.finishContexts()
        do { _ = try await request.value; XCTFail("authorized an invalidated scope") }
        catch { XCTAssertEqual(error as? NativeFirebaseDataSession.Failure, .stale) }
        XCTAssertEqual(sdk.contextDispatches, 0)
    }

    func testVerifiedDeviceModeCannotRollBackOrSilentlyChangeAtSameVersion() async throws {
        let (data, _, _) = try await fixture()
        let result = try installation()
        try data.activate(installation: result, verifiedDevice: installation(mode: "own", version: 7).device)
        XCTAssertThrowsError(try data.activate(installation: result,
                                                verifiedDevice: installation(mode: "all", version: 6).device))
        XCTAssertThrowsError(try data.activate(installation: result,
                                                verifiedDevice: installation(mode: "all", version: 7).device))
    }

    func testRecordsOverLimitAreNotReportedAsACompleteList() async throws {
        let (data, sdk, _) = try await fixture()
        let own = context(origin: FirebaseTestAuth.deviceID)
        sdk.contexts = .init(records: Array(repeating: own, count: NativeFirebaseDataSession.maximumRecords + 1))
        do { _ = try await data.refreshContexts(); XCTFail("truncated an oversized result") }
        catch { XCTAssertEqual(error as? NativeFirebaseDataSession.Failure, .oversized) }
    }

    private func context(origin: String) -> NativeFirebaseContext {
        .init(id: contextID, title: "Synthetic title", originDeviceID: origin, createdAt: 100, updatedAt: 200)
    }

    private func fixture(mode: String = "own") async throws -> (NativeFirebaseDataSession, DataFixture, NativeFirebaseSession) {
        let auth = NativeFirebaseSession(driver: FirebaseTestAuth())
        _ = try await auth.signIn(customToken: "fixture-custom-token")
        let sdk = DataFixture()
        let data = NativeFirebaseDataSession(session: auth, driver: sdk)
        let result = try installation()
        try data.activate(installation: result, verifiedDevice: installation(mode: mode, version: 2).device)
        return (data, sdk, auth)
    }

    private func installation(id: String = FirebaseTestAuth.deviceID, mode: String = "own", version: Int = 1) throws -> InstallationSessionResult {
        let credential = String(repeating: "A", count: 43)
        let device = """
        {"id":"\(id)","name":"Fixture","platform":"ios","mode":"\(mode)","version":\(version),"createdAt":0,"updatedAt":1}
        """
        let proof = try InstallationProof.recovered(
            from: Data("{\"device\":\(device),\"credential\":\"\(credential)\"}".utf8))
        return try InstallationSessionResult.validate(
            Data("{\"uid\":\"fixture-owner\",\"device\":\(device),\"customToken\":\"fixture-custom-token\"}".utf8),
            owner: "fixture-owner", proof: proof)
    }
}

@MainActor
private final class DataFixture: NativeFirebaseDataDriver {
    var scopes: [NativeFirebaseScope] = []
    var contexts = NativeFirebaseRead<NativeFirebaseContext>(records: [])
    var parent = NativeFirebaseRead<NativeFirebaseContext>(records: [])
    var items = NativeFirebaseRead<NativeFirebaseItem>(records: [])
    var itemReads = 0
    var contextDispatches = 0
    var verifyBeforeDispatch = false
    var suspendContexts = false
    private var completion: CheckedContinuation<Void, Never>?
    private var started: CheckedContinuation<Void, Never>?

    func readContexts(scope: NativeFirebaseScope) async throws -> NativeFirebaseRead<NativeFirebaseContext> {
        scopes.append(scope)
        if suspendContexts {
            await withCheckedContinuation { pending in
                completion = pending
                started?.resume()
                started = nil
            }
        }
        if verifyBeforeDispatch { try scope.requireCurrent() }
        contextDispatches += 1
        return contexts
    }

    func readContext(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseContext> {
        scopes.append(scope)
        return parent
    }

    func readItems(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseItem> {
        scopes.append(scope)
        itemReads += 1
        return items
    }

    func waitForContexts() async {
        if completion != nil { return }
        await withCheckedContinuation { started = $0 }
    }

    func finishContexts() {
        let pending = completion
        completion = nil
        pending?.resume()
    }
}
