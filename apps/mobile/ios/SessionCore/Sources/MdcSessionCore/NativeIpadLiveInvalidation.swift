import Foundation

public enum NativeIpadLiveView: Equatable, Sendable {
    case contexts
    case items(contextID: String)
}

/// No SDK records, credentials, paths or query parameters cross this boundary.
public enum NativeIpadLiveSignal: Sendable {
    case snapshot(fromCache: Bool, hasPendingWrites: Bool)
    case unavailable
}

public enum NativeIpadLiveEvent: String, Equatable, Sendable {
    case changed, idle, unavailable
}

@MainActor
public final class NativeIpadLiveRegistration {
    private var cancelAction: (@MainActor @Sendable () -> Void)?
    public init(cancel: @escaping @MainActor @Sendable () -> Void) { cancelAction = cancel }
    public func cancel() {
        let action = cancelAction
        cancelAction = nil
        action?()
    }

    deinit {
        if let action = cancelAction { Task { @MainActor in action() } }
    }
}

public struct NativeIpadLiveScope: Sendable {
    public let uid: String
    public let deviceID: String
    public let mode: InstallationDevice.Mode
    private let authorize: @MainActor @Sendable () throws -> Void

    init(grant: FirebaseVerifiedGrant, mode: InstallationDevice.Mode,
         authorize: @escaping @MainActor @Sendable () throws -> Void) {
        uid = grant.uid
        deviceID = grant.mdcDeviceId
        self.mode = mode
        self.authorize = authorize
    }

    @MainActor public func requireCurrent() throws { try authorize() }
}

@MainActor
public protocol NativeIpadLiveDriver: AnyObject {
    func validateParent(scope: NativeIpadLiveScope, view: NativeIpadLiveView) async throws
    func listen(scope: NativeIpadLiveScope, view: NativeIpadLiveView,
                emit: @escaping @MainActor @Sendable (NativeIpadLiveSignal) -> Void) async throws -> NativeIpadLiveRegistration
}

@MainActor
final class NativeIpadLiveInvalidation {
    enum Failure: Error, Equatable { case unavailable, busy }
    private enum Wake { case changed, heartbeat, unavailable }

    private struct Waiter {
        let reply: CheckedContinuation<Wake, Never>
        let heartbeat: Task<Void, Never>
        var debounce: Task<Void, Never>?
    }

    @MainActor private final class Lease {
        let id = UUID()
        let isCurrent: @MainActor () -> Bool
        let mayPublishChanges: @MainActor () -> Bool
        let authorize: @MainActor () async throws -> Void
        let onInvalidated: @MainActor () -> Void
        var validating: Task<Void, any Error>?
        var registration: NativeIpadLiveRegistration?
        var expiresAt: ContinuousClock.Instant?
        var expire: Task<Void, Never>?
        var waiter: Waiter?
        var waiting = false
        var dirty = false
        var sawAuthoritative = false

        init(isCurrent: @escaping @MainActor () -> Bool, mayPublishChanges: @escaping @MainActor () -> Bool,
             authorize: @escaping @MainActor () async throws -> Void,
             onInvalidated: @escaping @MainActor () -> Void) {
            self.isCurrent = isCurrent
            self.mayPublishChanges = mayPublishChanges
            self.authorize = authorize
            self.onInvalidated = onInvalidated
        }
    }

    private let clock = ContinuousClock()
    private let heartbeat: Duration
    private let freshness: Duration
    private let debounce: Duration
    private var active: Lease?

    init(heartbeat: Duration = .seconds(8), freshness: Duration = .seconds(12), debounce: Duration = .milliseconds(150)) {
        precondition(heartbeat > .zero && freshness > heartbeat && debounce > .zero && debounce < heartbeat)
        self.heartbeat = heartbeat
        self.freshness = freshness
        self.debounce = debounce
    }

    func start(
        isCurrent: @escaping @MainActor () -> Bool,
        mayPublishChanges: @escaping @MainActor () -> Bool,
        authorize: @escaping @MainActor () async throws -> Void,
        onInvalidated: @escaping @MainActor () -> Void = {},
        register: @MainActor (@escaping @MainActor @Sendable (NativeIpadLiveSignal) -> Void) async throws -> NativeIpadLiveRegistration
    ) async throws -> UUID {
        try Task.checkCancellation()
        guard isCurrent() else { throw Failure.unavailable }
        stopAll()
        let lease = Lease(isCurrent: isCurrent, mayPublishChanges: mayPublishChanges, authorize: authorize, onInvalidated: onInvalidated)
        active = lease  // Reserve before any suspension.
        do {
            try await validate(lease)
            try Task.checkCancellation()
            guard active === lease, isCurrent() else { throw Failure.unavailable }
            let registration = try await register { [weak self, weak lease] event in
                guard let self, let lease, self.active === lease else { return }
                self.receive(event, lease: lease)
            }
            guard !Task.isCancelled, active === lease, isCurrent() else {
                registration.cancel()
                throw Failure.unavailable
            }
            lease.registration = registration
            renew(lease)
            return lease.id
        } catch {
            stop(lease.id)
            throw error
        }
    }

    func next(_ id: UUID) async throws -> NativeIpadLiveEvent {
        guard let lease = active, lease.id == id else { return .unavailable }
        guard !lease.waiting else { throw Failure.busy }
        guard canDeliver(id), !Task.isCancelled else { invalidate(lease); return .unavailable }
        lease.waiting = true
        defer { lease.waiting = false }
        let wake = await withTaskCancellationHandler {
            await withCheckedContinuation { reply in
                guard active === lease, !Task.isCancelled else { reply.resume(returning: Wake.unavailable); return }
                let timer = Task { @MainActor [weak self, weak lease] in
                    guard let self else { return }
                    do { try await self.clock.sleep(for: self.heartbeat) }
                    catch { return }
                    guard let lease, self.active === lease else { return }
                    self.wake(lease, with: .heartbeat)
                }
                lease.waiter = Waiter(reply: reply, heartbeat: timer)
                scheduleChange(lease)
            }
        } onCancel: { [weak self] in
            Task { @MainActor [weak self] in self?.stop(id) }
        }
        guard wake != .unavailable, canDeliver(id), lease.sawAuthoritative, !Task.isCancelled else {
            invalidate(lease)
            return .unavailable
        }
        do {
            try await validate(lease)
            guard canDeliver(id), !Task.isCancelled else { invalidate(lease); return .unavailable }
            renew(lease)
            if wake == .changed {
                if lease.mayPublishChanges() { return .changed }
                lease.dirty = true
            }
            return .idle
        } catch {
            invalidate(lease)
            return .unavailable
        }
    }

    private func validate(_ lease: Lease) async throws {
        let work = Task { @MainActor in try await lease.authorize() }
        lease.validating = work
        defer { lease.validating = nil }
        try await withTaskCancellationHandler { try await work.value } onCancel: { work.cancel() }
    }

    func canDeliver(_ id: UUID) -> Bool {
        guard let lease = active, lease.id == id, lease.registration != nil,
              let expiry = lease.expiresAt, clock.now < expiry else { return false }
        return lease.isCurrent()
    }

    func deferChange(_ id: UUID) {
        if let lease = active, lease.id == id { lease.dirty = true }
    }

    func stop(_ id: UUID) {
        if active?.id == id { stopAll() }
    }

    func stopAll() {
        guard let lease = active else { return }
        active = nil
        lease.registration?.cancel()
        lease.validating?.cancel()
        lease.expire?.cancel()
        wake(lease, with: .unavailable)
    }

    private func invalidate(_ lease: Lease) {
        guard active === lease else { return }
        stopAll()
        lease.onInvalidated()
    }

    private func receive(_ signal: NativeIpadLiveSignal, lease: Lease) {
        guard lease.isCurrent() else { stop(lease.id); return }
        switch signal {
        case .unavailable: invalidate(lease)
        case let .snapshot(fromCache, hasPendingWrites):
            if fromCache {
                if lease.sawAuthoritative { invalidate(lease) }
                return
            }
            guard !hasPendingWrites else { return }
            lease.sawAuthoritative = true
            lease.dirty = true
            scheduleChange(lease)
        }
    }

    private func scheduleChange(_ lease: Lease) {
        guard lease.dirty, lease.waiter?.debounce == nil, lease.waiter != nil, lease.mayPublishChanges() else { return }
        lease.waiter?.debounce = Task { @MainActor [weak self, weak lease] in
            guard let self else { return }
            do { try await self.clock.sleep(for: self.debounce) }
            catch { return }
            guard let lease, self.active === lease, lease.waiter != nil else { return }
            lease.waiter?.debounce = nil
            guard lease.isCurrent() else { self.stop(lease.id); return }
            guard lease.mayPublishChanges() else { return }  // Retain one dirty bit during Share.
            lease.dirty = false
            self.wake(lease, with: .changed)
        }
    }

    private func wake(_ lease: Lease, with event: Wake) {
        guard let waiter = lease.waiter else { return }
        lease.waiter = nil
        waiter.heartbeat.cancel()
        waiter.debounce?.cancel()
        waiter.reply.resume(returning: event)
    }

    private func renew(_ lease: Lease) {
        let deadline = clock.now.advanced(by: freshness)
        lease.expiresAt = deadline
        lease.expire?.cancel()
        lease.expire = Task { @MainActor [weak self, weak lease] in
            guard let self else { return }
            do { try await self.clock.sleep(until: deadline) }
            catch { return }
            guard let lease, self.active === lease, lease.expiresAt == deadline else { return }
            self.invalidate(lease)
        }
    }
}
