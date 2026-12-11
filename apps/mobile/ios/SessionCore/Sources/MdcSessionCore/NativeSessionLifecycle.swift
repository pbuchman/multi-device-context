import Foundation

/// A UI-actor fence for asynchronous native auth/refresh completions. Call
/// check after suspension, and complete only after backend and Firebase checks.
@MainActor
public final class NativeSessionLifecycle {
    public enum State: String, CaseIterable, Sendable { case signedOut, working, ready }
    public enum Failure: Error, Equatable { case busy, stale }
    public struct Attempt: Equatable, Sendable {
        fileprivate let id = UUID()
    }

    private var active: Attempt?
    public private(set) var state: State = .signedOut
    public init() {}

    public func begin() throws -> Attempt {
        try Task.checkCancellation()
        guard active == nil else { throw Failure.busy }
        let attempt = Attempt()
        active = attempt
        state = .working
        return attempt
    }

    public func check(_ attempt: Attempt) throws {
        try Task.checkCancellation()
        guard active == attempt else { throw Failure.stale }
    }

    /// Keep the last freshness check and secure write on one actor turn.
    public func complete(_ attempt: Attempt, persist: () throws -> Void) throws {
        do {
            try check(attempt)
            try persist()
            try check(attempt)
            active = nil
            state = .ready
        } catch {
            if active == attempt { invalidate() }
            throw error
        }
    }

    public func cancel(_ attempt: Attempt) {
        if active == attempt { invalidate() }
    }

    public func invalidate() {
        active = nil
        state = .signedOut
    }
}
