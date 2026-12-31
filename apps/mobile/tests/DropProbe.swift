
// Appended only to a private build of WorkspacePresentation.swift. The probe
// has no WebView, account, import store, network client or gallery access.
@main
final class ProbeApp: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: nil, sessionRole: session.role)
        config.delegateClass = ProbeScene.self
        return config
    }
}

final class ProbeScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { fatalError("Scene unavailable") }
        let window = UIWindow(windowScene: scene)
        self.window = window
        let host = UIViewController()
        window.rootViewController = host
        window.makeKeyAndVisible()
        DispatchQueue.main.async {
            #if targetEnvironment(macCatalyst)
            let out = URL(fileURLWithPath: CommandLine.arguments[1])
            #else
            let out = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            #endif
            var report: [String] = []
            for (name, width) in [("regular", 520), ("large", 320)] {
                for (color, style) in [("light", UIUserInterfaceStyle.light), ("dark", .dark)] {
                    let prefix = "\(name)-\(color)"
                    var cancels = 0
                    let controller = WorkspaceDropTarget { _, provider in
                        precondition(provider == nil)
                        cancels += 1
                    }
                    host.addChild(controller)
                    host.setOverrideTraitCollection(UITraitCollection(traitsFrom: [
                        UITraitCollection(preferredContentSizeCategory: .large),
                        UITraitCollection(userInterfaceStyle: style),
                    ]), forChild: controller)
                    let panel = controller.view!
                    panel.frame = CGRect(x: 0, y: 120, width: width, height: 360)
                    host.view.addSubview(panel)
                    controller.didMove(toParent: host)
                    panel.layoutIfNeeded()
                    let scroll = panel.subviews.compactMap { $0 as? UIScrollView }.first!
                    let stack = scroll.subviews.compactMap { $0 as? UIStackView }.first!
                    let title = stack.arrangedSubviews[0] as! UILabel
                    let instruction = stack.arrangedSubviews[1] as! UILabel
                    let cancel = stack.arrangedSubviews[2] as! UIButton
                    // A fixed stress case independent of host Dynamic Type settings.
                    if width == 320 {
                        for label in [title, instruction] { label.font = label.font.withSize(label.font.pointSize * 2) }
                        panel.setNeedsLayout()
                        panel.layoutIfNeeded()
                    }
                    precondition(title.accessibilityTraits.contains(.header) && instruction.numberOfLines == 0)
                    precondition(title.adjustsFontForContentSizeCategory && instruction.adjustsFontForContentSizeCategory)
                    precondition(cancel.bounds.height >= 48 && cancel.bounds.width >= 48 && cancel.currentTitle == "Cancel")
                    precondition(panel.interactions.contains { $0 is UIDropInteraction })
                    precondition(scroll.contentSize.width <= scroll.bounds.width)
                    let start = title.convert(title.bounds, to: panel)
                    precondition(start.minY >= 0)
                    precondition(!controller.tray.isAccessibilityElement && !controller.backdrop.isUserInteractionEnabled)
                    precondition(controller.tray.isHidden == (width == 320), "\(prefix) tray=\(controller.tray.frame)")
                    precondition(controller.backdrop.layer.cornerRadius == WorkspaceSheet.sheet)
                    let originalSize = scroll.contentSize
                    func render(_ suffix: String) {
                        let data = UIGraphicsImageRenderer(bounds: panel.bounds).pngData { _ in
                            precondition(panel.drawHierarchy(in: panel.bounds, afterScreenUpdates: true))
                        }
                        try! data.write(to: out.appendingPathComponent("\(prefix)\(suffix).png"))
                    }
                    render("")
                    // Exercise the same state changes as drag updates without reading a file.
                    UIView.performWithoutAnimation { controller.setAcceptingDrop(true) }
                    precondition(controller.backdrop.layer.cornerRadius == WorkspaceSheet.control)
                    precondition(controller.backdrop.backgroundColor == WorkspaceSheet.selected)
                    precondition(title.textColor == WorkspaceSheet.onSelected && instruction.textColor == WorkspaceSheet.onSelected)
                    render("-accepting")
                    UIView.performWithoutAnimation { controller.setAcceptingDrop(false) }
                    precondition(controller.backdrop.layer.cornerRadius == WorkspaceSheet.sheet)
                    precondition(controller.backdrop.backgroundColor == WorkspaceSheet.soft)
                    precondition(title.textColor == WorkspaceSheet.ink && instruction.textColor == WorkspaceSheet.muted)
                    precondition(scroll.contentSize == originalSize && cancels == 0)
                    if scroll.contentSize.height > scroll.bounds.height {
                        scroll.setContentOffset(CGPoint(x: 0, y: scroll.contentSize.height - scroll.bounds.height), animated: false)
                        panel.layoutIfNeeded()
                        render("-end")
                    }
                    let end = cancel.convert(cancel.bounds, to: panel)
                    precondition(panel.bounds.contains(end))
                    cancel.sendActions(for: .primaryActionTriggered)
                    precondition(cancels == 1)
                    report.append("\(prefix) title=\(start) cancel=\(end) content=\(scroll.contentSize)")
                    controller.willMove(toParent: nil)
                    panel.removeFromSuperview()
                    controller.removeFromParent()
                }
            }
            try! report.joined(separator: "\n").write(to: out.appendingPathComponent("measurements.txt"), atomically: true, encoding: .utf8)
            exit(0)
        }
    }
}
