import Foundation
import XCTest
@testable import MdcSessionCore

@MainActor
final class NativeMdcControlPlaneTests: XCTestCase {
    let origin = URL(string: "https://mdc.example.test")!
    let deviceId = "11111111-1111-4111-8111-111111111111"
    let issuance = String(repeating: "A", count: 43)

    func testNativeEnrollmentUsesOnlyPinnedEndpointAndNativeBody() async throws {
        let response = try enrollment()
        let api = try NativeMdcControlPlane(origin: origin) { [self] request in
            XCTAssertEqual(request.url?.absoluteString, "https://mdc.example.test/api/devices/enroll")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertFalse(request.httpShouldHandleCookies)
            XCTAssertNil(request.value(forHTTPHeaderField: "Origin"))
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-bearer")
            let body = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: String]
            XCTAssertEqual(body, ["platform": "ios", "operationId": issuance, "name": "Fixture"])
            return .init(status: 201, body: response)
        }
        let proof = try await api.enroll(name: "Fixture", operationID: issuance, bearer: "fixture-bearer", recovery: false)
        XCTAssertEqual(proof.deviceId, deviceId)
    }

    func testForbiddenExistingProofDoesNotEnrollAndRejectsCredentialBearingOrigin() async throws {
        let proof = try InstallationProof.enrolled(from: enrollment(), expectedPlatform: "ios")
        let api = try NativeMdcControlPlane(origin: origin) { request in
            XCTAssertEqual(request.url?.path, "/api/session")
            return .init(status: 403, body: Data())
        }
        do {
            _ = try await api.exchange(owner: "fixture-owner", proof: proof, bearer: "fixture-bearer")
            XCTFail("Forbidden proof unexpectedly passed")
        } catch { XCTAssertEqual(error as? NativeMdcControlPlane.Failure, .denied) }
        XCTAssertThrowsError(try NativeMdcControlPlane(origin: URL(string: "https://mdc.example.test@imposter.example.test")!))
    }

    func testMissingProofResponseAfterExplicitProofCannotTriggerEnrollment() async throws {
        let proof = try InstallationProof.enrolled(from: enrollment(), expectedPlatform: "ios")
        let api = try NativeMdcControlPlane(origin: origin) { request in
            XCTAssertEqual(request.url?.path, "/api/session")
            return .init(status: 428, body: Data())
        }
        do {
            _ = try await api.exchange(owner: "fixture-owner", proof: proof, bearer: "fixture-bearer")
            XCTFail("No-proof response cannot trigger enrollment when a proof was sent")
        } catch { XCTAssertEqual(error as? NativeMdcControlPlane.Failure, .invalidResponse) }
    }

    private func enrollment() throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "credential": issuance,
            "device": ["id": deviceId, "name": "Fixture", "platform": "ios", "mode": "own",
                       "version": 1, "createdAt": 1, "updatedAt": 1],
        ])
    }
}
