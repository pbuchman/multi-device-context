import Foundation
import MdcSessionCore

struct InstallationSessionTests {
    private let id = "11111111-1111-4111-8111-111111111111"
    private let credential = String(repeating: "a", count: 43)
    private let other = "22222222-2222-4222-8222-222222222222"

    func testNativeProofNeverProjectsCredentialBackToWebView() throws {
        let token = "fixture-bearer"
        let proof = try InstallationProof.enrolled(from: enrollment(), expectedPlatform: "ios")
        precondition(proof.deviceId == id)
        precondition(proof.credential == credential)
        let device = try InstallationSessionResult.validate(session(), owner: "fixture-owner", proof: proof)
        let projected = try JSONSerialization.jsonObject(with: JSONEncoder().encode(device)) as! [String: Any]
        precondition(Set(projected.keys) == Set(["uid", "customToken", "device"]))
        precondition(projected["customToken"] as? String == "fixture-firebase")
        let json = String(decoding: try JSONEncoder().encode(device), as: UTF8.self)
        precondition(!json.contains(credential))
        precondition(!json.contains(token))
    }

    func testRejectsWrongOwnerInstallationAndPlatform() throws {
        let proof = try InstallationProof.enrolled(from: enrollment(), expectedPlatform: "ios")
        try expectRejected { _ = try InstallationSessionResult.validate(session(uid: "another-owner"), owner: "fixture-owner", proof: proof) }
        try expectRejected { _ = try InstallationSessionResult.validate(session(deviceId: other), owner: "fixture-owner", proof: proof) }
        try expectRejected { _ = try InstallationSessionResult.validate(session(platform: "android"), owner: "fixture-owner", proof: proof) }
        try expectRejected { _ = try InstallationProof.enrolled(from: enrollment(platform: "browser"), expectedPlatform: "ios") }
    }

    func testRejectsMalformedProofAndAccidentalInitialAllGrant() throws {
        try expectRejected { _ = try InstallationProof.enrolled(from: enrollment(credential: "not-proof"), expectedPlatform: "ios") }
        try expectRejected { _ = try InstallationProof.enrolled(from: enrollment(mode: "all"), expectedPlatform: "ios") }
        let proof = try InstallationProof.enrolled(from: enrollment(), expectedPlatform: "ios")
        _ = try InstallationSessionResult.validate(session(mode: "all"), owner: "fixture-owner", proof: proof)
    }

    private func device(id: String, platform: String, mode: String) -> [String: Any] {
        ["id": id, "name": "Fixture iPad", "platform": platform, "mode": mode, "version": 1,
         "createdAt": 1, "updatedAt": 1]
    }
    private func enrollment(platform: String = "ios", mode: String = "own", credential: String? = nil) -> Data {
        try! JSONSerialization.data(withJSONObject: ["device": device(id: id, platform: platform, mode: mode), "credential": credential ?? self.credential])
    }
    private func session(uid: String = "fixture-owner", deviceId: String? = nil, platform: String = "ios", mode: String = "own") -> Data {
        try! JSONSerialization.data(withJSONObject: ["uid": uid, "customToken": "fixture-firebase", "device": device(id: deviceId ?? id, platform: platform, mode: mode), "credential": credential, "extra": "not-projected"])
    }
}

private func expectRejected(_ work: () throws -> Void) throws {
    do { try work() }
    catch is InstallationSessionError { return }
    preconditionFailure("Expected the fixture response to be rejected")
}

@main
private enum Runner {
    static func main() throws {
        let tests = InstallationSessionTests()
        try tests.testNativeProofNeverProjectsCredentialBackToWebView()
        try tests.testRejectsWrongOwnerInstallationAndPlatform()
        try tests.testRejectsMalformedProofAndAccidentalInitialAllGrant()
        print("Native session-core fixtures passed: projection, wrong owner/id/platform, malformed proof and initial own access.")
    }
}
