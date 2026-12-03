/**
 * Parses server-authored Messages bridge prompts into a clean sender name and
 * message body for UI display.
 *
 * The full message text persisted on the thread and sent to the model keeps
 * all safety instructions, reply tool directions, texting rules, and contact
 * notes intact; clients use this helper purely for presentation so chat
 * bubbles show who texted and what they said instead of internal scaffolding.
 */

export interface ParsedIncomingMessagesText {
  readonly senderName: string;
  readonly body: string;
}

const REMOTE_CONTACT_HEADER_RE =
  /^Incoming Messages text from ([^\n.]{1,160})\. This person is not the user\./u;
const REMOTE_SELF_HEADER_RE = /^The user sent you this text via their Mac['’]s Messages bridge\./u;
const LOCAL_CONTACT_HEADER_RE =
  /^Text to the user from ([^\n]+?), sent [^\n]+? over [^\n]+?\. It reached you because the user authorized this person for you\.\r?\n\r?\n/u;
const LOCAL_SELF_HEADER_RE =
  /^Text from the user, sent [^\n]+? (?:in their note-to-self chat|to their agents' address) in Messages\. This is the user talking to you from their phone\.\r?\n\r?\n/u;
const LOCAL_GROUP_HEADER_RE =
  /^Group text in "([^\n"]+)" \(textChatId: "[^\n"]*"\) from ([^\n]+?), sent [^\n]+? over [^\n]+?\. It reached you because the user enabled group chats for an authorized member of this group\.\r?\n\r?\n/u;
const LOCAL_BATCH_SELF_HEADER_RE =
  /^(?:A text|\d+ texts) from the user, sent [^\n]+? (?:in their note-to-self chat|to their agents' address) in Messages\. This is the user talking to you from their phone; read them together as one message\.\r?\n\r?\n/u;
const LOCAL_BATCH_CONTACT_HEADER_RE =
  /^(?:A text|\d+ texts) to the user from ([^\n]+?), sent [^\n]+? over [^\n]+?\. They reached you together because they came close together; the user authorized this person for you\.\r?\n\r?\n/u;
const LOCAL_BATCH_GROUP_HEADER_RE =
  /^(?:A text|\d+ texts) in group chat "([^\n"]+)" \(textChatId: "[^\n"]*"\), sent [^\n]+? over [^\n]+?\. They reached you together because they came close together; the user enabled group chats for an authorized member of this group\.\r?\n\r?\n/u;

const LOCAL_INSTRUCTIONS_START_RE =
  /\r?\n\r?\n(?:Reply by texting them back with |This was written by another person|The user addressed you by name in this group chat|\d+ more texts? came in the same burst)/u;
const ATTACHMENTS_BLOCK_RE = /\r?\n\r?\nAttachments, saved on this Mac:\r?\n([\s\S]+)$/u;
const CUT_CHARS_NOTE_RE = /\r?\n\(\d+ more characters of this text were not passed on\.\)$/u;

/**
 * Whether a message was delivered by the Messages bridge (contact, group, or
 * note-to-self), identified by its sender metadata.
 */
export function isIncomingMessagesOrigin(message: {
  readonly senderThreadId?: string | null | undefined;
  readonly senderThreadTitle?: string | null | undefined;
}): boolean {
  if (!message.senderThreadId) return false;
  const title = message.senderThreadTitle ?? "";
  return title === "Messages" || title.endsWith(" · Messages");
}

function cleanContactLabel(raw: string): string {
  const trimmed = raw.trim();
  // Local contact formatting appends " (handle)" after a contact's name.
  const withoutHandle = trimmed.replace(/\s+\([^()\n]+\)$/u, "").trim();
  const candidate = withoutHandle.length > 0 ? withoutHandle : trimmed;
  // Never display raw email addresses in plain text on screen.
  if (candidate.includes("@")) return "Contact";
  return candidate.length > 0 ? candidate : "Contact";
}

function unquoteBody(quoted: string): string {
  const lines = quoted.replace(/\r\n?/gu, "\n").split("\n");
  const unquoted = lines
    .map((line) => (line.startsWith("> ") ? line.slice(2) : line === ">" ? "" : line))
    .join("\n")
    .trim();
  return unquoted === "(no text)" ? "" : unquoted;
}

function extractBodyAndAttachments(rawSection: string): string {
  let section = rawSection.trim();
  let attachmentCount = 0;
  const attachmentsMatch = ATTACHMENTS_BLOCK_RE.exec(section);
  if (attachmentsMatch) {
    attachmentCount = attachmentsMatch[1]!
      .split(/\r?\n/u)
      .filter((line) => line.trim().startsWith("- ")).length;
    section = section.slice(0, attachmentsMatch.index).trim();
  }
  section = section.replace(CUT_CHARS_NOTE_RE, "").trim();
  const body = unquoteBody(section);
  if (attachmentCount === 0) return body;
  const attachmentLabel =
    attachmentCount === 1 ? "[1 attachment]" : `[${String(attachmentCount)} attachments]`;
  return body.length > 0 ? `${body}\n\n${attachmentLabel}` : attachmentLabel;
}

function parseSingleLocalBody(afterHeader: string): string | null {
  const footerMatch = LOCAL_INSTRUCTIONS_START_RE.exec(afterHeader);
  const bodySection = footerMatch ? afterHeader.slice(0, footerMatch.index) : afterHeader;
  const body = extractBodyAndAttachments(bodySection);
  return body.length > 0 ? body : null;
}

function parseBatchedLocalBodies(afterHeader: string, isGroup: boolean): string | null {
  const footerMatch = LOCAL_INSTRUCTIONS_START_RE.exec(afterHeader);
  const entriesSection = (
    footerMatch ? afterHeader.slice(0, footerMatch.index) : afterHeader
  ).trim();
  if (entriesSection.length === 0) return null;

  const entryHeaderRe = isGroup
    ? /^From ([^\n]+?) at \d{4}-\d{2}-\d{2}T[^\n]+?:\r?\n/gmu
    : /^Sent \d{4}-\d{2}-\d{2}T[^\n]+?:\r?\n/gmu;
  const matches = [...entriesSection.matchAll(entryHeaderRe)];
  if (matches.length === 0) {
    return parseSingleLocalBody(afterHeader);
  }

  const parts: string[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const current = matches[i]!;
    const contentStart = current.index + current[0].length;
    const contentEnd = i + 1 < matches.length ? matches[i + 1]!.index : entriesSection.length;
    const body = extractBodyAndAttachments(entriesSection.slice(contentStart, contentEnd));
    if (body.length === 0) continue;
    if (isGroup && current[1]) {
      parts.push(`${cleanContactLabel(current[1])}: ${body}`);
    } else {
      parts.push(body);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * Extracts `{ senderName, body }` from a server-formatted incoming Messages
 * prompt, or returns `null` if the text does not match a known bridge format.
 */
export function parseIncomingMessagesText(rawText: string): ParsedIncomingMessagesText | null {
  const text = rawText.replace(/\r\n?/gu, "\n");

  const remoteContact = REMOTE_CONTACT_HEADER_RE.exec(text);
  if (remoteContact) {
    const rawName = remoteContact[1]!;
    const marker = `\n\nText from ${rawName}:\n`;
    const markerIdx = text.lastIndexOf(marker);
    if (markerIdx < 0) return null;
    const body = unquoteBody(text.slice(markerIdx + marker.length));
    if (body.length === 0) return null;
    return { senderName: cleanContactLabel(rawName), body };
  }

  if (REMOTE_SELF_HEADER_RE.test(text)) {
    const marker = "\n\nText from the user:\n";
    const markerIdx = text.lastIndexOf(marker);
    if (markerIdx < 0) return null;
    const body = text.slice(markerIdx + marker.length).trim();
    if (body.length === 0) return null;
    return { senderName: "You", body };
  }

  const localContact = LOCAL_CONTACT_HEADER_RE.exec(text);
  if (localContact) {
    const body = parseSingleLocalBody(text.slice(localContact[0].length));
    if (body === null) return null;
    return { senderName: cleanContactLabel(localContact[1]!), body };
  }

  const localSelf = LOCAL_SELF_HEADER_RE.exec(text);
  if (localSelf) {
    const body = parseSingleLocalBody(text.slice(localSelf[0].length));
    if (body === null) return null;
    return { senderName: "You", body };
  }

  const localGroup = LOCAL_GROUP_HEADER_RE.exec(text);
  if (localGroup) {
    const groupLabel = localGroup[1]!.trim();
    const speaker = cleanContactLabel(localGroup[2]!);
    const body = parseSingleLocalBody(text.slice(localGroup[0].length));
    if (body === null) return null;
    const senderName =
      groupLabel.length > 0 && groupLabel !== speaker ? `${speaker} · ${groupLabel}` : speaker;
    return { senderName, body };
  }

  const batchSelf = LOCAL_BATCH_SELF_HEADER_RE.exec(text);
  if (batchSelf) {
    const body = parseBatchedLocalBodies(text.slice(batchSelf[0].length), false);
    if (body === null) return null;
    return { senderName: "You", body };
  }

  const batchContact = LOCAL_BATCH_CONTACT_HEADER_RE.exec(text);
  if (batchContact) {
    const body = parseBatchedLocalBodies(text.slice(batchContact[0].length), false);
    if (body === null) return null;
    return { senderName: cleanContactLabel(batchContact[1]!), body };
  }

  const batchGroup = LOCAL_BATCH_GROUP_HEADER_RE.exec(text);
  if (batchGroup) {
    const groupLabel = batchGroup[1]!.trim();
    const body = parseBatchedLocalBodies(text.slice(batchGroup[0].length), true);
    if (body === null) return null;
    return { senderName: groupLabel || "Group chat", body };
  }

  return null;
}
