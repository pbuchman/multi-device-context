import Foundation
import SwiftUI
import WebKit
import Capacitor

public struct CapacitorView: UIViewControllerRepresentable {
    public func makeUIViewController(context: Context) -> CAPBridgeViewController {
        MdcBridgeViewController()
    }

    public func updateUIViewController(_ vc: CAPBridgeViewController, context: Context) {}
}

final class MdcBridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(MdcIosBootstrap())
    }
}

@objc(MdcIosBootstrap)
final class MdcIosBootstrap: CAPPlugin, CAPBridgedPlugin {
    let identifier = "MdcIosBootstrap"
    let jsName = "MdcIosBootstrap"
    let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "bootstrap", returnType: CAPPluginReturnPromise)]

    @objc func bootstrap(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let url = self?.bridge?.webView?.url,
                  url.scheme == "capacitor", url.host == "localhost", url.port == nil,
                  url.user == nil, url.password == nil else {
                call.reject("The iPad app must load its bundled interface.")
                return
            }
            // Deliberately never provides identity or credentials.
            call.resolve(["protocolVersion": 1, "authentication": "unavailable"])
        }
    }
}
