import SwiftUI

/// Preview only. Each actual submission negotiates again with a fresh challenge.
struct NodeCredentialNotice: View {
    let client: IMClient
    let nodeID: String
    let purpose: NodeCredentialPurpose
    @State private var protection = NodeCredentialProtection.checking
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Text(protection.message)
            .font(.caption)
            .foregroundStyle(protection == .sealed || protection == .checking ? NanoTheme.muted : Color.orange)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 14).padding(.bottom, 10)
            .task(id: phase) {
                guard phase == .active else { return }
                protection = .checking
                let next = await client.credentialProtection(nodeID: nodeID, purpose: purpose)
                if !Task.isCancelled { protection = next }
            }
    }
}
