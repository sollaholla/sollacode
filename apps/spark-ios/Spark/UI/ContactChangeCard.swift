import SwiftUI

/// Privacy-blurred card for an agent's recommendation to add or update a contact.
/// Shows the contact's name and non-sensitive reason clearly, while blurring all
/// personal details until the user taps and confirms Reveal.
struct ContactChangeCard: View {
    let requestId: String
    let questionId: String
    let contactChange: SparkContactChange
    let busy: Bool
    let onDecide: (_ choice: String) -> Void

    @State private var revealed = false
    @State private var confirmingReveal = false

    private var sensitiveFields: [SparkContactChangeField] {
        contactChange.fields.filter(\.sensitive)
    }

    private var nonSensitiveFields: [SparkContactChangeField] {
        contactChange.fields.filter { !$0.sensitive && $0.key != "name" }
    }

    private var isUpdate: Bool {
        contactChange.action == .update
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Space.m) {
            HStack(alignment: .center, spacing: Space.s) {
                Label(
                    isUpdate ? "Update Contact" : "New Contact",
                    systemImage: isUpdate
                        ? "person.crop.circle.badge.checkmark"
                        : "person.crop.circle.badge.plus"
                )
                .font(.sparkCaption)
                .foregroundStyle(Palette.gold)

                Spacer(minLength: Space.s)

                if !sensitiveFields.isEmpty {
                    Button {
                        if revealed {
                            revealed = false
                            confirmingReveal = false
                        } else {
                            confirmingReveal = true
                        }
                    } label: {
                        Label(
                            revealed ? "Hide" : "Reveal details",
                            systemImage: revealed ? "eye.slash" : "eye"
                        )
                        .font(.sparkCaption)
                        .foregroundStyle(Palette.secondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Palette.raised, in: Capsule())
                        .overlay(Capsule().stroke(Palette.hairline))
                    }
                    .buttonStyle(PressStyle())
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(contactChange.displayName)
                    .font(.spark(18, .semibold))
                    .foregroundStyle(Palette.primary)
                ForEach(nonSensitiveFields) { field in
                    Text("\(field.label): \(field.value)")
                        .font(.sparkCaption)
                        .foregroundStyle(Palette.secondary)
                }
                if !contactChange.reason.isEmpty {
                    Text(contactChange.reason)
                        .font(.spark(14))
                        .foregroundStyle(Palette.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 2)
                }
            }

            if confirmingReveal && !revealed {
                VStack(alignment: .leading, spacing: Space.s) {
                    Text("Reveal personal details for \(contactChange.displayName)?")
                        .font(.spark(13, .medium))
                        .foregroundStyle(Palette.primary)
                    HStack(spacing: Space.s) {
                        Button("Cancel") {
                            confirmingReveal = false
                        }
                        .buttonStyle(QuietButtonStyle())
                        Button("Reveal") {
                            revealed = true
                            confirmingReveal = false
                        }
                        .buttonStyle(GoldButtonStyle())
                    }
                }
                .padding(Space.m)
                .background(Palette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(Palette.gold.opacity(0.4))
                )
            }

            if !sensitiveFields.isEmpty {
                VStack(alignment: .leading, spacing: Space.s) {
                    ForEach(sensitiveFields) { field in
                        HStack(alignment: .top, spacing: Space.m) {
                            Text(field.label)
                                .font(.sparkCaption)
                                .foregroundStyle(Palette.muted)
                                .frame(minWidth: 74, alignment: .leading)
                            Spacer(minLength: 4)
                            VStack(alignment: .trailing, spacing: 2) {
                                if let previous = field.previousValue, !previous.isEmpty {
                                    Text(previous)
                                        .font(.spark(13))
                                        .strikethrough()
                                        .foregroundStyle(Palette.muted)
                                        .multilineTextAlignment(.trailing)
                                }
                                Text(field.value)
                                    .font(.spark(14, .medium))
                                    .foregroundStyle(Palette.primary)
                                    .multilineTextAlignment(.trailing)
                            }
                            .blur(radius: revealed ? 0 : 7)
                            .accessibilityLabel(revealed ? field.value : "Hidden personal detail")
                        }
                        .contentShape(Rectangle())
                        .onTapGesture {
                            if !revealed {
                                confirmingReveal = true
                            }
                        }
                    }

                    if !revealed {
                        Text("Personal info is blurred. Tap any field to reveal.")
                            .font(.sparkMeta)
                            .foregroundStyle(Palette.muted)
                            .padding(.top, 2)
                    }
                }
                .padding(Space.m)
                .background(Palette.background, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(Palette.hairline)
                )
            }

            HStack(spacing: Space.s) {
                Button("Decline") { onDecide("Deny") }
                    .buttonStyle(QuietButtonStyle())
                Button(isUpdate ? "Approve & Update" : "Approve & Save") { onDecide("Approve") }
                    .buttonStyle(GoldButtonStyle())
            }
            .disabled(busy)
        }
    }
}
