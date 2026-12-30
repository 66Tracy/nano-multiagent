import SwiftUI

/// Attach the preview to the existing field so a silent result needs no placeholder.
struct NodeCredentialNotice: ViewModifier {
    let client: IMClient
    let nodeID: String?
    let purpose: NodeCredentialPurpose
    @State private var protection = NodeCredentialProtection.checking
    @Environment(\.scenePhase) private var phase

    func body(content: Content) -> some View {
        content.task(id: phase == .active ? nodeID : nil) {
            protection = .checking
            guard phase == .active, let nodeID else { return }
            let next = await client.credentialProtection(nodeID: nodeID, purpose: purpose)
            if !Task.isCancelled && (next != .unavailable || protection == .checking) { protection = next }
        }
        .onReceive(NotificationCenter.default.publisher(for: NodeCredentialProtection.legacyDetected)) { notification in
            guard notification.object as? IMClient === client,
                  notification.userInfo?["node"] as? String == nodeID,
                  notification.userInfo?["purpose"] as? String == purpose.rawValue else { return }
            protection = .legacy
        }
        if nodeID != nil, let warning = protection.warning {
            Text(warning)
                .font(.caption)
                .foregroundStyle(.orange)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 14).padding(.bottom, 10)
                .accessibilityIdentifier("node-credential-warning")
        }
    }
}
