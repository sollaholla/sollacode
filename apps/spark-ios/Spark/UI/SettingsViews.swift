import SwiftUI
import UIKit

/// An agent's card: who it is, a call, and whether it may notify you.
struct AgentSheet: View {
    let agent: SparkAgent
    let model: EnvironmentModel
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var callError: String?
    @State private var confirmingClear = false

    private var muted: Bool { app.preferences.mutedAgents.contains(agent.vmAgentId) }

    var body: some View {
        let live = model.agent(id: agent.vmAgentId) ?? agent
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: Space.l) {
                AgentOrb(agentId: live.vmAgentId, avatarColor: live.avatarColor, isOrchestrator: live.isOrchestrator, size: 72, status: live.status)
                VStack(alignment: .leading, spacing: 2) {
                    Text(live.name).font(.spark(24, .semibold)).foregroundStyle(Palette.primary)
                    Text("@" + live.handle).font(.sparkCaption).foregroundStyle(Palette.muted)
                    Text(live.status == .working ? (live.activity ?? "Working") : live.status.label)
                        .font(.sparkCaption)
                        .foregroundStyle(live.status == .waiting ? Palette.goldInk : Palette.secondary)
                }
            }
            // An agent's purpose can be its whole setup prompt: a few lines say enough.
            Text(live.purpose)
                .font(.sparkCaption)
                .foregroundStyle(Palette.secondary)
                .lineLimit(3)
                .padding(.top, Space.l)

            VStack(spacing: Space.s) {
                if live.callable {
                    Button {
                        Task {
                            do {
                                // Closes this card, then the call covers the app.
                                try await app.call(live, in: model)
                            } catch {
                                callError = error.localizedDescription
                            }
                        }
                    } label: {
                        Label("Call \(live.name)", systemImage: "phone")
                    }
                    .buttonStyle(GoldButtonStyle())
                } else if !live.isOrchestrator {
                    Text("Calls need the OpenAI key (or an xAI key for a Grok voice) in Solla Code › Settings › Orchestrator on your computer.")
                        .font(.sparkCaption)
                        .foregroundStyle(Palette.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let callError {
                    Text(callError).font(.sparkCaption).foregroundStyle(Palette.negative).frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.top, Space.xl)

            Toggle(isOn: Binding(get: { !muted }, set: { app.setMuted(live, muted: !$0) })) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Notify me when \(live.name) replies").font(.sparkBody).foregroundStyle(Palette.primary)
                    Text("Questions, approvals and calls still come through").font(.sparkCaption).foregroundStyle(Palette.muted)
                }
            }
            .tint(Palette.gold)
            .padding(.top, Space.xl)

            Button(role: .destructive) {
                confirmingClear = true
            } label: {
                Label("Clear chat", systemImage: "eraser")
                    .font(.spark(15, .medium))
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .foregroundStyle(Palette.negative)
            .padding(.top, Space.l)
            Spacer(minLength: 0)
        }
        .confirmationDialog("Clear this chat in Spark?", isPresented: $confirmingClear, titleVisibility: .visible) {
            Button("Clear chat", role: .destructive) {
                app.clearChat(environmentId: model.connection.id, threadId: live.threadId)
                dismiss()
            }
        } message: {
            Text("Spark hides everything said so far. Nothing is deleted: Solla Code on your computer still has it.")
        }
        .padding(Space.xl)
        .background(Palette.background.ignoresSafeArea())
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
    }
}

struct SettingsView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var adding = false
    @State private var removing: Connection?
    @State private var removeWarning: String?
    @State private var confirmingClearAll = false

    var body: some View {
        @Bindable var app = app
        NavigationStack {
            List {
                Section {
                    ForEach(app.connections) { connection in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(app.environments[connection.id]?.label ?? connection.label).font(.sparkBody).foregroundStyle(Palette.primary)
                                Text(connection.baseURL.host ?? "").font(.sparkCaption).foregroundStyle(Palette.muted)
                            }
                            Spacer()
                            Button("Remove") { removing = connection }
                                .font(.spark(14, .medium))
                                .foregroundStyle(Palette.negative)
                                .buttonStyle(.borderless)
                        }
                    }
                    Button("Connect a computer") { adding = true }
                        .foregroundStyle(Palette.goldInk)
                } header: {
                    Text("Computers")
                } footer: {
                    Text("Removing a computer signs Spark out of it and stops its notifications on this phone.")
                }
                .listRowBackground(Palette.card)

                Section {
                    if let status = app.pushStatus ?? (app.pushEnabled ? nil : "This build of Spark can't receive notifications. Install a build signed by a paid Apple developer team to get them.") {
                        Text(status).font(.sparkCaption).foregroundStyle(Palette.secondary)
                    }
                    Toggle("Replies to your messages", isOn: $app.preferences.replies)
                    Toggle("Questions and approvals", isOn: $app.preferences.requests)
                    Toggle("Calls", isOn: $app.preferences.calls)
                } header: {
                    Text("Notifications")
                } footer: {
                    Text("Agents talking to each other never notify. Mute one agent's replies from its card.")
                }
                .tint(Palette.gold)
                .listRowBackground(Palette.card)

                ForEach(app.connections) { connection in
                    if let environment = app.environments[connection.id] {
                        SummarySettingsSection(environment: environment, showsName: app.connections.count > 1)
                    }
                }

                Section {
                    Button("Clear all chats", role: .destructive) { confirmingClearAll = true }
                        .foregroundStyle(Palette.negative)
                } header: {
                    Text("Chats")
                } footer: {
                    Text("Hides everything said so far in every chat and #team on this phone. Nothing is deleted on your computers.")
                }
                .listRowBackground(Palette.card)

                if !app.preferences.mutedAgents.isEmpty {
                    Section("Muted agents") {
                        ForEach(app.preferences.mutedAgents, id: \.self) { id in
                            let agent = app.environments.values.lazy.compactMap { $0.agent(id: id) }.first
                            HStack {
                                Text(agent?.name ?? "An agent").foregroundStyle(Palette.primary)
                                Spacer()
                                Button("Unmute") {
                                    app.preferences.mutedAgents.removeAll { $0 == id }
                                }
                                .foregroundStyle(Palette.goldInk)
                                .buttonStyle(.borderless)
                            }
                        }
                    }
                    .listRowBackground(Palette.card)
                }

                Section {
                    LabeledContent("Version", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0")
                } footer: {
                    Text("Spark talks straight to Solla Code on your computers. Nothing passes through anyone else's servers.")
                }
                .listRowBackground(Palette.card)
            }
            .scrollContentBackground(.hidden)
            .background(Palette.background.ignoresSafeArea())
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .sheet(isPresented: $adding) { PairingSheet(initialLink: nil) }
            .confirmationDialog("Clear all chats in Spark?", isPresented: $confirmingClearAll, titleVisibility: .visible) {
                Button("Clear all chats", role: .destructive) { app.clearAllChats() }
            } message: {
                Text("Spark hides everything said so far. Solla Code on your computers keeps it all.")
            }
            .confirmationDialog(
                "Remove \(removing?.label ?? "this computer")?",
                isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                titleVisibility: .visible
            ) {
                Button("Remove", role: .destructive) {
                    if let removing {
                        Task { removeWarning = await app.remove(removing.id) }
                    }
                    removing = nil
                }
            } message: {
                Text("You can pair again from Settings › Spark on that computer.")
            }
            .alert(
                "Couldn't sign out",
                isPresented: Binding(get: { removeWarning != nil }, set: { if !$0 { removeWarning = nil } })
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(removeWarning ?? "")
            }
        }
    }
}

/// Whether one computer summarizes long agent updates for Spark, and a
/// slider for how short. The computer holds the setting; Solla Code's
/// Settings › Spark shows the same one.
private struct SummarySettingsSection: View {
    let environment: EnvironmentModel
    let showsName: Bool
    @State private var settings: SparkSummarySettings?
    @State private var length: Double = 120
    @State private var failure: String?

    var body: some View {
        Section {
            if let settings {
                Toggle("Summarize long updates", isOn: Binding(
                    get: { settings.enabled },
                    set: { enabled in save(enabled: enabled) }
                ))
                .tint(Palette.gold)
                if settings.enabled {
                    VStack(alignment: .leading, spacing: Space.s) {
                        HStack {
                            Text("Length")
                            Spacer()
                            Text(Self.lengthLabel(Int(length))).foregroundStyle(Palette.secondary)
                        }
                        Slider(
                            value: $length,
                            in: Double(SparkSummarySettings.range.lowerBound) ... Double(SparkSummarySettings.range.upperBound),
                            step: 20
                        ) {
                            Text("Summary length")
                        } minimumValueLabel: {
                            Text("Short").font(.sparkCaption).foregroundStyle(Palette.muted)
                        } maximumValueLabel: {
                            Text("Long").font(.sparkCaption).foregroundStyle(Palette.muted)
                        } onEditingChanged: { editing in
                            if !editing { save(maxChars: Int(length)) }
                        }
                        .tint(Palette.gold)
                        .accessibilityValue(Self.lengthLabel(Int(length)))
                    }
                    .padding(.vertical, 4)
                }
            } else if let failure {
                Text(failure).font(.sparkCaption).foregroundStyle(Palette.negative)
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        } header: {
            Text(showsName ? "Summaries · \(environment.home?.label ?? environment.connection.label)" : "Summaries")
        } footer: {
            Text("Long agent updates that aren't replies to you show as a short text. Press and hold one to read the whole message. A new length applies to new updates.")
        }
        .listRowBackground(Palette.card)
        .task { await load() }
    }

    static func lengthLabel(_ chars: Int) -> String {
        switch chars {
        case ..<100: return "One line"
        case ..<160: return "A sentence"
        case ..<220: return "Two sentences"
        default: return "A few sentences"
        }
    }

    private func load() async {
        do {
            let loaded = try await environment.client.summarySettings()
            settings = loaded
            length = Double(loaded.maxChars)
            failure = nil
        } catch {
            failure = "Update Solla Code on this computer to choose summary length."
        }
    }

    private func save(enabled: Bool? = nil, maxChars: Int? = nil) {
        if let enabled { settings?.enabled = enabled }
        if let maxChars { settings?.maxChars = maxChars }
        Task {
            do {
                let saved = try await environment.client.updateSummarySettings(enabled: enabled, maxChars: maxChars)
                settings = saved
                length = Double(saved.maxChars)
            } catch {
                failure = error.localizedDescription
                await load()
            }
        }
    }
}
