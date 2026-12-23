import { Tool, Toolkit } from "effect/unstable/ai";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  THREAD_ARTIFACT_MAX_REVISIONS,
  ThreadArtifactService,
} from "../../../artifacts/ThreadArtifactService.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ThreadArtifactToolError,
  ThreadArtifactToolInput,
  ThreadArtifactToolResult,
} from "./types.ts";

export const ThreadArtifactTool = Tool.make("thread_artifact", {
  description:
    "Create and manage durable artifacts owned by this chat. Artifacts are stored by the Solla host and open on desktop, in a browser, or on a phone. Use list/get to inspect them; publish creates a new immutable revision, and each artifact keeps its " +
    String(THREAD_ARTIFACT_MAX_REVISIONS) +
    " newest, dropping the oldest as you publish past that, so an artifact can be republished indefinitely under the same id and key; archive is reversible and does not free storage. When the user requests a new artifact or revision from the Artifacts UI, publish with the given artifactId and key (choosing the best kind and assigning a clear title if none was supplied); publishing automatically replaces the work-in-progress state on the artifact page. Use delete with artifactId to permanently remove an artifact and ALL its revisions and files, freeing thread storage quota; deletion cannot be undone. Use list with includeArchived:true to find archived artifacts before deleting. The server binds every operation to this chat, so never provide a thread id; a connected side chat operates on its parent chat's artifacts (including delete) until it is promoted or the parent is gone. Give every publish a stable lowercase key; reusing that key updates the same artifact without remembering artifactId. Updating IS publishing again under that key — do not create a second artifact and do not ask the user how to update. Two things to get right when you do. Each revision REPLACES the previous one and is served from exactly the files in that call, so a publish must carry the complete file set, not only what changed: re-send the unchanged files alongside the edited ones or they are gone from the new revision. And for files already on disk, set `localPath` on the entry and `localDir` on the call: the host reads and encodes them, so the bytes never pass through your context. Prefer that over `dataBase64` for anything on disk — inline bytes have to be emitted verbatim in one response, which caps a bundle at roughly one reply and truncates mid-string past it. Every `localPath` must resolve inside `localDir`, symlinks included. Reserve `text`/`dataBase64` for content you are generating right now. For structured or markdown artifacts publish one UTF-8 text file; for image/PDF use dataBase64; for web publish a self-contained HTML/CSS/classic-JS bundle and name its HTML entryPath. Web bundles carry video and audio as ordinary files that play in the page: .mp4/.m4v (video/mp4), .mov (video/quicktime), .webm (video/webm), .mp3 (audio/mpeg), .m4a (audio/mp4), .wav (audio/wav), .ogg (audio/ogg), up to 20 MB per file and 20 MB per revision in total. Reference them directly, as in <video src=\"clip.mp4\" controls playsinline muted></video>; never smuggle a clip in as base64 inside a script. Encode video as H.264 with `-pix_fmt yuv420p` (ffmpeg turns RGB frames into 4:4:4 otherwise, which iPhones refuse), and when a thumbnail opens a player, give that player the clip's file; a still image needs no player at all. A publish that finds media problems returns them in `warnings`: fix and republish before saying the videos work. A revision is served from exactly the files you pass, with no access to the workspace or the filesystem, so every image, font, stylesheet, and script the page loads must either be in `files` (binary assets base64-encoded in `dataBase64`, with the matching contentType) or be inlined as a `data:` URI. A relative path you did not upload renders as a broken image, so do not reference `img/...` unless those entries are in the same publish call; publishing one is rejected rather than served broken. Optional SVG icons are sanitized and fall back to a gear icon when omitted or unsafe.",
  parameters: ThreadArtifactToolInput,
  success: ThreadArtifactToolResult,
  failure: ThreadArtifactToolError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionSnapshotQuery.ProjectionSnapshotQuery,
    ThreadArtifactService,
    FileSystem.FileSystem,
    Path.Path,
    ServerConfig.ServerConfig,
    ServerSecretStore.ServerSecretStore,
    WorkspacePaths.WorkspacePaths,
  ],
})
  .annotate(Tool.Title, "Manage thread artifacts")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const ThreadArtifactToolkit = Toolkit.make(ThreadArtifactTool);
