import PhotosUI
import QuickLook
import UIKit
import UniformTypeIdentifiers

struct WorkspaceImportSource: Sendable {
    let url: URL
    let name: String
    let type: UTType
    private let temporaryDirectory: URL?

    init(url: URL, name: String, type: UTType, temporaryDirectory: URL? = nil) {
        self.url = url
        self.name = name
        self.type = type
        self.temporaryDirectory = temporaryDirectory
    }

    func removeTemporaryCopy() {
        guard let temporaryDirectory else { return }
        try? FileManager.default.removeItem(at: temporaryDirectory)
    }
}

@MainActor
final class WorkspacePresentation: NSObject, UIDocumentPickerDelegate, PHPickerViewControllerDelegate, QLPreviewControllerDataSource,
                                   QLPreviewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    private weak var root: UIViewController?
    private weak var presented: UIViewController?
    private var resume: CheckedContinuation<URL?, any Error>?
    private var previewURL: URL?
    private var provider: NSItemProvider?
    private var loading: Progress?
    private nonisolated static let temporaryPrefix = "mdc-import-"
    private static var checkedTemporaryDirectory = false

    init(_ root: UIViewController) {
        self.root = root
        super.init()
        Self.removeAbandonedTemporaryCopies()
    }

    private static func removeAbandonedTemporaryCopies() {
        guard !checkedTemporaryDirectory else { return }
        checkedTemporaryDirectory = true
        let manager = FileManager.default
        let keys: [URLResourceKey] = [.isDirectoryKey, .isSymbolicLinkKey]
        let entries = try? manager.contentsOfDirectory(at: manager.temporaryDirectory, includingPropertiesForKeys: keys)
        for entry in entries ?? [] where entry.lastPathComponent.hasPrefix(temporaryPrefix) {
            let suffix = String(entry.lastPathComponent.dropFirst(temporaryPrefix.count))
            guard UUID(uuidString: suffix) != nil, let metadata = try? entry.resourceValues(forKeys: Set(keys)),
                  metadata.isDirectory == true, metadata.isSymbolicLink == false else { continue }
            try? manager.removeItem(at: entry)
        }
    }

    func pick() async throws -> URL? {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: false)
        picker.delegate = self
        return try await show(picker)
    }

    func pickPhoto() async throws -> WorkspaceImportSource? {
        var configuration = PHPickerConfiguration()
        configuration.filter = .images
        configuration.selectionLimit = 1
        configuration.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self
        _ = try await show(picker)
        return try await loadSelection(imageOnly: true)
    }

    func acceptDrop() async throws -> WorkspaceImportSource? {
        let controller = WorkspaceDropTarget { [weak self] controller, provider in
            self?.finishSelection(from: controller, provider: provider)
        }
        controller.modalPresentationStyle = .formSheet
        controller.preferredContentSize = CGSize(width: 520, height: 360)
        _ = try await show(controller)
        return try await loadSelection(imageOnly: false)
    }

    func pasteImage() async throws -> WorkspaceImportSource? {
        // Reading the pasteboard is tied to the renderer's explicit Paste action.
        provider = UIPasteboard.general.itemProviders.first { Self.representation($0, imageOnly: true) != nil }
        return try await loadSelection(imageOnly: true)
    }

    private static func representation(_ provider: NSItemProvider, imageOnly: Bool) -> UTType? {
        provider.registeredTypeIdentifiers.lazy.compactMap(UTType.init).first { type in
            imageOnly ? type.conforms(to: .image) : type.conforms(to: .data)
        }
    }

    private func loadSelection(imageOnly: Bool) async throws -> WorkspaceImportSource? {
        guard let provider, let type = Self.representation(provider, imageOnly: imageOnly) else { return nil }
        self.provider = nil
        let suggestedName = provider.suggestedName
        defer { loading = nil }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (reply: CheckedContinuation<WorkspaceImportSource, any Error>) in
                guard !Task.isCancelled else { reply.resume(throwing: CancellationError()); return }
                loading = provider.loadFileRepresentation(for: type, openInPlace: true) { url, _, error in
                    guard let url else { reply.resume(throwing: error ?? CocoaError(.fileReadUnknown)); return }
                    // The provider can remove this URL as soon as its callback returns.
                    reply.resume(with: Result { try Self.copyProviderFile(url, suggestedName: suggestedName, type: type) })
                }
            }
        } onCancel: { [weak self] in
            Task { @MainActor [weak self] in self?.loading?.cancel() }
        }
    }

    private nonisolated static func copyProviderFile(_ source: URL, suggestedName: String?, type: UTType) throws -> WorkspaceImportSource {
        let accessed = source.startAccessingSecurityScopedResource()
        defer { if accessed { source.stopAccessingSecurityScopedResource() } }
        let maximumBytes = 104_857_600
        let metadata = try source.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard source.isFileURL, metadata.isRegularFile == true, let size = metadata.fileSize,
              (1...maximumBytes).contains(size) else { throw CocoaError(.fileReadTooLarge) }
        let manager = FileManager.default
        var directory = manager.temporaryDirectory.appendingPathComponent("\(temporaryPrefix)\(UUID().uuidString)", isDirectory: true)
        try manager.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        do {
            var backup = URLResourceValues()
            backup.isExcludedFromBackup = true
            try directory.setResourceValues(backup)
            let destination = directory.appendingPathComponent("upload")
            guard manager.createFile(atPath: destination.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
                throw CocoaError(.fileWriteUnknown)
            }
            try (destination as NSURL).setResourceValue(URLFileProtection.complete.rawValue, forKey: .fileProtectionKey)
            guard try destination.resourceValues(forKeys: [.fileProtectionKey]).fileProtection == .complete else {
                throw CocoaError(.fileWriteNoPermission)
            }
            let input = try FileHandle(forReadingFrom: source)
            defer { try? input.close() }
            let output = try FileHandle(forWritingTo: destination)
            defer { try? output.close() }
            var bytes = 0
            while let chunk = try input.read(upToCount: 1_048_576), !chunk.isEmpty {
                bytes += chunk.count
                guard bytes <= maximumBytes else { throw CocoaError(.fileReadTooLarge) }
                try output.write(contentsOf: chunk)
            }
            guard bytes == size else { throw CocoaError(.fileReadCorruptFile) }
            try output.synchronize()
            var name = suggestedName ?? source.lastPathComponent
            if (name as NSString).pathExtension.isEmpty, let suffix = type.preferredFilenameExtension { name += "." + suffix }
            return WorkspaceImportSource(url: destination, name: name, type: type, temporaryDirectory: directory)
        } catch {
            try? manager.removeItem(at: directory)
            throw error
        }
    }

    func export(_ url: URL) async throws {
        let picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
        picker.delegate = self
        guard try await show(picker) != nil else { throw CancellationError() }
    }

    func preview(_ url: URL) async throws {
        previewURL = url
        defer { previewURL = nil }
        let controller = QLPreviewController()
        controller.dataSource = self
        controller.delegate = self
        _ = try await show(controller)
    }

    private func show(_ controller: UIViewController) async throws -> URL? {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (reply: CheckedContinuation<URL?, any Error>) in
                guard !Task.isCancelled, let root, root.presentedViewController == nil, !root.isBeingDismissed,
                      resume == nil else {
                    reply.resume(throwing: CancellationError())
                    return
                }
                resume = reply
                presented = controller
                controller.presentationController?.delegate = self
                root.present(controller, animated: true)
            }
        } onCancel: { [weak self] in
            Task { @MainActor [weak self] in self?.cancel() }
        }
    }

    func cancel() {
        loading?.cancel()
        provider = nil
        presented?.dismiss(animated: false)
        finish(.failure(CancellationError()))
    }

    private func finish(_ result: Result<URL?, any Error>) {
        guard let resume else { return }
        self.resume = nil
        presented = nil
        resume.resume(with: result)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finish(.success(urls.first))
    }

    private func finishSelection(from controller: UIViewController, provider: NSItemProvider?) {
        guard presented === controller else { return }
        self.provider = provider
        controller.dismiss(animated: true) { [weak self] in self?.finish(.success(nil)) }
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        finishSelection(from: picker, provider: results.first?.itemProvider)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish(.success(nil)) }
    nonisolated func previewControllerDidDismiss(_ controller: QLPreviewController) {
        Task { @MainActor [weak self] in self?.finish(.success(nil)) }
    }
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish(.success(nil)) }
    func numberOfPreviewItems(in controller: QLPreviewController) -> Int { previewURL == nil ? 0 : 1 }
    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
        (previewURL ?? URL(fileURLWithPath: "/dev/null")) as NSURL
    }
}

// UIKit owns the drop destination. Its dynamic colors mirror material.css
// without loading a WebView or changing the appearance of system pickers.
@MainActor
private enum WorkspaceSheet {
    static let surface = pair(0xffffff, 0x1c231e)
    static let ink = pair(0x17201a, 0xe0e9df)
    static let muted = pair(0x435248, 0xbecabf)
    static let soft = pair(0xe4efe6, 0x25342b)
    static let selected = pair(0xb9f1ce, 0x165134)
    static let onSelected = pair(0x083820, 0xacf3c5)
    static let accent = pair(0x226846, 0x91d6ab)
    static let outline = pair(0x69796e, 0x88958b)
    static let inset: CGFloat = 24
    static let gap: CGFloat = 12
    static let target: CGFloat = 48
    static let sheet: CGFloat = 28
    static let control: CGFloat = 16
    static let spatial: TimeInterval = 0.26

    private static func pair(_ light: Int, _ dark: Int) -> UIColor {
        UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255, alpha: 1)
        }
    }

    static func cancel(_ action: UIAction) -> UIButton {
        var config = UIButton.Configuration.plain()
        config.baseForegroundColor = accent
        config.cornerStyle = .capsule
        config.background.strokeWidth = 1
        config.background.strokeColor = outline
        config.titleLineBreakMode = .byWordWrapping
        return UIButton(configuration: config, primaryAction: action)
    }
}

@MainActor
private final class WorkspaceDropTarget: UIViewController, UIDropInteractionDelegate {
    private let onSelection: (UIViewController, NSItemProvider?) -> Void
    private let heading = UILabel()
    private let instruction = UILabel()
    let tray = UIImageView(image: UIImage(systemName: "tray.and.arrow.down"))
    let backdrop = UIView()
    private var accepting = false

    init(onSelection: @escaping (UIViewController, NSItemProvider?) -> Void) {
        self.onSelection = onSelection
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { nil }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = WorkspaceSheet.surface
        view.addInteraction(UIDropInteraction(delegate: self))
        heading.text = "Drop a file or photo"
        heading.font = UIFontMetrics(forTextStyle: .title2).scaledFont(
            for: .systemFont(ofSize: 24, weight: .bold), compatibleWith: traitCollection)
        heading.textColor = WorkspaceSheet.ink
        heading.adjustsFontForContentSizeCategory = true
        heading.accessibilityTraits.insert(.header)
        instruction.text = "Drag one file here from another app. You’ll review where to send it next."
        instruction.font = .preferredFont(forTextStyle: .body, compatibleWith: traitCollection)
        instruction.adjustsFontForContentSizeCategory = true
        instruction.textColor = WorkspaceSheet.muted
        let cancel = WorkspaceSheet.cancel(UIAction(title: "Cancel") { [weak self] _ in
            guard let self else { return }
            self.onSelection(self, nil)
        })
        for label in [heading, instruction] { label.numberOfLines = 0; label.textAlignment = .center }
        let stack = UIStackView(arrangedSubviews: [heading, instruction, cancel])
        stack.axis = .vertical
        stack.spacing = WorkspaceSheet.gap
        stack.setCustomSpacing(WorkspaceSheet.inset, after: instruction)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.contentInsetAdjustmentBehavior = .never
        view.addSubview(scroll)
        backdrop.backgroundColor = WorkspaceSheet.soft
        backdrop.layer.cornerCurve = .continuous
        backdrop.layer.cornerRadius = WorkspaceSheet.sheet
        tray.tintColor = WorkspaceSheet.accent
        tray.contentMode = .scaleAspectFit
        for decoration in [backdrop, tray] {
            decoration.isUserInteractionEnabled = false
            decoration.isAccessibilityElement = false
            decoration.translatesAutoresizingMaskIntoConstraints = false
            scroll.addSubview(decoration)
        }
        scroll.addSubview(stack)
        let safe = view.safeAreaLayoutGuide
        let content = scroll.contentLayoutGuide
        let frame = scroll.frameLayoutGuide
        // Center in a form sheet, but let large type grow the scrollable area.
        let fitHeight = content.heightAnchor.constraint(equalTo: frame.heightAnchor)
        fitHeight.priority = .defaultLow
        let inset = WorkspaceSheet.inset
        let gap = WorkspaceSheet.gap
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: safe.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            content.widthAnchor.constraint(equalTo: frame.widthAnchor),
            content.heightAnchor.constraint(greaterThanOrEqualTo: frame.heightAnchor),
            fitHeight,
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: inset),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -inset),
            stack.topAnchor.constraint(greaterThanOrEqualTo: content.topAnchor, constant: inset),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: content.bottomAnchor, constant: -inset),
            stack.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            backdrop.leadingAnchor.constraint(equalTo: stack.leadingAnchor, constant: -gap),
            backdrop.trailingAnchor.constraint(equalTo: stack.trailingAnchor, constant: gap),
            backdrop.topAnchor.constraint(equalTo: heading.topAnchor, constant: -gap),
            backdrop.bottomAnchor.constraint(equalTo: instruction.bottomAnchor, constant: gap),
            tray.centerXAnchor.constraint(equalTo: stack.centerXAnchor),
            tray.bottomAnchor.constraint(equalTo: backdrop.topAnchor, constant: -gap),
            tray.widthAnchor.constraint(equalToConstant: WorkspaceSheet.target),
            tray.heightAnchor.constraint(equalTo: tray.widthAnchor),
            cancel.heightAnchor.constraint(greaterThanOrEqualToConstant: WorkspaceSheet.target),
        ])
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        // The illustration uses spare space only, including after a type change.
        tray.superview?.layoutIfNeeded()
        tray.isHidden = tray.frame.minY < WorkspaceSheet.gap
    }

    func setAcceptingDrop(_ active: Bool) {
        guard active != accepting else { return }
        accepting = active
        heading.textColor = active ? WorkspaceSheet.onSelected : WorkspaceSheet.ink
        instruction.textColor = active ? WorkspaceSheet.onSelected : WorkspaceSheet.muted
        let update = { [self] in
            backdrop.backgroundColor = active ? WorkspaceSheet.selected : WorkspaceSheet.soft
            backdrop.layer.cornerRadius = active ? WorkspaceSheet.control : WorkspaceSheet.sheet
        }
        if UIAccessibility.isReduceMotionEnabled { update() }
        else {
            UIView.animate(withDuration: WorkspaceSheet.spatial, delay: 0,
                           options: [.beginFromCurrentState, .allowUserInteraction, .curveEaseOut], animations: update)
        }
    }

    func dropInteraction(_ interaction: UIDropInteraction, canHandle session: any UIDropSession) -> Bool {
        session.items.count == 1 && session.hasItemsConforming(toTypeIdentifiers: [UTType.data.identifier])
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidUpdate session: any UIDropSession) -> UIDropProposal {
        let allowed = dropInteraction(interaction, canHandle: session)
        setAcceptingDrop(allowed)
        return UIDropProposal(operation: allowed ? .copy : .forbidden)
    }

    func dropInteraction(_ interaction: UIDropInteraction, sessionDidExit session: any UIDropSession) { setAcceptingDrop(false) }
    func dropInteraction(_ interaction: UIDropInteraction, sessionDidEnd session: any UIDropSession) { setAcceptingDrop(false) }

    func dropInteraction(_ interaction: UIDropInteraction, performDrop session: any UIDropSession) {
        setAcceptingDrop(false)
        guard dropInteraction(interaction, canHandle: session), let item = session.items.first else { return }
        onSelection(self, item.itemProvider)
    }
}
