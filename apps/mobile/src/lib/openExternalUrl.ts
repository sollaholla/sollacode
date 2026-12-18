import * as Schema from "effect/Schema";
import { Linking } from "react-native";

const ExternalUrlTarget = Schema.Literals([
  "file-preview",
  "legal-document",
  "markdown-link",
  "orchestrator-link",
  "pull-request",
  "thread-link",
  "voice-note",
]);

const ALLOWED_EXTERNAL_URL_SCHEMES = new Set(["http:", "https:"]);
const ALLOWED_LEGAL_URL_SCHEMES = new Set(["http:", "https:", "mailto:"]);

export function isAllowedExternalUrl(
  url: string,
  options?: { readonly allowMailto?: boolean },
): boolean {
  try {
    const parsed = new URL(url);
    const allowed = options?.allowMailto ? ALLOWED_LEGAL_URL_SCHEMES : ALLOWED_EXTERNAL_URL_SCHEMES;
    return allowed.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

export type ExternalUrlTarget = typeof ExternalUrlTarget.Type;

export class ExternalUrlOpenError extends Schema.TaggedErrorClass<ExternalUrlOpenError>()(
  "ExternalUrlOpenError",
  {
    target: ExternalUrlTarget,
    scheme: Schema.String,
    host: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to open ${this.target} URL with the ${this.scheme} scheme.`;
  }
}

function externalUrlMetadata(url: string): { readonly scheme: string; readonly host?: string } {
  try {
    const parsed = new URL(url);
    return {
      scheme: parsed.protocol.replace(/:$/, "") || "unknown",
      host: parsed.hostname || undefined,
    };
  } catch {
    return {
      scheme: /^([a-z][a-z\d+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? "unknown",
    };
  }
}

export async function tryOpenExternalUrl(
  url: string,
  target: ExternalUrlTarget,
  options?: { readonly allowMailto?: boolean },
): Promise<boolean> {
  if (!isAllowedExternalUrl(url, options)) {
    const metadata = externalUrlMetadata(url);
    console.warn(`Blocked disallowed external ${target} URL scheme: ${metadata.scheme}`);
    return false;
  }
  try {
    await Linking.openURL(url);
    return true;
  } catch (cause) {
    const error = new ExternalUrlOpenError({ target, ...externalUrlMetadata(url), cause });
    console.error(error.message, {
      _tag: error._tag,
      target: error.target,
      scheme: error.scheme,
      host: error.host,
      stack: error.stack,
    });
    return false;
  }
}
