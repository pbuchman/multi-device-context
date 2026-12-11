import Foundation

/// Runs one provider authorization attempt. The browser only returns an
/// authorization code, never a user session. Token exchange is native-only.
@MainActor
public final class NativeAuthorizationCoordinator {
    private var active: UUID?
    public init() {}

    public func grant(
        _ configuration: NativeAuthorizationConfiguration,
        selectAccount: Bool = false,
        browser: @MainActor (URL) async throws -> URL
    ) async throws -> NativeAuthorizationGrant {
        try Task.checkCancellation()
        guard active == nil else { throw NativeAuthorizationError.busy }
        let generation = UUID()
        let flow = NativeAuthorizationFlow()
        active = generation
        defer { if active == generation { active = nil } }
        let attempt = try await flow.begin(configuration, selectAccount: selectAccount)
        try requireActive(generation)
        let callback = try await browser(attempt.url)
        try requireActive(generation)
        let grant = try await flow.receive(callback, for: attempt)
        try requireActive(generation)
        return grant
    }

    /// The caller also cancels the interactive system-browser presenter.
    public func invalidate() { active = nil }

    private func requireActive(_ generation: UUID) throws {
        try Task.checkCancellation()
        guard active == generation else { throw CancellationError() }
    }
}
