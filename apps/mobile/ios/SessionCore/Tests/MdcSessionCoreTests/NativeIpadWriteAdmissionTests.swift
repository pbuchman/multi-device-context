import Foundation
import XCTest
@testable import MdcSessionCore

final class NativeIpadWriteAdmissionTests: XCTestCase {
    func testBundleOptInIsExactBooleanAndIndependentOfForeground() {
        for value: Any? in [nil, false, "true", 1, 0, ["enabled": true]] {
            XCTAssertFalse(NativeIpadWriteAdmission.bundleOptIn(value))
        }
        XCTAssertTrue(NativeIpadWriteAdmission.bundleOptIn(true))
        XCTAssertFalse(NativeIpadWriteAdmission.permits(bundleOptIn: false, foregroundActive: true))
        XCTAssertFalse(NativeIpadWriteAdmission.permits(bundleOptIn: true, foregroundActive: false))
        XCTAssertTrue(NativeIpadWriteAdmission.permits(bundleOptIn: true, foregroundActive: true))
    }
}
