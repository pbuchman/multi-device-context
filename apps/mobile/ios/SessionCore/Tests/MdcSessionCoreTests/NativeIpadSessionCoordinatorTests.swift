import CryptoKit
import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeIpadSessionCoordinatorTests: XCTestCase {
    func testInteractiveWorkspaceAccountPersistsAcrossRefreshAndClearsWhenSwitchStarts() async throws {
        let account = try XCTUnwrap(NativeIpadWorkspaceAccount(name: "Fixture Person", verifiedEmail: "fixture@example.test"))
        let fixture = try await fixture(failFirstConfig: false, workspaceEnabled: true, interactiveAccount: account)
        let coordinator = fixture.coordinator
        XCTAssertNil(coordinator.workspaceAccount)
        XCTAssertNil(coordinator.workspaceOwnerFingerprint)

        try await coordinator.signIn { url in
            XCTAssertEqual(coordinator.phase, .working)
            XCTAssertNil(coordinator.workspaceAccount)
            XCTAssertNil(coordinator.workspaceOwnerFingerprint)
            return try await fixture.network.authorize(url)
        }
        XCTAssertEqual(coordinator.phase, .ready)
        XCTAssertEqual(coordinator.workspaceAccount, account)
        let fingerprint = "84e31c195a3ca1eb7b4b427b2aa89b8516229b7d4b682f5d7c5f9d863d69860c"
        XCTAssertEqual(coordinator.workspaceOwnerFingerprint, fingerprint)
        XCTAssertNil(coordinator.workspaceScope, "Account display is available before workspace access is approved")

        await coordinator.resumeIfNeeded(force: true)
        XCTAssertEqual(coordinator.workspaceAccount, account)
        XCTAssertEqual(coordinator.workspaceOwnerFingerprint, fingerprint)
        let userInfoRequests = await fixture.network.userInfoRequests
        XCTAssertEqual(userInfoRequests, 0)

        do {
            try await coordinator.signIn(selectAccount: true) { _ in
                XCTAssertEqual(coordinator.phase, .working)
                XCTAssertNil(coordinator.workspaceAccount)
                XCTAssertNil(coordinator.workspaceOwnerFingerprint)
                throw CancellationError()
            }
            XCTFail("Cancelled account switch succeeded")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertEqual(coordinator.phase, .signedOut)
        XCTAssertNil(coordinator.workspaceAccount)
        XCTAssertNil(coordinator.workspaceOwnerFingerprint)
    }

    func testInteractiveWorkspaceSignInRequiresUsableProfileBeforeInstallation() async throws {
        let fixture = try await fixture(failFirstConfig: false, workspaceEnabled: true)
        do {
            try await fixture.coordinator.signIn { try await fixture.network.authorize($0) }
            XCTFail("Workspace sign-in accepted an ID token without a usable profile")
        } catch { XCTAssertEqual(error as? NativeIDTokenError, .invalidClaims) }
        XCTAssertEqual(fixture.coordinator.phase, .signedOut)
        XCTAssertEqual(fixture.coordinator.lastSignInFailure, "oidc.verification-failed")
        XCTAssertNil(fixture.coordinator.workspaceAccount)
        XCTAssertNil(fixture.coordinator.workspaceOwnerFingerprint)
        XCTAssertFalse(try fixture.vault.hasSelection())
    }

    func testLegacyAccountMigrationFetchesMatchingUserInfoAndPersistsDisplay() async throws {
        let fixture = try await fixture(failFirstConfig: false, workspaceEnabled: true)
        let coordinator = fixture.coordinator
        let fingerprint = "84e31c195a3ca1eb7b4b427b2aa89b8516229b7d4b682f5d7c5f9d863d69860c"
        let name = "Fixture Person"
        let email = "fixture@example.test"
        XCTAssertNil(coordinator.workspaceAccount)

        await coordinator.resumeIfNeeded()
        XCTAssertEqual(coordinator.phase, .ready)
        XCTAssertEqual(coordinator.workspaceOwnerFingerprint, fingerprint)
        XCTAssertEqual(coordinator.workspaceAccount?.name, name)
        XCTAssertEqual(coordinator.workspaceAccount?.email, email)
        await coordinator.resumeIfNeeded(force: true)
        XCTAssertEqual(coordinator.workspaceAccount?.name, name)
        XCTAssertEqual(coordinator.workspaceAccount?.email, email)
        let userInfoRequests = await fixture.network.userInfoRequests
        XCTAssertEqual(userInfoRequests, 1)
        let pending = try XCTUnwrap(fixture.vault.beginRotation())
        XCTAssertEqual(pending.tokens.identity.workspaceAccount, coordinator.workspaceAccount)
        XCTAssertEqual(pending.tokens.refreshToken, "fixture-new-refresh-2")

        try coordinator.signOut()
        XCTAssertNil(coordinator.workspaceAccount)
        XCTAssertNil(coordinator.workspaceOwnerFingerprint)
    }

    func testLegacyAccountWithoutUsableMatchingUserInfoRequiresInteractiveSignIn() async throws {
        let cases = [
            (200, #"{"sub":"google-oauth2|different","name":"Fixture"}"#, "profile.verification-failed"),
            (200, #"{"sub":"google-oauth2|different","sub":"google-oauth2|synthetic","name":"Fixture"}"#, "profile.verification-failed"),
            (200, #"{"sub":"google-oauth2|synthetic","email":"fixture@example.test","email_verified":false}"#, "profile.verification-failed"),
            (302, #"{"sub":"google-oauth2|synthetic","name":"Fixture"}"#, "profile.reauthenticate"),
        ]
        for (status, json, reason) in cases {
            let response = NativeMdcControlPlane.Response(status: status, body: Data(json.utf8), mimeType: "application/json")
            let fixture = try await fixture(failFirstConfig: false, workspaceEnabled: true, userInfo: response)
            let coordinator = fixture.coordinator
            await coordinator.resumeIfNeeded()
            XCTAssertEqual(coordinator.phase, .signedOut)
            XCTAssertEqual(coordinator.lastSignInFailure, reason)
            XCTAssertNil(coordinator.workspaceAccount)
            XCTAssertNil(coordinator.workspaceOwnerFingerprint)
            XCTAssertFalse(try fixture.vault.hasSelection())
        }
    }

    func testWorkspaceProfileRequiresMatchingFirebaseGrant() async throws {
        let account = try XCTUnwrap(NativeIpadWorkspaceAccount(name: "Fixture", verifiedEmail: nil))
        let fixture = try await fixture(failFirstConfig: false, workspaceEnabled: true, interactiveAccount: account)
        fixture.sdk.grant = .init(uid: "different-owner", mdcDeviceId: fixture.sdk.grant.mdcDeviceId)
        do {
            try await fixture.coordinator.signIn { try await fixture.network.authorize($0) }
            XCTFail("Workspace sign-in accepted a different Firebase owner")
        } catch { XCTAssertEqual(error as? InstallationSessionError, .invalidSession) }
        XCTAssertEqual(fixture.coordinator.phase, .signedOut)
        XCTAssertNil(fixture.coordinator.workspaceAccount)
        XCTAssertNil(fixture.coordinator.workspaceOwnerFingerprint)
        XCTAssertFalse(try fixture.vault.hasSelection())
    }

    func testInteractiveFailureRetainsOnlyStaticCodeAndPreservesOriginalError() async throws {
        let fixture = try await fixture(failFirstConfig: false)
        let original = NSError(domain: "fixture-account-and-callback-data", code: 123_456,
                               userInfo: [NSLocalizedDescriptionKey: "fixture-provider-secret"])
        do {
            try await fixture.coordinator.signIn { _ in throw original }
            XCTFail("Browser failure completed sign-in")
        } catch { XCTAssertEqual(error as NSError, original) }
        XCTAssertEqual(fixture.coordinator.phase, .signedOut)
        XCTAssertEqual(fixture.coordinator.lastSignInFailure, "browser.failed")
        XCTAssertNil(fixture.coordinator.lastEnrollmentFingerprint)
        XCTAssertFalse(try fixture.vault.hasSelection())

        do {
            try await fixture.coordinator.signIn { _ in
                XCTAssertNil(fixture.coordinator.lastSignInFailure)
                try fixture.coordinator.signOut()
                throw original
            }
            XCTFail("Sign-out failed to stop an existing browser attempt")
        } catch { }
        XCTAssertNil(fixture.coordinator.lastSignInFailure)
    }

    func testRevalidationDenialRetainsEnrollmentFingerprintUntilSignOut() async throws {
        let fixture = try await fixture(failFirstConfig: false)
        await fixture.network.revokeAccess()
        await fixture.coordinator.resumeIfNeeded()
        XCTAssertEqual(fixture.coordinator.phase, .signedOut)
        XCTAssertEqual(fixture.coordinator.lastSignInFailure, "revalidate.denied")
        XCTAssertEqual(fixture.coordinator.lastEnrollmentFingerprint, "bd7662a5eeb41614e720d477")
        XCTAssertFalse(try fixture.vault.hasSelection())
        try fixture.coordinator.signOut()
        XCTAssertNil(fixture.coordinator.lastSignInFailure)
        XCTAssertNil(fixture.coordinator.lastEnrollmentFingerprint)
    }

    func testPreflightFailureLeavesRefreshUntouchedAndNextForegroundRestores() async throws {
        let fixture = try await fixture(failFirstConfig: true)
        await fixture.coordinator.resumeIfNeeded()
        XCTAssertEqual(fixture.coordinator.phase, .signedOut)
        XCTAssertEqual(fixture.coordinator.lastSignInFailure, "configuration.retry-later")
        XCTAssertNil(fixture.coordinator.lastEnrollmentFingerprint)
        XCTAssertTrue(try fixture.vault.hasSelection())
        let first = await fixture.network.stats()
        XCTAssertEqual(first.config, 1)
        XCTAssertEqual(first.refresh, 0)
        async let left: Void = fixture.coordinator.resumeIfNeeded()
        async let right: Void = fixture.coordinator.resumeIfNeeded()
        _ = await (left, right)
        XCTAssertEqual(fixture.coordinator.phase, .ready)
        XCTAssertNil(fixture.coordinator.lastSignInFailure)
        XCTAssertEqual(fixture.coordinator.lastEnrollmentFingerprint, "bd7662a5eeb41614e720d477")
        let final = await fixture.network.stats()
        XCTAssertEqual(final.config, 2)
        XCTAssertEqual(final.refresh, 1)
        XCTAssertEqual(final.enroll, 0)
    }

    func testInFlightCloudReadNeverRepliesAfterNativeSignOut() async throws {
        let fixture = try await fixture(failFirstConfig: false)
        await fixture.coordinator.resumeIfNeeded()
        XCTAssertEqual(fixture.coordinator.phase, .ready)
        fixture.sdk.readWillReturn = { [weak coordinator = fixture.coordinator] in try? coordinator?.signOut() }
        do {
            try await fixture.coordinator.deliverContexts { _ in XCTFail("WebKit received stale user data") }
            XCTFail("Cloud read remained authorized after sign-out")
        } catch { XCTAssertEqual(fixture.coordinator.phase, .signedOut) }
    }

    func testReadReadyDoesNotPermitWriteAndForegroundLossStopsBeforeSDK() async throws {
        let fixtureDisabled = try await fixture(failFirstConfig: false)
        await fixtureDisabled.coordinator.resumeIfNeeded()
        XCTAssertEqual(fixtureDisabled.coordinator.phase, .ready)
        let command = NativeFirebaseWriteCommand.replyText(contextID: "11111111-1111-4111-8111-111111111111",
            itemID: "22222222-2222-4222-8222-222222222222", text: "Fixture")
        do {
            try await fixtureDisabled.coordinator.deliverWrite(command, foregroundActive: { true }) {
                XCTFail("Read readiness must not enable writes")
            }
            XCTFail("Unconfigured writer passed")
        } catch { XCTAssertEqual(error as? NativeSessionLifecycle.Failure, .stale) }

        let fixtureEnabled = try await fixture(failFirstConfig: false, writesEnabled: true)
        await fixtureEnabled.coordinator.resumeIfNeeded()
        var foregroundChecks = 0
        do {
            try await fixtureEnabled.coordinator.deliverWrite(command, foregroundActive: {
                foregroundChecks += 1
                return foregroundChecks == 1
            }) { XCTFail("Ineligible write was acknowledged") }
            XCTFail("Background write passed")
        } catch { XCTAssertEqual(error as? NativeSessionLifecycle.Failure, .stale) }
        XCTAssertEqual(foregroundChecks, 2)
        XCTAssertEqual(fixtureEnabled.sdk.writeObservations, 0)
    }

    func testWriteTargetDenialKeepsSessionButConfirmedAuthorityRevocationSignsOut() async throws {
        let test = try await fixture(failFirstConfig: false, writesEnabled: true)
        await test.coordinator.resumeIfNeeded()
        let command = NativeFirebaseWriteCommand.replyText(contextID: "11111111-1111-4111-8111-111111111111",
            itemID: "22222222-2222-4222-8222-222222222222", text: "Fixture")
        do {
            try await test.coordinator.deliverWrite(command, foregroundActive: { true }) {
                XCTFail("Denied write acknowledged")
            }
            XCTFail("Denied target passed")
        } catch { XCTAssertEqual(error as? NativeFirebaseWriteSession.Failure, .denied) }
        XCTAssertEqual(test.coordinator.phase, .ready)
        XCTAssertTrue(try test.vault.hasSelection())

        await test.network.revokeAccess()
        do {
            try await test.coordinator.deliverWrite(command, foregroundActive: { true }) {
                XCTFail("Revoked write acknowledged")
            }
            XCTFail("Revoked device passed")
        } catch { XCTAssertEqual(error as? NativeFirebaseWriteSession.Failure, .authorityRevoked) }
        XCTAssertEqual(test.coordinator.phase, .signedOut)
        XCTAssertFalse(try test.vault.hasSelection())
    }

    func testProtectedReadWhileForegroundedRefreshesExpiredProviderSession() async throws {
        let test = try await fixture(failFirstConfig: false)
        await test.coordinator.resumeIfNeeded()
        XCTAssertEqual(test.coordinator.phase, .ready)
        test.clock.now.addTimeInterval(301)
        var delivered = 0
        try await test.coordinator.deliverContexts { delivered = $0.count }
        XCTAssertEqual(delivered, 1)
        let stats = await test.network.stats()
        XCTAssertEqual(stats.config, 2)
        XCTAssertEqual(stats.refresh, 2)
        XCTAssertEqual(stats.enroll, 0)
    }

    func testNativeAttachmentRequiresExactVisibleItemAndCleansAfterPresentation() async throws {
        let scratch = try attachmentScratch()
        defer { try? FileManager.default.removeItem(at: scratch) }
        let download = try attachmentFixture(scratch: scratch)
        let fixture = try await fixture(failFirstConfig: false, attachmentDownloader: download)
        await fixture.coordinator.resumeIfNeeded()
        XCTAssertTrue(fixture.coordinator.hasAttachmentSharing)
        let parent = "22222222-2222-4222-8222-222222222222"
        let item = "33333333-3333-4333-8333-333333333333"
        fixture.sdk.visibleItems = [attachmentRecord(context: parent, item: item)]
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item, foregroundActive: { true }) { _ in
                XCTFail("An allowed but never presented attachment reached the Share Sheet")
                return .completed
            }
            XCTFail("A native attachment request did not require prior delivery")
        } catch { XCTAssertEqual(error as? NativeAttachmentDownload.Failure, .denied) }
        try await fixture.coordinator.deliverItems(contextID: parent) { XCTAssertEqual($0.map(\.id), [item]) }
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: "44444444-4444-4444-8444-444444444444",
                foregroundActive: { true }) { _ in
                    XCTFail("Unlisted attachment became visible")
                    return .completed
                }
            XCTFail("Unknown item passed")
        } catch { XCTAssertEqual(error as? NativeAttachmentDownload.Failure, .denied) }
        fixture.clock.now.addTimeInterval(301)
        XCTAssertFalse(fixture.coordinator.hasAttachmentSharing)
        XCTAssertTrue(fixture.coordinator.canRequestAttachmentSharing)
        let result = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item, foregroundActive: { true }) { file in
            XCTAssertEqual(try Data(contentsOf: file.url), Data([1, 2, 3, 4]))
            return .cancelled
        }
        XCTAssertEqual(result, .cancelled)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: scratch.path).isEmpty)
    }

    func testNativeAttachmentChangedDuringFetchNeverReachesShareSheet() async throws {
        let scratch = try attachmentScratch()
        defer { try? FileManager.default.removeItem(at: scratch) }
        let download = try attachmentFixture(scratch: scratch)
        let fixture = try await fixture(failFirstConfig: false, attachmentDownloader: download)
        await fixture.coordinator.resumeIfNeeded()
        let parent = "22222222-2222-4222-8222-222222222222"
        let item = "33333333-3333-4333-8333-333333333333"
        fixture.sdk.visibleItems = [attachmentRecord(context: parent, item: item)]
        try await fixture.coordinator.deliverItems(contextID: parent) { XCTAssertEqual($0.map(\.id), [item]) }
        fixture.sdk.itemsWillReturn = { [weak sdk = fixture.sdk] in sdk?.visibleItems = [] }
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item, foregroundActive: { true }) { _ in
                XCTFail("Replaced attachment reached share sheet")
                return .completed
            }
            XCTFail("Stale attachment passed")
        } catch { XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: scratch.path).isEmpty) }
    }

    func testNativeAttachmentAllowsOnePresenterAndSignOutImmediatelyRemovesStagedBytes() async throws {
        let scratch = try attachmentScratch()
        defer { try? FileManager.default.removeItem(at: scratch) }
        let download = try attachmentFixture(scratch: scratch)
        let fixture = try await fixture(failFirstConfig: false, attachmentDownloader: download)
        await fixture.coordinator.resumeIfNeeded()
        let parent = "22222222-2222-4222-8222-222222222222"
        let item = "33333333-3333-4333-8333-333333333333"
        fixture.sdk.visibleItems = [attachmentRecord(context: parent, item: item)]
        try await fixture.coordinator.deliverItems(contextID: parent) { XCTAssertEqual($0.map(\.id), [item]) }
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item, foregroundActive: { true }) { file in
                XCTAssertTrue(FileManager.default.fileExists(atPath: file.url.path))
                do {
                    _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item,
                        foregroundActive: { true }) { _ in
                            XCTFail("Second native Share Sheet appeared")
                            return .completed
                        }
                    XCTFail("Duplicate share passed")
                } catch { XCTAssertEqual(error as? NativeAttachmentDownload.Failure, .unavailable) }
                try fixture.coordinator.signOut()
                XCTAssertFalse(FileManager.default.fileExists(atPath: file.url.path))
                return .cancelled
            }
            XCTFail("Old presenter reported a success after sign-out")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertFalse(fixture.coordinator.hasAttachmentSharing)
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: scratch.path).isEmpty)
    }

    func testNativeAttachmentNavigationSceneLossAndChangedPolicyFencePresentation() async throws {
        let scratch = try attachmentScratch()
        defer { try? FileManager.default.removeItem(at: scratch) }
        let download = try attachmentFixture(scratch: scratch)
        let fixture = try await fixture(failFirstConfig: false, attachmentDownloader: download)
        await fixture.coordinator.resumeIfNeeded()
        let parent = "22222222-2222-4222-8222-222222222222"
        let item = "33333333-3333-4333-8333-333333333333"
        fixture.sdk.visibleItems = [attachmentRecord(context: parent, item: item)]
        try await fixture.coordinator.deliverItems(contextID: parent) { _ in }
        fixture.coordinator.invalidateDeliveredAttachments()
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item, foregroundActive: { true }) { _ in
                XCTFail("Reloaded document used an old visible item")
                return .completed
            }
            XCTFail("Attachment from previous document passed")
        } catch { XCTAssertEqual(error as? NativeAttachmentDownload.Failure, .denied) }
        try await fixture.coordinator.deliverItems(contextID: parent) { _ in }
        var sceneChecks = 0
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item, foregroundActive: {
                sceneChecks += 1
                return sceneChecks < 6
            }) { _ in
                XCTFail("Inactive originating scene received file")
                return .completed
            }
            XCTFail("Inactive originating scene passed")
        } catch { XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: scratch.path).isEmpty) }
        XCTAssertEqual(sceneChecks, 6)

        await fixture.network.advancePolicyVersion()
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item, foregroundActive: { true }) { _ in
                XCTFail("Stale device policy presented file")
                return .completed
            }
            XCTFail("Old attachment projection under new policy passed")
        } catch { XCTAssertEqual(error as? NativeAttachmentDownload.Failure, .denied) }
    }

    func testReturningToContextListClearsVisibleAttachmentAndCancelsCurrentShare() async throws {
        let scratch = try attachmentScratch()
        defer { try? FileManager.default.removeItem(at: scratch) }
        let download = try attachmentFixture(scratch: scratch)
        let fixture = try await fixture(failFirstConfig: false, attachmentDownloader: download)
        await fixture.coordinator.resumeIfNeeded()
        let parent = "22222222-2222-4222-8222-222222222222"
        let item = "33333333-3333-4333-8333-333333333333"
        fixture.sdk.visibleItems = [attachmentRecord(context: parent, item: item)]
        try await fixture.coordinator.deliverItems(contextID: parent) { _ in }
        try await fixture.coordinator.deliverContexts { _ in }
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item,
                foregroundActive: { true }) { _ in
                    XCTFail("No longer displayed attachment reached Share")
                    return .completed
                }
            XCTFail("Context list did not clear the previous attachment projection")
        } catch { XCTAssertEqual(error as? NativeAttachmentDownload.Failure, .denied) }
        try await fixture.coordinator.deliverItems(contextID: parent) { _ in }
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item,
                foregroundActive: { true }) { file in
                    XCTAssertTrue(FileManager.default.fileExists(atPath: file.url.path))
                    // The list read may fail while the cancelling share unwinds;
                    // navigation must still remove our staged copy immediately.
                    try? await fixture.coordinator.deliverContexts { _ in }
                    XCTAssertFalse(FileManager.default.fileExists(atPath: file.url.path))
                    return .cancelled
                }
            XCTFail("Share remained active after returning to list")
        } catch { XCTAssertTrue(error is CancellationError) }
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: scratch.path).isEmpty)
    }

    func testOlderDetailCompletionCannotReplyOrSeedShareAfterNewListIntent() async throws {
        let scratch = try attachmentScratch()
        defer { try? FileManager.default.removeItem(at: scratch) }
        let download = try attachmentFixture(scratch: scratch)
        let fixture = try await fixture(failFirstConfig: false, attachmentDownloader: download)
        await fixture.coordinator.resumeIfNeeded()
        let parent = "22222222-2222-4222-8222-222222222222"
        let item = "33333333-3333-4333-8333-333333333333"
        fixture.sdk.visibleItems = [attachmentRecord(context: parent, item: item)]
        let barrier = IpadFixtureReadBarrier()
        fixture.sdk.itemsBarrier = { await barrier.enter() }
        var replies = 0
        let older = Task { @MainActor in
            try await fixture.coordinator.deliverItems(contextID: parent) { _ in replies += 1 }
        }
        await barrier.awaitEntered()
        // The newer list can be denied by the read-overlap fence; it still
        // changes the intended view before the old read can publish.
        try? await fixture.coordinator.deliverContexts { _ in }
        barrier.release()
        fixture.sdk.itemsBarrier = nil
        do { try await older.value; XCTFail("Stale view replied") } catch { }
        XCTAssertEqual(replies, 0)
        do {
            _ = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item,
                foregroundActive: { true }) { _ in
                    XCTFail("Stale detail repopulated share metadata")
                    return .completed
                }
            XCTFail("Old attachment could be shared")
        } catch { XCTAssertEqual(error as? NativeAttachmentDownload.Failure, .denied) }
    }

    func testFirstLivePolicyMustMatchDataAlreadyDeliveredToRenderer() async throws {
        let fixture = try await fixture(failFirstConfig: false, liveEnabled: true)
        await fixture.coordinator.resumeIfNeeded()
        try await fixture.coordinator.deliverContexts { _ in }
        await fixture.network.advancePolicyVersion()
        do {
            _ = try await fixture.coordinator.startLiveView(.contexts, foregroundActive: { true })
            XCTFail("New policy started a listener over rows delivered under old policy")
        } catch { }
        XCTAssertTrue(fixture.sdk.liveObservedViews.isEmpty)
    }

    func testLiveDetailParentDenialDoesNotSubscribeOrFallbackToContexts() async throws {
        let fixture = try await fixture(failFirstConfig: false, liveEnabled: true)
        await fixture.coordinator.resumeIfNeeded()
        let parent = "22222222-2222-4222-8222-222222222222"
        try await fixture.coordinator.deliverItems(contextID: parent) { _ in }
        fixture.sdk.liveParentAllowed = false
        do {
            _ = try await fixture.coordinator.startLiveView(.items(contextID: parent), foregroundActive: { true })
            XCTFail("Denied parent acquired a listener")
        } catch { }
        XCTAssertEqual(fixture.sdk.liveValidatedParents, [.items(contextID: parent)])
        XCTAssertTrue(fixture.sdk.liveObservedViews.isEmpty)
        do {
            _ = try await fixture.coordinator.startLiveView(.contexts, foregroundActive: { true })
            XCTFail("Detail folded into a broader view")
        } catch { }
        XCTAssertTrue(fixture.sdk.liveObservedViews.isEmpty)
    }

    func testValidLiveNotificationHidesStaleRowsWithoutCancellingShare() async throws {
        let scratch = try attachmentScratch()
        defer { try? FileManager.default.removeItem(at: scratch) }
        let download = try attachmentFixture(scratch: scratch)
        let fixture = try await fixture(failFirstConfig: false, attachmentDownloader: download, liveEnabled: true)
        await fixture.coordinator.resumeIfNeeded()
        let parent = "22222222-2222-4222-8222-222222222222"
        let item = "33333333-3333-4333-8333-333333333333"
        fixture.sdk.visibleItems = [attachmentRecord(context: parent, item: item)]
        try await fixture.coordinator.deliverItems(contextID: parent) { _ in }
        let handle = try await fixture.coordinator.startLiveView(.items(contextID: parent), foregroundActive: { true })
        fixture.sdk.liveEmit?(.snapshot(fromCache: false, hasPendingWrites: false))
        let share = try await fixture.coordinator.shareAttachment(contextID: parent, itemID: item, foregroundActive: { true }) { file in
            try await fixture.coordinator.deliverLiveChange(handle) { XCTAssertEqual($0, .changed) }
            XCTAssertTrue(FileManager.default.fileExists(atPath: file.url.path))
            XCTAssertEqual(fixture.sdk.liveCancels, 0)
            fixture.sdk.liveEmit?(.snapshot(fromCache: false, hasPendingWrites: false))
            return .cancelled
        }
        XCTAssertEqual(share, .cancelled)
        try await fixture.coordinator.deliverLiveChange(handle) { XCTAssertEqual($0, .changed) }
        try await fixture.coordinator.deliverItems(contextID: parent) { _ in }
        XCTAssertEqual(fixture.sdk.liveObservedViews, [.items(contextID: parent)])
        XCTAssertEqual(fixture.sdk.liveCancels, 0)
        try await fixture.coordinator.deliverContexts { _ in }
        XCTAssertEqual(fixture.sdk.liveCancels, 1)
        try await fixture.coordinator.deliverLiveChange(handle) { XCTAssertEqual($0, .unavailable) }
    }

    private func attachmentFixture(scratch: URL) throws -> NativeAttachmentDownload {
        try .init(origin: URL(string: "https://mdc.example.test")!, scratchRoot: scratch) { request, head, body in
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-firebase-bearer")
            try await head(.init(url: request.url, status: 200, length: "4", type: "application/pdf", encoding: nil))
            try await body(Data([1, 2, 3, 4]))
        }
    }

    private func attachmentRecord(context: String, item: String) -> NativeFirebaseItem {
        .init(id: item, contextID: context, deviceID: "11111111-1111-4111-8111-111111111111",
              deviceName: "iPad", createdAt: 1, ready: true, content: .attachment(name: "Fixture.pdf", contentType: "application/pdf", size: 4))
    }

    private func attachmentScratch() throws -> URL {
        let scratch = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false)
        return scratch
    }

    private func fixture(failFirstConfig: Bool, writesEnabled: Bool = false, attachmentDownloader: NativeAttachmentDownload? = nil,
                         liveEnabled: Bool = false, workspaceEnabled: Bool = false,
                         interactiveAccount: NativeIpadWorkspaceAccount? = nil,
                         userInfo: NativeMdcControlPlane.Response? = nil) async throws -> Fixture {
        let issuer = URL(string: "https://id.example.test/")!
        let origin = URL(string: "https://mdc.example.test")!
        let redirect = URL(string: "com.multidevicecontext.ipad://id.example.test/ios/com.multidevicecontext.ipad/callback")!
        let subject = "google-oauth2|synthetic"
        let id = "11111111-1111-4111-8111-111111111111"
        let digest = Data(SHA256.hash(data: Data((issuer.absoluteString + "\0" + subject).utf8)))
        let uid = digest.base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "+", with: "-")
        let tokens = NativeVerifiedOidcTokens(identity: .init(issuer: issuer, subject: subject, mdcUID: uid),
            accessToken: "fixture-bearer", refreshToken: "fixture-refresh", expiresAt: .distantFuture, clientID: "ios-fixture")
        let network = IpadFixtureNetwork(failFirstConfig: failFirstConfig, uid: uid, deviceID: id,
                                         interactiveAccount: interactiveAccount, userInfo: userInfo)
        let control = try NativeMdcControlPlane(origin: origin) { try await network.respond($0) }
        let exchange = NativeOidcTokenExchange(transport: { try await network.respond($0) }) { token, expectedIssuer in
            try await network.verifiedClaims(token, issuer: expectedIssuer)
        }
        let store = IpadFixtureStore()
        let scope = try NativeInstallationVault.Scope(origin: origin.absoluteString, issuer: issuer.absoluteString,
            clientID: "ios-fixture", owner: uid, installation: "fixture-installation")
        let recovery = NativeInstallationRecovery(store: store)
        _ = try await recovery.proof(scope: scope, deviceName: "iPad", check: {}) { _, _, _ in
            try InstallationProof.enrolled(from: network.enrollment, expectedPlatform: "ios")
        }
        let vault = try NativeOidcResumeVault(origin: origin.absoluteString, issuer: issuer.absoluteString,
            clientID: "ios-fixture", installation: "fixture-installation", store: store)
        try vault.saveVerified(tokens, deviceID: id)
        let sdk = IpadFixtureSDK(grant: .init(uid: uid, mdcDeviceId: id))
        let firebase = NativeFirebaseSession(driver: sdk)
        let data = NativeFirebaseDataSession(session: firebase, driver: sdk)
        let activation = NativeInstallationActivation(control: control, recovery: recovery, firebase: firebase)
        let clock = IpadFixtureClock()
        let writer = writesEnabled ? NativeFirebaseWriteSession(session: firebase, driver: sdk,
            apiOrigin: origin.absoluteString, receipts: IpadFixtureReceipts()) { installation, bearer in
                try await control.revalidate(installation: installation, firebaseBearer: bearer)
            } : nil
        let coordinator = NativeIpadSessionCoordinator(control: control, exchanger: exchange, activation: activation,
            resumeVault: vault, expectedDomain: "id.example.test", expectedClientID: "ios-fixture",
            expectedAudience: origin.absoluteString + "/api", expectedRedirect: redirect, installationID: "fixture-installation",
            firebase: firebase, data: data, writeDriver: nil, attachmentDownloader: attachmentDownloader, liveDriver: liveEnabled ? sdk : nil,
            fixtureWriter: writer, liveInvalidation: .init(heartbeat: .milliseconds(50), freshness: .seconds(2), debounce: .milliseconds(5)),
            workspaceEnabled: workspaceEnabled, now: { clock.now })
        return .init(coordinator: coordinator, sdk: sdk, vault: vault, network: network, clock: clock)
    }

    private struct Fixture {
        let coordinator: NativeIpadSessionCoordinator
        let sdk: IpadFixtureSDK
        let vault: NativeOidcResumeVault
        let network: IpadFixtureNetwork
        let clock: IpadFixtureClock
    }
}

@MainActor private final class IpadFixtureClock { var now = Date() }

private actor IpadFixtureNetwork {
    let failFirstConfig: Bool
    nonisolated let enrollment: Data
    let exchanged: Data
    let device: Data
    let interactiveAccount: NativeIpadWorkspaceAccount?
    let userInfo: NativeMdcControlPlane.Response
    var nonce: String?
    var configCount = 0
    var refreshCount = 0
    var enrollCount = 0
    var denied = false
    var versionChanged = false
    var deviceVerified = false
    var userInfoRequests = 0

    init(failFirstConfig: Bool, uid: String, deviceID: String, interactiveAccount: NativeIpadWorkspaceAccount?,
         userInfo: NativeMdcControlPlane.Response?) {
        self.failFirstConfig = failFirstConfig
        self.interactiveAccount = interactiveAccount
        let json = #"{"sub":"google-oauth2|synthetic","name":"Fixture Person","email":"fixture@example.test","email_verified":true}"#
        self.userInfo = userInfo ?? .init(status: 200, body: Data(json.utf8), mimeType: "application/json")
        let record: [String: Any] = ["id": deviceID, "name": "iPad", "platform": "ios", "mode": "own",
                                     "version": 1, "createdAt": 1, "updatedAt": 1]
        enrollment = try! JSONSerialization.data(withJSONObject: ["device": record, "credential": String(repeating: "A", count: 43)])
        exchanged = try! JSONSerialization.data(withJSONObject: ["uid": uid, "device": record, "customToken": "fixture-custom"])
        device = try! JSONSerialization.data(withJSONObject: record)
    }

    func authorize(_ url: URL) throws -> URL {
        let items = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
        nonce = try XCTUnwrap(items.first { $0.name == "nonce" }?.value)
        let redirect = try XCTUnwrap(items.first { $0.name == "redirect_uri" }?.value)
        let state = try XCTUnwrap(items.first { $0.name == "state" }?.value)
        var callback = try XCTUnwrap(URLComponents(string: redirect))
        callback.queryItems = [.init(name: "state", value: state), .init(name: "code", value: "fixture-code")]
        return try XCTUnwrap(callback.url)
    }

    func verifiedClaims(_ token: String, issuer: URL) throws -> SignatureVerifiedNativeIDToken {
        guard token == "fixture.signed.token", let nonce else {
            XCTFail("Restore must not decode or activate a new ID-token identity")
            throw URLError(.badServerResponse)
        }
        let now = Date().timeIntervalSince1970
        var claims: [String: Any] = [
            "iss": issuer.absoluteString, "aud": "ios-fixture", "nonce": nonce, "sub": "google-oauth2|synthetic",
            "iat": now - 20, "exp": now + 300,
        ]
        if let interactiveAccount {
            claims["name"] = interactiveAccount.name
            if let email = interactiveAccount.email {
                claims["email"] = email
                claims["email_verified"] = true
            }
        }
        return .init(issuer: issuer, algorithm: "RS256", keyID: "test", payload: try JSONSerialization.data(withJSONObject: claims))
    }

    func respond(_ request: URLRequest) throws -> NativeMdcControlPlane.Response {
        switch request.url?.path {
        case "/api/config/ios":
            configCount += 1
            if failFirstConfig && configCount == 1 { return .init(status: 503, body: Data()) }
            return .init(status: 200, body: Data(#"{"auth0":{"domain":"id.example.test","audience":"https://mdc.example.test/api","clientId":"ios-fixture","connection":"google-oauth2"},"redirectUri":"com.multidevicecontext.ipad://id.example.test/ios/com.multidevicecontext.ipad/callback"}"#.utf8))
        case "/oauth/token":
            let form = String(decoding: try XCTUnwrap(request.httpBody), as: UTF8.self)
            if form.contains("grant_type=authorization_code") {
                let response = #"{"token_type":"Bearer","access_token":"fixture-bearer","refresh_token":"fixture-refresh","id_token":"fixture.signed.token","expires_in":300}"#
                return .init(status: 200, body: Data(response.utf8))
            }
            let expectedRefresh = refreshCount == 0 ? "fixture-refresh" : "fixture-new-refresh-\(refreshCount)"
            XCTAssertTrue(form.split(separator: "&").contains { $0 == "refresh_token=" + expectedRefresh })
            refreshCount += 1
            return .init(status: 200, body: try JSONSerialization.data(withJSONObject: [
                "token_type": "Bearer", "access_token": "fixture-new-bearer",
                "refresh_token": "fixture-new-refresh-\(refreshCount)", "expires_in": 300,
                "id_token": "unverified.refresh.token",
            ]))
        case "/userinfo":
            userInfoRequests += 1
            XCTAssertTrue(deviceVerified)
            XCTAssertEqual(request.url?.absoluteString, "https://id.example.test/userinfo")
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-new-bearer")
            XCTAssertFalse(request.httpShouldHandleCookies)
            XCTAssertNil(request.httpBody)
            return userInfo
        case "/api/session": return .init(status: 200, body: exchanged)
        case "/api/device":
            if denied { return .init(status: 403, body: Data()) }
            deviceVerified = true
            if versionChanged, var payload = try JSONSerialization.jsonObject(with: device) as? [String: Any] {
                payload["version"] = 2
                return .init(status: 200, body: try JSONSerialization.data(withJSONObject: payload))
            }
            return .init(status: 200, body: device)
        case "/api/devices/enroll":
            enrollCount += 1
            XCTFail("Unexpected enrollment in automatic restore")
            return .init(status: 403, body: Data())
        default: throw URLError(.unsupportedURL)
        }
    }

    func revokeAccess() { denied = true }
    func advancePolicyVersion() { versionChanged = true }

    func stats() -> (config: Int, refresh: Int, enroll: Int) { (configCount, refreshCount, enrollCount) }
}

@MainActor private final class IpadFixtureStore: NativeInstallationRecordStore, NativeOidcRecordStore {
    private var data: [String: Data] = [:]
    func read(_ scope: NativeInstallationVault.Scope) throws -> Data? { data[scope.key] }
    func addIfAbsent(_ data: Data, to scope: NativeInstallationVault.Scope) throws -> Bool {
        guard self.data[scope.key] == nil else { return false }
        self.data[scope.key] = data
        return true
    }
    func write(_ data: Data, to scope: NativeInstallationVault.Scope) throws { self.data[scope.key] = data }
    func remove(_ scope: NativeInstallationVault.Scope) throws { self.data.removeValue(forKey: scope.key) }
}

@MainActor private final class IpadFixtureSDK: NativeFirebaseAuthDriver, NativeFirebaseDataDriver, NativeFirebaseWriteDriver, NativeIpadLiveDriver {
    var grant: FirebaseVerifiedGrant
    var readWillReturn: (() -> Void)?
    var writeObservations = 0
    var liveParentAllowed = true
    var liveValidatedParents: [NativeIpadLiveView] = []
    var liveObservedViews: [NativeIpadLiveView] = []
    var liveCancels = 0
    var liveEmit: (@MainActor @Sendable (NativeIpadLiveSignal) -> Void)?
    var visibleItems: [NativeFirebaseItem] = []
    var itemsWillReturn: (() -> Void)?
    var itemsBarrier: (@MainActor () async -> Void)?
    init(grant: FirebaseVerifiedGrant) { self.grant = grant }
    func signIn(customToken: String) async throws -> String { grant.uid }
    func signedGrant(forcingRefresh: Bool) async throws -> FirebaseVerifiedGrant { grant }
    func authorizationBearer(matching grant: FirebaseVerifiedGrant) async throws -> String { "fixture-firebase-bearer" }
    func signOut() throws {}
    func readContexts(scope: NativeFirebaseScope) async throws -> NativeFirebaseRead<NativeFirebaseContext> {
        readWillReturn?()
        return .init(records: [.init(id: "22222222-2222-4222-8222-222222222222", title: "Test-only context",
                                     originDeviceID: grant.mdcDeviceId, createdAt: 1, updatedAt: 2)])
    }
    func readContext(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseContext> {
        .init(records: [.init(id: contextID, title: "Test-only context", originDeviceID: grant.mdcDeviceId, createdAt: 1, updatedAt: 2)])
    }
    func readItems(scope: NativeFirebaseScope, contextID: String) async throws -> NativeFirebaseRead<NativeFirebaseItem> {
        let records = visibleItems
        itemsWillReturn?()
        if let itemsBarrier { await itemsBarrier() }
        return .init(records: records)
    }
    func validateParent(scope: NativeIpadLiveScope, view: NativeIpadLiveView) async throws {
        try scope.requireCurrent()
        liveValidatedParents.append(view)
        guard liveParentAllowed else { throw NativeFirebaseDataSession.Failure.invalidScope }
    }

    func listen(scope: NativeIpadLiveScope, view: NativeIpadLiveView,
                emit: @escaping @MainActor @Sendable (NativeIpadLiveSignal) -> Void) async throws -> NativeIpadLiveRegistration {
        try scope.requireCurrent()
        liveObservedViews.append(view)
        liveEmit = emit
        return NativeIpadLiveRegistration { [weak self] in self?.liveCancels += 1 }
    }

    func observe(_ request: NativeFirebasePreparedWrite) async throws -> NativeFirebaseWriteObservation {
        writeObservations += 1
        throw NativeFirebaseWriteSession.Failure.denied
    }
    func commit(_ request: NativeFirebasePreparedWrite) async throws {
        XCTFail("Fixture must never mutate")
        throw NativeFirebaseWriteSession.Failure.denied
    }

}

@MainActor private final class IpadFixtureReceipts: NativeFirebaseWriteReceiptStorage {
    private var values: [String: NativeFirebaseWriteReceipt] = [:]
    func receipt(for key: String) throws -> NativeFirebaseWriteReceipt? { values[key] }
    func reserve(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws -> Bool {
        guard values[key] == nil else { return false }
        values[key] = receipt
        return true
    }
    func clear(_ receipt: NativeFirebaseWriteReceipt, for key: String) throws { values.removeValue(forKey: key) }
}

@MainActor private final class IpadFixtureReadBarrier {
    private var suspended: CheckedContinuation<Void, Never>?
    private var awaiting: CheckedContinuation<Void, Never>?
    func enter() async {
        await withCheckedContinuation { continuation in
            suspended = continuation
            awaiting?.resume()
            awaiting = nil
        }
    }
    func awaitEntered() async {
        if suspended != nil { return }
        await withCheckedContinuation { awaiting = $0 }
    }
    func release() {
        suspended?.resume()
        suspended = nil
    }
}
