import Foundation
import Security
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeIpadWriteKeychainSlotTests: XCTestCase {
    func testReadsOnlyPrivatePasscodeSetServiceThenComparesAndReplacesExactBytes() async throws {
        let f = SlotFixture()
        f.security.match = try f.match(f.fresh)
        let before = try await f.slot.read(binding: f.binding, authorize: {})
        XCTAssertEqual(before.state, f.fresh)
        XCTAssertEqual(f.security.reads, 1)
        XCTAssertEqual(f.security.updates, 0)
        let changed = try await f.slot.replace(binding: f.binding, expected: before, state: f.enabling, authorize: {})
        XCTAssertEqual(changed.state, f.enabling)
        XCTAssertEqual(f.security.match?.data, try f.binding.encode(f.enabling))
        XCTAssertEqual(f.security.updates, 1)
        XCTAssertEqual(f.security.selectors.map(\.service),
                       Array(repeating: "com.multidevicecontext.ipad.native-firebase-write-admission.v4", count: 3))
        XCTAssertTrue(f.security.selectors.allSatisfy {
            $0.accessGroup == SlotFixture.group && $0.account == f.binding.account &&
            $0.accessibility == kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly as String &&
            !$0.synchronizable && $0.dataProtection
        })
    }

    func testAbsentLockedCorruptUnboundAndWrongProtectionNeverBecomeIdleOrWrite() async throws {
        let f = SlotFixture()
        for (status, error) in [
            (errSecItemNotFound, NativeIpadWriteKeychainSlot.Failure.missing),
            (errSecInteractionNotAllowed, .protectedDataUnavailable), (errSecNotAvailable, .protectedDataUnavailable),
            (errSecMissingEntitlement, .unavailable),
        ] {
            f.security.readStatus = status
            await reject(error) { _ = try await f.slot.read(binding:f.binding,authorize:{}) }
        }
        f.security.readStatus = errSecSuccess
        for match in [
            try f.match(f.fresh,protection:kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String),
            try f.match(f.fresh,group:"ABCDE12345.com.example.shared"),
            try f.match(f.fresh,service:"com.multidevicecontext.ipad.native-firebase-write.v1"),
            try f.match(f.fresh,synchronized:true),
            try f.match(f.fresh,data:Data("damaged".utf8)),
            try f.match(f.fresh,data:f.fresh.encode(key:f.binding.account)),
            try f.match(f.fresh,data:NativeFirebaseWriteKeychain.idleMarker),
            try f.match(f.fresh,data:Data(repeating:1,count:3073)),
        ] {
            f.security.match = match
            await reject(.invalidRecord) { _ = try await f.slot.read(binding:f.binding,authorize:{}) }
        }
        XCTAssertEqual(f.security.updates,0)
    }

    func testScopeAndCurrentVerifiedProofAreBoundBeforeAnyWrites() async throws {
        let f = SlotFixture()
        f.security.match = try f.match(f.fresh)
        let original = try await f.slot.read(binding:f.binding,authorize:{})
        let rotated = try f.makeBinding(proofByte:9)
        XCTAssertEqual(rotated.account,f.binding.account)
        XCTAssertNotEqual(rotated.proofDigest,f.binding.proofDigest)
        await reject(.invalidRecord) { _ = try await f.slot.read(binding:rotated,authorize:{}) }
        await reject(.invalidRecord) {
            _ = try await f.slot.replace(binding:rotated,expected:original,state:f.enabling,authorize:{})
        }
        let otherLocal = try f.makeBinding(installation:"another-native-installation")
        XCTAssertNotEqual(otherLocal.account,f.binding.account)
        await reject(.invalidRecord) { _ = try await f.slot.read(binding:otherLocal,authorize:{}) }
        XCTAssertThrowsError(try f.makeBinding(owner:"another-owner"))
        XCTAssertThrowsError(try f.makeBinding(origin:"https://another.example.test"))
        XCTAssertThrowsError(try f.makeBinding(deviceID:"99999999-9999-4999-8999-999999999999"))
        XCTAssertThrowsError(try f.makeBinding(mode:.all))
        XCTAssertThrowsError(try f.makeBinding(version:2))
        XCTAssertEqual(f.security.updates,0)
    }

    func testOnlyMonotonicAdmissionTransitionsAndNoPendingOrAdmittedOverwrite() async throws {
        let f = SlotFixture()
        f.security.match = try f.match(f.fresh)
        let fresh = try await f.slot.read(binding:f.binding,authorize:{})
        await reject(.invalidTransition) {
            _ = try await f.slot.replace(binding:f.binding,expected:fresh,state:f.admitted,authorize:{})
        }
        let enabling = try await f.slot.replace(binding:f.binding,expected:fresh,state:f.enabling,authorize:{})
        await reject(.invalidTransition) {
            _ = try await f.slot.replace(binding:f.binding,expected:enabling,state:f.fresh,authorize:{})
        }
        let changedOperation = NativeFirebaseWriteState.enabling(proofDigest:f.binding.proofDigest, operationID:SlotFixture.secret(3))
        await reject(.invalidTransition) {
            _ = try await f.slot.replace(binding:f.binding,expected:enabling,state:changedOperation,authorize:{})
        }
        let admitted = try await f.slot.replace(binding:f.binding,expected:enabling,state:f.admitted,authorize:{})
        await reject(.invalidTransition) {
            _ = try await f.slot.replace(binding:f.binding,expected:admitted,state:f.fresh,authorize:{})
        }
        let existingPending = try f.match(f.pending)
        f.security.match = existingPending
        let pending = try await f.slot.read(binding:f.binding,authorize:{})
        await reject(.invalidTransition) {
            _ = try await f.slot.replace(binding:f.binding,expected:pending,state:f.admitted,authorize:{})
        }
        XCTAssertEqual(f.security.match?.data, existingPending.data)
        XCTAssertEqual(f.security.updates,2)
    }

    func testTwoInstancesOneProcessSerializesCASAndStaleExpectedCannotOverwrite() async throws {
        let f = SlotFixture()
        f.security.match = try f.match(f.fresh)
        let other = NativeIpadWriteKeychainSlot(security:f.security.operations)
        let expected = try await f.slot.read(binding:f.binding,authorize:{})
        async let left = outcome {
            try await f.slot.replace(binding:f.binding,expected:expected,state:f.enabling,authorize:{})
        }
        async let right = outcome {
            try await other.replace(binding:f.binding,expected:expected,state:f.enabling,authorize:{})
        }
        let results = await [left,right]
        XCTAssertEqual(results.compactMap { try? $0.get().state },[f.enabling])
        let failures = results.compactMap { result -> NativeIpadWriteKeychainSlot.Failure? in
            if case .failure(let cause) = result { return cause as? NativeIpadWriteKeychainSlot.Failure }
            return nil
        }
        XCTAssertEqual(failures,[.changed])
        XCTAssertEqual(f.security.updates,1)
    }

    func testDeliberateLocalLossAndUpdateFailureDoNotAddOrRetry() async throws {
        let f = SlotFixture()
        f.security.match = try f.match(f.fresh)
        let snapshot = try await f.slot.read(binding:f.binding,authorize:{})
        f.security.match = nil
        await reject(.missing) {
            _ = try await f.slot.replace(binding:f.binding,expected:snapshot,state:f.enabling,authorize:{})
        }
        XCTAssertEqual(f.security.updates,0)
        XCTAssertNil(f.security.match)

        f.security.match = try f.match(f.fresh)
        f.security.updateStatus = errSecInteractionNotAllowed
        await reject(.protectedDataUnavailable) {
            _ = try await f.slot.replace(binding:f.binding,expected:snapshot,state:f.enabling,authorize:{})
        }
        XCTAssertEqual(f.security.updates,1)
        XCTAssertEqual(f.security.match?.data, try f.binding.encode(f.fresh))
    }

    func testRevocationAtFinalCheckAndCancellationDuringReadCannotUpdate() async throws {
        let f = SlotFixture()
        f.security.match = try f.match(f.fresh)
        let saved = try await f.slot.read(binding:f.binding,authorize:{})
        let gate = TestSlotGate()
        f.security.beforeRead = { gate.invalidate() }
        await reject(.notAuthorized) {
            _ = try await f.slot.replace(binding:f.binding,expected:saved,state:f.enabling,authorize:{ try gate.require() })
        }
        XCTAssertEqual(f.security.updates,0)

        let readEntered = DispatchSemaphore(value:0), releaseRead = DispatchSemaphore(value:0)
        f.security.beforeRead = {
            readEntered.signal()
            _ = releaseRead.wait(timeout:.now() + 5)
        }
        let task = Task {
            try await f.slot.replace(binding:f.binding,expected:saved,state:f.enabling,authorize:{})
        }
        let entered = await waitOffMain(readEntered)
        XCTAssertTrue(entered)
        task.cancel()
        releaseRead.signal()
        do { _ = try await task.value; XCTFail("cancelled task published a replacement") }
        catch is CancellationError {}
        XCTAssertEqual(f.security.updates,0)
    }

    func testCancellationAfterSecurityUpdateStartsNeverPublishesOrRewindsDurableState() async throws {
        let f = SlotFixture()
        f.security.match = try f.match(f.fresh)
        let saved = try await f.slot.read(binding:f.binding,authorize:{})
        let updateEntered = DispatchSemaphore(value:0), releaseUpdate = DispatchSemaphore(value:0)
        f.security.beforeUpdate = {
            updateEntered.signal()
            _ = releaseUpdate.wait(timeout:.now() + 5)
        }
        let task = Task {
            try await f.slot.replace(binding:f.binding,expected:saved,state:f.enabling,authorize:{})
        }
        let entered = await waitOffMain(updateEntered)
        XCTAssertTrue(entered)
        task.cancel()
        releaseUpdate.signal()
        do { _ = try await task.value; XCTFail("cancelled task published a replacement") }
        catch is CancellationError {}
        XCTAssertEqual(f.security.updates,1)
        XCTAssertEqual(f.security.match?.data, try f.binding.encode(f.enabling))
    }

    func testProtectedEnvelopeRejectsExtraFieldsAndHasNoRawCredentials() async throws {
        let f = SlotFixture()
        let data = try f.binding.encode(f.enabling)
        let encoded = String(decoding:data,as:UTF8.self)
        XCTAssertFalse(encoded.contains(SlotFixture.secret(1)))
        XCTAssertFalse(encoded.contains("fixture-owner"))
        XCTAssertFalse(encoded.contains(f.origin))
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with:data) as? [String:Any])
        let payload = try XCTUnwrap(Data(base64Encoded:XCTUnwrap(root["payload"] as? String)))
        let inner = String(decoding:payload,as:UTF8.self)
        XCTAssertFalse(inner.contains(SlotFixture.secret(1)))
        XCTAssertTrue(inner.contains(SlotFixture.secret(2))) // Exact resume uses this operation, never the proof.
        for replacement in [#""version":4,"unknown":true"#, #""version":4,"version":4"#] {
            let malformed = encoded.replacingOccurrences(of:#""version":4"#,with:replacement)
            XCTAssertNotEqual(malformed,encoded)
            f.security.match = try f.match(f.enabling,data:Data(malformed.utf8))
            await reject(.invalidRecord) { _ = try await f.slot.read(binding:f.binding,authorize:{}) }
        }
    }

    private func waitOffMain(_ semaphore: DispatchSemaphore) async -> Bool {
        await withCheckedContinuation { continuation in
            DispatchQueue.global().async {
                continuation.resume(returning: semaphore.wait(timeout:.now() + 5) == .success)
            }
        }
    }

    private func reject(_ result: NativeIpadWriteKeychainSlot.Failure, line: UInt = #line,
                        _ perform: @MainActor () async throws -> Void) async {
        do { try await perform(); XCTFail("operation unexpectedly succeeded",line:line) }
        catch { XCTAssertEqual(error as? NativeIpadWriteKeychainSlot.Failure,result,line:line) }
    }

    private func outcome(_ perform: @MainActor () async throws -> NativeIpadWriteKeychainSlot.Snapshot)
        async -> Result<NativeIpadWriteKeychainSlot.Snapshot,Error> {
        do { return .success(try await perform()) }
        catch { return .failure(error) }
    }
}

@MainActor
private final class SlotFixture {
    nonisolated static let group = "ABCDE12345.com.multidevicecontext.ipad"
    let origin = "https://mdc.example.test"
    let deviceID = "11111111-1111-4111-8111-111111111111"
    let security = FakeSlotSecurity()
    lazy var binding = try! makeBinding()
    lazy var slot = NativeIpadWriteKeychainSlot(security:security.operations)
    var fresh: NativeFirebaseWriteState { .fresh(proofDigest:binding.proofDigest) }
    var enabling: NativeFirebaseWriteState { .enabling(proofDigest:binding.proofDigest,operationID:Self.secret(2)) }
    var admitted: NativeFirebaseWriteState { .admittedIdle(admissionID:"22222222-2222-4222-8222-222222222222") }
    var pending: NativeFirebaseWriteState {
        .admittedPending(admissionID:"22222222-2222-4222-8222-222222222222",
                         receipt:.init(commandDigest:String(repeating:"a",count:64),deviceNameDigest:String(repeating:"b",count:64),
                            evidence:.init(.rename(contextID:deviceID,expectedTitle:"before",title:"after"))))
    }

    func makeBinding(proofByte: UInt8 = 1, installation: String = "fixture-native-local-install",
                     owner overrideOwner: String? = nil, origin overrideOrigin: String? = nil,
                     deviceID overrideDevice: String? = nil, mode: InstallationDevice.Mode = .own,
                     version: Int = 1) throws -> NativeIpadWriteKeychainSlot.Binding {
        let scope = try NativeIpadFirstWriteEnablement.Scope(origin:overrideOrigin ?? origin,owner:overrideOwner ?? "fixture-owner",
                                                            installationID:overrideDevice ?? deviceID)
        let vault = try NativeInstallationVault.Scope(origin:origin,issuer:"https://issuer.example.test/", clientID:"ios",
                                                      owner:"fixture-owner",installation:installation)
        let tokens = NativeVerifiedOidcTokens(identity:.init(issuer:URL(string:"https://issuer.example.test/")!,
            subject:"google-oauth2|synthetic",mdcUID:"fixture-owner"),accessToken:"fixture-bearer",
            refreshToken:"fixture-refresh",expiresAt:.distantFuture,clientID:"ios")
        let proof = try InstallationProof.restored(deviceID:deviceID,credential:Self.secret(proofByte))
        let policy = InstallationDevice(id:deviceID,name:"Fixture",platform:"ios",mode:mode,version:version,createdAt:1,updatedAt:1)
        return try .init(scope:scope,vaultScope:vault,proof:proof,tokens:tokens,policy:policy,privateAccessGroup:Self.group)
    }

    func match(_ state: NativeFirebaseWriteState, protection: String = kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly as String,
               group: String = SlotFixture.group, service: String = "com.multidevicecontext.ipad.native-firebase-write-admission.v4",
               synchronized: Bool = false, data: Data? = nil) throws -> NativeIpadWriteKeychainSlot.Match {
        .init(service:service,account:binding.account,accessGroup:group,accessibility:protection,
              synchronizable:synchronized,data:try data ?? binding.encode(state))
    }

    static func secret(_ seed: UInt8) -> String {
        Data(repeating:seed,count:32).base64EncodedString().replacingOccurrences(of:"=",with:"")
    }
}

private final class TestSlotGate: @unchecked Sendable {
    private let lock = NSLock()
    private var valid = true
    func invalidate() { lock.withLock { valid = false } }
    func require() throws {
        try lock.withLock { if !valid { throw NativeIpadWriteKeychainSlot.Failure.notAuthorized } }
    }
}

private final class FakeSlotSecurity: @unchecked Sendable {
    private struct Storage {
        var match: NativeIpadWriteKeychainSlot.Match?
        var readStatus = errSecSuccess
        var updateStatus = errSecSuccess
        var beforeRead: (@Sendable () -> Void)?
        var beforeUpdate: (@Sendable () -> Void)?
        var reads = 0
        var updates = 0
        var selectors: [NativeIpadWriteKeychainSlot.Selector] = []
    }
    private let lock = NSLock()
    private var storage = Storage()
    var match: NativeIpadWriteKeychainSlot.Match? {
        get { lock.withLock { storage.match } }
        set { lock.withLock { storage.match = newValue } }
    }
    var readStatus: OSStatus {
        get { lock.withLock { storage.readStatus } }
        set { lock.withLock { storage.readStatus = newValue } }
    }
    var updateStatus: OSStatus {
        get { lock.withLock { storage.updateStatus } }
        set { lock.withLock { storage.updateStatus = newValue } }
    }
    var beforeRead: (@Sendable () -> Void)? {
        get { lock.withLock { storage.beforeRead } }
        set { lock.withLock { storage.beforeRead = newValue } }
    }
    var beforeUpdate: (@Sendable () -> Void)? {
        get { lock.withLock { storage.beforeUpdate } }
        set { lock.withLock { storage.beforeUpdate = newValue } }
    }
    var reads: Int { lock.withLock { storage.reads } }
    var updates: Int { lock.withLock { storage.updates } }
    var selectors: [NativeIpadWriteKeychainSlot.Selector] { lock.withLock { storage.selectors } }

    var operations: NativeIpadWriteKeychainSlot.SecurityOperations {
        .init(read: { selector in
            XCTAssertFalse(Thread.isMainThread)
            self.beforeRead?()
            return self.lock.withLock {
                self.storage.reads += 1
                self.storage.selectors.append(selector)
                let match = self.storage.match
                let status = self.storage.readStatus != errSecSuccess ? self.storage.readStatus
                    : match == nil ? errSecItemNotFound : errSecSuccess
                return .init(status:status,match:match)
            }
        }, update: { selector, data in
            XCTAssertFalse(Thread.isMainThread)
            self.beforeUpdate?()
            return self.lock.withLock {
                self.storage.updates += 1
                self.storage.selectors.append(selector)
                let status = self.storage.updateStatus
                if status == errSecSuccess { self.storage.match?.data = data }
                return status
            }
        })
    }
}
