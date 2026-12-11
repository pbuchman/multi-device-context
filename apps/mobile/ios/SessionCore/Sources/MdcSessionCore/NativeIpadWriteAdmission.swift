import CoreFoundation
import Foundation

/// The signed bundle opts in separately. A renderer request, public endpoint,
/// development environment variable or an active scene cannot enable writes.
public enum NativeIpadWriteAdmission {
    public static func bundleOptIn(_ setting: Any?) -> Bool {
        guard let value = setting as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return false }
        return value.boolValue
    }

    public static func permits(bundleOptIn: Bool, foregroundActive: Bool) -> Bool {
        bundleOptIn && foregroundActive
    }
}
