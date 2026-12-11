import Foundation
import XCTest
@testable import MdcSessionCore

final class InstallationSessionBoundaryTests: XCTestCase {
    func testNativeSessionCannotBeEncodedForRendererAndSignedGrantMustMatch() throws {
        let device = "11111111-1111-4111-8111-111111111111"
        let record: [String: Any] = ["id": device, "name": "Fixture", "platform": "ios", "mode": "all",
                                     "version": 2, "createdAt": 1, "updatedAt": 2]
        let enrollment = try JSONSerialization.data(withJSONObject: ["device": record, "credential": String(repeating: "A", count: 43)])
        XCTAssertThrowsError(try InstallationProof.enrolled(from: enrollment, expectedPlatform: "ios"))
        let proof = try InstallationProof.recovered(from: enrollment)
        let session = try InstallationSessionResult.validate(
            JSONSerialization.data(withJSONObject: ["device": record, "uid": "fixture-owner", "customToken": "fixture-token"]),
            owner: "fixture-owner", proof: proof
        )
        XCTAssertFalse((session as Any) is any Encodable)
        XCTAssertNoThrow(try session.requireSignedFirebaseGrant(uid: "fixture-owner", mdcDeviceId: device))
        XCTAssertThrowsError(try session.requireSignedFirebaseGrant(uid: "other-owner", mdcDeviceId: device))
        XCTAssertThrowsError(try session.requireSignedFirebaseGrant(uid: "fixture-owner", mdcDeviceId: nil))
    }
}
