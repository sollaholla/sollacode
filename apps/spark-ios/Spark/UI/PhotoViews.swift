import PhotosUI
import SwiftUI

/// The + beside the message box, as in Messages: a photo from the library or
/// the camera, shrunk on the phone before it is added.
struct AttachButton: View {
    @Binding var photos: [PhotoDraft]
    @Binding var loading: Bool
    @State private var picking = false
    @State private var shooting = false
    @State private var picked: [PhotosPickerItem] = []

    private var room: Int { max(0, PhotoDraft.maxCount - photos.count) }

    var body: some View {
        Menu {
            Button { picking = true } label: { Label("Photo Library", systemImage: "photo.on.rectangle") }
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button { shooting = true } label: { Label("Camera", systemImage: "camera") }
            }
        } label: {
            Image(systemName: "plus")
                .font(.spark(18, .semibold))
                .foregroundStyle(room == 0 ? Palette.muted : Palette.secondary)
                .frame(width: 36, height: 36)
                .background(Palette.raised, in: Circle())
                .frame(width: 44, height: 44)
                .contentShape(Circle())
        }
        .disabled(room == 0 || loading)
        .accessibilityLabel("Add a photo")
        .photosPicker(isPresented: $picking, selection: $picked, maxSelectionCount: max(room, 1), matching: .images)
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            load(items)
        }
        .fullScreenCover(isPresented: $shooting) {
            CameraPicker { image in
                shooting = false
                guard let image else { return }
                loading = true
                Task.detached(priority: .userInitiated) {
                    let photo = PhotoDraft.make(from: image)
                    await MainActor.run {
                        if let photo, photos.count < PhotoDraft.maxCount { photos.append(photo) }
                        loading = false
                    }
                }
            }
            .ignoresSafeArea()
        }
    }

    private func load(_ items: [PhotosPickerItem]) {
        loading = true
        Task {
            for item in items.prefix(room) {
                guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
                let photo = await Task.detached(priority: .userInitiated) { PhotoDraft.make(from: data) }.value
                if let photo, photos.count < PhotoDraft.maxCount { photos.append(photo) }
            }
            loading = false
        }
    }
}

/// Photos waiting to go with the next message, each with a way to take it back out.
struct PhotoTray: View {
    @Binding var photos: [PhotoDraft]
    let loading: Bool

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Space.s) {
                ForEach(photos) { photo in
                    PhotoThumb(jpeg: photo.jpeg, side: 64)
                        .overlay(alignment: .topTrailing) {
                            Button {
                                photos.removeAll { $0.id == photo.id }
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.spark(20))
                                    .symbolRenderingMode(.palette)
                                    .foregroundStyle(.white, .black.opacity(0.6))
                                    .frame(width: 44, height: 44, alignment: .topTrailing)
                            }
                            .offset(x: 6, y: -6)
                            .accessibilityLabel("Remove photo")
                        }
                }
                if loading {
                    ProgressView()
                        .frame(width: 64, height: 64)
                        .background(Palette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
            .padding(.horizontal, Space.m)
            .padding(.top, Space.s)
        }
    }
}

/// A square crop of a photo, decoded once.
struct PhotoThumb: View {
    let jpeg: Data
    var side: CGFloat = 64

    var body: some View {
        Group {
            if let image = UIImage(data: jpeg) {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Palette.raised
            }
        }
        .frame(width: side, height: side)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Palette.hairline))
        .accessibilityLabel("Photo")
    }
}

/// Photos sent from this phone, shown at a readable size in your own bubble.
struct SentPhotos: View {
    let photos: [Data]

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            ForEach(Array(photos.enumerated()), id: \.offset) { _, jpeg in
                if let image = UIImage(data: jpeg) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: 220, maxHeight: 280)
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .accessibilityLabel("Photo")
                }
            }
        }
    }
}

/// A photo or voice note the computer holds that this phone has no copy of, by name.
struct AttachmentChip: View {
    let attachment: SparkMessageAttachment

    var body: some View {
        Label(attachment.kind == .audio ? "Voice note" : "Photo", systemImage: attachment.kind == .audio ? "waveform" : "photo")
            .font(.spark(14, .medium))
            .foregroundStyle(Palette.secondary)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Palette.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Palette.hairline))
    }
}

/// The system camera, for one photo.
struct CameraPicker: UIViewControllerRepresentable {
    let done: (UIImage?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(done: done) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (UIImage?) -> Void
        init(done: @escaping (UIImage?) -> Void) { self.done = done }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            done(info[.originalImage] as? UIImage)
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { done(nil) }
    }
}
