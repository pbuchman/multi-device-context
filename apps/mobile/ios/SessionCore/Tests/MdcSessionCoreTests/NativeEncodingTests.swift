import Foundation
import XCTest
@testable import MdcSessionCore

final class NativeEncodingTests: XCTestCase {
    func testBase64URLUsesOnlyUnpaddedURLAlphabet() {
        let alphabet = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".utf8)
        XCTAssertEqual(Set((UInt8.min...UInt8.max).filter(isBase64URLByte)), alphabet)
        XCTAssertEqual(base64URLEncoded(Data([0xfb, 0xff])), "-_8")
        XCTAssertEqual(base64URLEncoded(Data([0xff])), "_w")
    }

    func testDigestRequiresExactly64LowercaseHexBytes() {
        let valid = String(repeating: "0123456789abcdef", count: 4)
        XCTAssertTrue(isLowercaseSHA256Hex(valid))
        XCTAssertFalse(isLowercaseSHA256Hex(valid.uppercased()))
        XCTAssertFalse(isLowercaseSHA256Hex(String(valid.dropLast())))
        XCTAssertFalse(isLowercaseSHA256Hex(valid + "0"))
        XCTAssertFalse(isLowercaseSHA256Hex(valid.replacingOccurrences(of: "f", with: "g")))
    }
}
