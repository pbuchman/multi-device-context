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

    func testNativeWorkspaceSessionNegotiationPreservesLegacyRequestAndVerifiesApproval() async throws {
        let proof = try InstallationProof.enrolled(from: enrollment(), expectedPlatform: "ios")
        let device = try XCTUnwrap((try JSONSerialization.jsonObject(with: enrollment()) as? [String: Any])?["device"])
        for workspace in [false, true] {
            var fields: [String: Any] = ["device": device, "uid": "fixture-owner", "customToken": "fixture-custom"]
            if workspace { fields["workspace"] = true }
            let response = try JSONSerialization.data(withJSONObject: fields)
            let api = try NativeMdcControlPlane(origin: origin) { request in
                XCTAssertEqual(request.url?.path, "/api/session")
                XCTAssertEqual(request.value(forHTTPHeaderField: "x-mdc-ios-workspace"), workspace ? "1" : nil)
                let body = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: String]
                XCTAssertEqual(body, ["deviceId": proof.deviceId, "credential": proof.credential])
                return .init(status: 200, body: response)
            }
            let result = try await api.exchange(owner: "fixture-owner", proof: proof, bearer: "fixture-bearer", workspace: workspace)
            XCTAssertEqual(result.workspace, workspace ? true : nil)
        }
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

    func testNegotiatedEnrollmentUsesFixedRequestAndAcceptsOnlyBodyFreshness() async throws {
        let response = try stagedEnrollmentJSON(fresh: true)
        let api = try fixture { [self] request, limit in
            XCTAssertEqual(request.url?.absoluteString, "https://mdc.example.test/api/devices/enroll")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-mdc-ios-write-protocol"), "3")
            assertNativeRequest(request)
            XCTAssertEqual(limit, 4096)
            let fields = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: String]
            XCTAssertEqual(fields, ["platform":"ios","operationId":issuance,"name":"Fixture"])
            return .init(status: 201, body: response, mimeType: "application/json", noStore: true)
        }
        let result = try await enrollStaged(api)
        XCTAssertEqual(result.proof.deviceId, deviceId)
        XCTAssertEqual(result.freshWriteEvidence?.deviceID, deviceId)
    }

    func testNegotiatedReplayAndExactLegacyResponseCannotSeed() async throws {
        for body in [try stagedEnrollmentJSON(fresh: false), try enrollment()] {
            let api = try fixture { _, _ in
                .init(status: 201, body: body, mimeType: "application/json", noStore: true)
            }
            let result = try await enrollStaged(api)
            XCTAssertEqual(result.proof.deviceId, deviceId)
            XCTAssertNil(result.freshWriteEvidence)
        }
        let unexpectedFresh = try stagedEnrollmentJSON(fresh: true)
        let recovery = try fixture { request, _ in
            XCTAssertNil(request.value(forHTTPHeaderField: "x-mdc-ios-write-protocol"))
            return .init(status: 201, body: unexpectedFresh, mimeType: "application/json", noStore: true)
        }
        let result = try await enrollStaged(recovery, recovery: true)
        XCTAssertNil(result.freshWriteEvidence)
    }

    func testStagedEnrollmentFailsClosedOnMissingDuplicateOrExtraJSONAndWrongGrant() async throws {
        let canonical = try String(decoding: stagedEnrollmentJSON(fresh: true), as: UTF8.self)
        let cases = [
            canonical.replacingOccurrences(of: #""freshEnrollment":true,"#, with: ""),
            canonical.replacingOccurrences(of: #""freshEnrollment":true"#,
                                           with: #""freshEnrollment":false,"fresh\u0045nrollment":true"#),
            canonical.replacingOccurrences(of: #""freshEnrollment":true"#, with: #""freshEnrollment":1"#),
            canonical.replacingOccurrences(of: #""protocolVersion":3"#, with: #""protocolVersion":2"#),
            canonical.replacingOccurrences(of: #""mode":"own""#, with: #""mode":"own","unexpected":true"#),
            canonical.replacingOccurrences(of: #""mode":"own""#, with: #""mode":"all""#),
            canonical.replacingOccurrences(of: #""version":1"#, with: #""version":2"#),
            canonical.replacingOccurrences(of: #""protocolVersion":3"#, with: #""protocolVersion":3,"extra":false"#),
        ]
        for body in cases {
            XCTAssertNotEqual(body,canonical)
            let api = try fixture { _, _ in
                .init(status: 201, body: Data(body.utf8), mimeType: "application/json", noStore: true)
            }
            await reject(.invalidResponse) { _ = try await self.enrollStaged(api) }
        }
    }

    func testTypedAdmissionAndStatusUseSeparateFixedRequestsAndNeverEchoProof() async throws {
        let (scope, vault) = try scopes()
        let proof = try InstallationProof.restored(deviceID: deviceId, credential: issuance)
        let admissionID = "22222222-2222-4222-8222-222222222222"
        let api = try fixture { [self] request, limit in
            assertNativeRequest(request)
            XCTAssertNil(request.value(forHTTPHeaderField: "x-mdc-ios-write-protocol"))
            XCTAssertEqual(limit,256)
            let fields = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String:String]
            switch request.url?.path {
            case "/api/device/ios-write-admission":
                XCTAssertEqual(fields,["deviceId":deviceId,"credential":issuance,"operationId":issuance])
                return slotReply(200,#"{"protocolVersion":1,"admissionId":"\#(admissionID)"}"#)
            case "/api/device/ios-write-status":
                XCTAssertEqual(fields,["deviceId":deviceId,"credential":issuance,"admissionId":admissionID])
                return slotReply(200,#"{"protocolVersion":1,"grantVersion":1}"#)
            default: throw NativeMdcControlPlane.Failure.invalidRequest
            }
        }
        let request = NativeIpadFirstWriteEnablement.Request(scope: scope, operationID: issuance, proof: proof, exchange: UUID())
        let ack = try await api.stagedWriteAdmission(request, tokens: tokens(), vaultScope: vault, authorize: {})
        XCTAssertEqual(ack.exchange,request.exchange)
        let status = try await api.stagedWriteStatus(scope: scope, proof: proof, admissionID: admissionID,
                                                     tokens: tokens(), vaultScope: vault, authorize: {})
        XCTAssertEqual(status.grantVersion,1)
    }

    func testStatusAndAdmissionFailClosedOnAmbiguousBodyOrHTTPFailure() async throws {
        let (scope,vault) = try scopes()
        let proof = try InstallationProof.restored(deviceID: deviceId, credential: issuance)
        let admissionID = "22222222-2222-4222-8222-222222222222"
        let statusCases: [(NativeMdcControlPlane.Response,NativeMdcControlPlane.Failure)] = [
            (slotReply(200,#"{"protocolVersion":1,"grantVersion":1,"grant\u0056ersion":1}"#),.invalidResponse),
            (slotReply(200,#"{"protocolVersion":1,"grantVersion":true}"#),.invalidResponse),
            (slotReply(200,#"{"protocolVersion":1,"grantVersion":2}"#),.invalidResponse),
            (slotReply(200,#"{"protocolVersion":1,"grantVersion":1,"another":1}"#),.invalidResponse),
            (slotReply(200,String(repeating:"x",count:257)),.invalidResponse),
            (.init(status: 200,body: Data(#"{"protocolVersion":1,"grantVersion":1}"#.utf8),mimeType:"text/plain",noStore:true),.invalidResponse),
            (.init(status: 200,body: Data(#"{"protocolVersion":1,"grantVersion":1}"#.utf8),mimeType:"application/json"),.invalidResponse),
            (slotReply(302,""),.invalidResponse),
            (slotReply(404,""),.unavailable),
            (slotReply(403,""),.denied),
            (slotReply(409,""),.unavailable),
            (slotReply(503,""),.retryLater),
        ]
        for (response,failure) in statusCases {
            let api = try fixture { _, _ in response }
            await reject(failure) {
                _ = try await api.stagedWriteStatus(scope: scope, proof: proof, admissionID: admissionID,
                    tokens: self.tokens(), vaultScope: vault, authorize: {})
            }
        }
        for body in [
            #"{"protocolVersion":1,"admissionId":"\#(admissionID)","admissionId":"\#(admissionID)"}"#,
            #"{"protocolVersion":1,"admissionId":"\#(admissionID)","entry":"extra"}"#,
            #"{"protocolVersion":1,"admissionId":"not-a-uuid"}"#,
        ] {
            let api = try fixture { [self] _, _ in self.slotReply(200,body) }
            let request = NativeIpadFirstWriteEnablement.Request(scope: scope, operationID: issuance, proof: proof, exchange: UUID())
            await reject(.invalidResponse) {
                _ = try await api.stagedWriteAdmission(request,tokens:self.tokens(),vaultScope:vault,authorize:{})
            }
        }
    }

    func testDisallowedScopeCredentialsAndStaleDispatchNeverReachTransport() async throws {
        let (scope,vault) = try scopes()
        let proof = try InstallationProof.restored(deviceID: deviceId, credential: issuance)
        let api = try fixture { _, _ in
            XCTFail("invalid input should not dispatch")
            throw NativeMdcControlPlane.Failure.invalidResponse
        }
        let allow: NativeMdcControlPlane.DispatchAuthorization = {}
        let deny: NativeMdcControlPlane.DispatchAuthorization = { throw NativeMdcControlPlane.Failure.denied }
        let cases: [(String,NativeVerifiedOidcTokens,NativeMdcControlPlane.DispatchAuthorization)] = [
            ("../device",tokens(),allow), (deviceId,tokens(owner:"other"),allow),
            (deviceId,tokens(expiresAt:.distantPast),allow), (deviceId,tokens(clientID:"web"),allow),
            (deviceId,tokens(),deny),
        ]
        for (admissionID, auth, authorize) in cases {
            await reject(admissionID == "../device" ? .invalidRequest : .denied) {
                _ = try await api.stagedWriteStatus(scope:scope,proof:proof,admissionID:admissionID,
                    tokens:auth,vaultScope:vault,authorize:authorize)
            }
        }
        let bad = NativeIpadFirstWriteEnablement.Request(scope:scope,operationID:String(repeating:"a",count:43),
                                                         proof:proof,exchange:UUID())
        await reject(.invalidRequest) {
            _ = try await api.stagedWriteAdmission(bad,tokens:self.tokens(),vaultScope:vault,authorize:{})
        }
    }

    func testFreshEnrollmentResponseAfterNativeGateChangesIsDiscarded() async throws {
        let response = try stagedEnrollmentJSON(fresh:true)
        let gate = TestDispatchGate()
        let api = try fixture { _, _ in
            gate.enabled = false
            return .init(status:201,body:response,mimeType:"application/json",noStore:true)
        }
        let vault = try scopes().1
        await reject(.denied) {
            _ = try await api.stagedEnrollment(name:"Fixture",operationID:self.issuance,tokens:self.tokens(),
                vaultScope:vault,recovery:false,authorize:{
                    if !gate.enabled { throw NativeMdcControlPlane.Failure.denied }
                })
        }
    }

    private func fixture(_ handler: @escaping @MainActor @Sendable (URLRequest, Int) async throws -> NativeMdcControlPlane.Response) throws -> NativeMdcControlPlane {
        try .init(origin: origin, transport: { _ in
            XCTFail("must not fall back to ordinary transport")
            throw NativeMdcControlPlane.Failure.invalidRequest
        }, stagedTransport: { request, limit, authorize in
            try authorize()
            return try await handler(request,limit)
        })
    }

    private func enrollStaged(_ api: NativeMdcControlPlane, recovery: Bool = false) async throws -> NativeMdcControlPlane.StagedEnrollment {
        try await api.stagedEnrollment(name: "Fixture", operationID: issuance, tokens: tokens(),
                                        vaultScope: scopes().1, recovery: recovery, authorize: {})
    }

    private func assertNativeRequest(_ request: URLRequest) {
        XCTAssertFalse(request.httpShouldHandleCookies)
        XCTAssertNil(request.value(forHTTPHeaderField:"Origin"))
        XCTAssertNil(request.value(forHTTPHeaderField:"Cookie"))
        XCTAssertEqual(request.value(forHTTPHeaderField:"Authorization"),"Bearer fixture-bearer")
        XCTAssertEqual(request.value(forHTTPHeaderField:"Cache-Control"),"no-store")
    }

    private func reject(_ result: NativeMdcControlPlane.Failure, _ perform: @MainActor () async throws -> Void,
                        line: UInt = #line) async {
        do { try await perform(); XCTFail("request passed",line:line) }
        catch { XCTAssertEqual(error as? NativeMdcControlPlane.Failure,result,line:line) }
    }

    private func slotReply(_ status: Int, _ body: String) -> NativeMdcControlPlane.Response {
        .init(status:status,body:Data(body.utf8),mimeType:"application/json",noStore:true)
    }

    private func scopes() throws -> (NativeIpadFirstWriteEnablement.Scope,NativeInstallationVault.Scope) {
        (try .init(origin:origin.absoluteString,owner:"fixture-owner",installationID:deviceId),
         try .init(origin:origin.absoluteString,issuer:"https://issuer.example.test/", clientID:"ios",
                   owner:"fixture-owner",installation:"fixture"))
    }

    private func tokens(owner: String = "fixture-owner", expiresAt: Date = .distantFuture,
                        clientID: String = "ios") -> NativeVerifiedOidcTokens {
        .init(identity:.init(issuer:URL(string:"https://issuer.example.test/")!,subject:"google-oauth2|synthetic",mdcUID:owner),
              accessToken:"fixture-bearer",refreshToken:"fixture-refresh",expiresAt:expiresAt,clientID:clientID)
    }

    private func stagedEnrollmentJSON(fresh: Bool) throws -> Data {
        var body = try XCTUnwrap(JSONSerialization.jsonObject(with: enrollment()) as? [String:Any])
        body["protocolVersion"] = 3
        body["freshEnrollment"] = fresh
        return try JSONSerialization.data(withJSONObject: body,options:[.sortedKeys])
    }

    private func enrollment() throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "credential": issuance,
            "device": ["id": deviceId, "name": "Fixture", "platform": "ios", "mode": "own",
                       "version": 1, "createdAt": 1, "updatedAt": 1],
        ])
    }
}

@MainActor
private final class TestDispatchGate {
    var enabled = true
}
