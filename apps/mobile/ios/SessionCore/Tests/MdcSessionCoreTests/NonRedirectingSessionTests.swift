import Foundation
import XCTest
@testable import MdcSessionCore

final class NonRedirectingSessionTests: XCTestCase {
    func testFreshSessionsKeepTheirTimeoutsAndDenyRedirects() throws {
        let session = makeNonRedirectingSession(resourceTimeout: 20)
        let upload = makeNonRedirectingSession(resourceTimeout: 600)
        defer { session.invalidateAndCancel(); upload.invalidateAndCancel() }
        XCTAssertFalse(session === upload)
        XCTAssertEqual(session.configuration.timeoutIntervalForResource, 20)
        XCTAssertEqual(upload.configuration.timeoutIntervalForResource, 600)
        XCTAssertFalse(session.configuration.httpShouldSetCookies)
        XCTAssertNil(session.configuration.httpCookieStorage)
        XCTAssertNil(session.configuration.urlCredentialStorage)
        XCTAssertNil(session.configuration.urlCache)

        let url = URL(string: "https://mdc.example.test")!
        let redirect = URLRequest(url: URL(string: "https://other.example.test")!)
        let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 302, httpVersion: nil, headerFields: nil))
        let delegate = try XCTUnwrap(session.delegate as? URLSessionTaskDelegate)
        let decision = expectation(description: "Reject redirect")
        delegate.urlSession?(session, task: session.dataTask(with: url), willPerformHTTPRedirection: response,
                             newRequest: redirect) { request in
            XCTAssertNil(request)
            decision.fulfill()
        }
        wait(for: [decision], timeout: 1)
    }
}
