import { useAtomValue } from "@effect/atom-react";
import { LexicalComposer, type InitialConfigType } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import {
  type EnvironmentId,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import {
  type ComposerReference,
  parseComposerReferenceHref,
} from "@t3tools/shared/composerReferences";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import {
  $applyNodeReplacement,
  $createRangeSelectionFromDom,
  $createRangeSelection,
  $getSelection,
  $setSelection,
  $isElementNode,
  $isLineBreakNode,
  $isRangeSelection,
  $isTextNode,
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_LEFT_COMMAND,
  KEY_ARROW_RIGHT_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_DOWN_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_TAB_COMMAND,
  COMMAND_PRIORITY_HIGH,
  COMMAND_PRIORITY_LOW,
  KEY_BACKSPACE_COMMAND,
  BLUR_COMMAND,
  FOCUS_COMMAND,
  $getRoot,
  HISTORY_MERGE_TAG,
  DecoratorNode,
  type ElementNode,
  type LexicalNode,
  type SerializedLexicalNode,
  type EditorState,
  type NodeKey,
  type Spread,
} from "lexical";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  clampCollapsedComposerCursor,
  collapseExpandedComposerCursor,
  expandCollapsedComposerCursor,
  isCollapsedCursorAdjacentToInlineToken,
} from "~/composer-logic";
import {
  selectionTouchesMentionBoundary,
  splitPromptIntoComposerSegments,
} from "~/composer-editor-mentions";
import {
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  formatTerminalContextLabel,
  isTerminalContextExpired,
  type TerminalContextDraft,
} from "~/lib/terminalContext";
import { cn, isMacPlatform } from "~/lib/utils";
import { basenameOfPath } from "~/pierre-icons";
import {
  COMPOSER_INLINE_CHIP_ICON_CLASS_NAME,
  COMPOSER_INLINE_SKILL_CHIP_CLASS_NAME,
  COMPOSER_INLINE_SKILL_CHIP_LABEL_CLASS_NAME,
  SKILL_CHIP_ICON_SVG,
} from "./composerInlineChip";
import { FILE_TAG_CHIP_CLASS_NAME, FileTagChipContent } from "./chat/FileTagChip";
import {
  COMPOSER_REFERENCE_CHIP_CLASS_NAME,
  ReferenceChipContent,
  ReferenceChipTooltipBody,
  useResolvedReference,
} from "./chat/ReferenceChip";
import { ComposerPendingTerminalContextChip } from "./chat/ComposerPendingTerminalContexts";
import { formatProviderSkillDisplayName } from "~/providerSkillPresentation";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import {
  ComposerProviderSlashCommandPlugin,
  useNativeComposerSlashCommandOverlay,
} from "./ComposerProviderSlashCommands";
import { registerComposerInlineTokenPaste } from "./composerInlineTokenPaste";
import { SollaToolMentionChip } from "./chat/SollaToolMentionChip";
import { serverEnvironment } from "../state/server";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadShells } from "../state/threads";
import {
  COMPOSER_DICTATION_SETTLE_MS,
  isComposerStaleEcho,
  NO_EMITTED_ECHOES,
  rememberComposerEmittedValue,
  type ComposerEmittedEcho,
  resolveComposerControlledSync,
  COMPOSER_REPLACING_INPUT_TYPES,
  resolveComposerBeforeInput,
  resolveComposerDictationFlush,
} from "./composerDictationSync";
import {
  mergeNativeComposerText,
  nativeComposerOffsetToPromptOffset,
  projectNativeComposerPrompt,
  promptOffsetToNativeComposerOffset,
  shouldUseNativeIOSComposer,
} from "./composerNativeInput";

const COMPOSER_EDITOR_HMR_KEY = `composer-editor-${Math.random().toString(36).slice(2)}`;

/**
 * Turns off Safari's inline predictions, the grey completion it paints inside
 * a field. Clearing the composer on send left that grey word behind on top of
 * the hint, and it sits exactly where the drafted follow-up shows. The
 * keyboard's suggestion bar is unaffected. Spread: the attribute has no React
 * typing yet.
 */
const NO_INLINE_PREDICTIONS: Record<string, string> = { writingsuggestions: "false" };
const SURROUND_SYMBOLS: [string, string][] = [
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ["'", "'"],
  ['"', '"'],
  ["“", "”"],
  ["`", "`"],
  ["<", ">"],
  ["«", "»"],
  ["*", "*"],
  ["_", "_"],
];
const SURROUND_SYMBOLS_MAP = new Map<string, string>(SURROUND_SYMBOLS);
const BACKTICK_SURROUND_CLOSE_SYMBOL = SURROUND_SYMBOLS_MAP.get("`") ?? null;

type SerializedComposerMentionNode = Spread<
  {
    path: string;
    /** Set for a chat or project mention: its link text and exact source. */
    referenceLabel?: string;
    referenceSource?: string;
    toolMention?: true;
    type: "composer-mention";
    version: 1;
  },
  SerializedLexicalNode
>;

/**
 * A chat or project mention keeps the exact markdown it was parsed from, so
 * the node's text is byte-for-byte the token source the cursor math counts.
 */
type ComposerMentionReference = {
  readonly reference: ComposerReference;
  readonly label: string;
  readonly source: string;
};

/** The environment chat and project mentions without their own resolve in. */
const ComposerReferenceEnvironmentContext = createContext<EnvironmentId | null>(null);

type SerializedComposerSkillNode = Spread<
  {
    skillName: string;
    skillLabel?: string;
    skillDescription?: string;
    type: "composer-skill";
    version: 1;
  },
  SerializedLexicalNode
>;

type SerializedComposerTerminalContextNode = Spread<
  {
    context: TerminalContextDraft;
    type: "composer-terminal-context";
    version: 1;
  },
  SerializedLexicalNode
>;

const ComposerTerminalContextActionsContext = createContext<{
  onRemoveTerminalContext: (contextId: string) => void;
}>({
  onRemoveTerminalContext: () => {},
});

function ComposerMentionDecorator(props: { path: string }) {
  const theme = resolvedThemeFromDocument();
  const chip = (
    <span
      className={FILE_TAG_CHIP_CLASS_NAME}
      contentEditable={false}
      spellCheck={false}
      data-composer-mention-chip="true"
    >
      <FileTagChipContent path={props.path} label={basenameOfPath(props.path)} theme={theme} />
    </span>
  );

  return (
    <Tooltip>
      <TooltipTrigger render={chip} />
      <TooltipPopup side="top" className="max-w-120 whitespace-normal leading-tight wrap-anywhere">
        {props.path}
      </TooltipPopup>
    </Tooltip>
  );
}

function ComposerReferenceDecorator(props: ComposerMentionReference) {
  const environmentId = use(ComposerReferenceEnvironmentContext);
  const resolved = useResolvedReference(props.reference, props.label, environmentId);
  const chip = (
    <span
      className={COMPOSER_REFERENCE_CHIP_CLASS_NAME}
      contentEditable={false}
      spellCheck={false}
      data-composer-mention-chip="true"
      data-composer-reference-kind={props.reference.kind}
    >
      <ReferenceChipContent kind={props.reference.kind} title={resolved.title} />
    </span>
  );

  return (
    <Tooltip>
      <TooltipTrigger render={chip} />
      <TooltipPopup side="top" align="start">
        <ReferenceChipTooltipBody resolved={resolved} />
      </TooltipPopup>
    </Tooltip>
  );
}

function referenceFromSerialized(
  serializedNode: SerializedComposerMentionNode,
): ComposerMentionReference | null {
  if (serializedNode.referenceSource === undefined) return null;
  const reference = parseComposerReferenceHref(serializedNode.path);
  return reference
    ? {
        reference,
        label: serializedNode.referenceLabel ?? "",
        source: serializedNode.referenceSource,
      }
    : null;
}

function ComposerSollaToolDecorator({ source }: { source: string }) {
  const environmentId = use(ComposerReferenceEnvironmentContext);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  return (
    <SollaToolMentionChip source={source} tools={config?.sollaToolMentions ?? []} inComposer />
  );
}

class ComposerMentionNode extends DecoratorNode<React.ReactElement> {
  __path: string;
  __reference: ComposerMentionReference | null;
  __toolMention: boolean;

  static override getType(): string {
    return "composer-mention";
  }

  static override clone(node: ComposerMentionNode): ComposerMentionNode {
    return new ComposerMentionNode(node.__path, node.__reference, node.__toolMention, node.__key);
  }

  static override importJSON(serializedNode: SerializedComposerMentionNode): ComposerMentionNode {
    return $createComposerMentionNode(
      serializedNode.path,
      referenceFromSerialized(serializedNode),
      serializedNode.toolMention === true,
    ).updateFromJSON(serializedNode);
  }

  constructor(
    path: string,
    reference: ComposerMentionReference | null,
    toolMention: boolean,
    key?: NodeKey,
  ) {
    super(key);
    this.__path = path;
    this.__reference = reference;
    this.__toolMention = toolMention;
  }

  override exportJSON(): SerializedComposerMentionNode {
    return {
      ...super.exportJSON(),
      path: this.__path,
      ...(this.__reference
        ? { referenceLabel: this.__reference.label, referenceSource: this.__reference.source }
        : {}),
      ...(this.__toolMention ? { toolMention: true } : {}),
      type: "composer-mention",
      version: 1,
    };
  }

  override createDOM(): HTMLElement {
    const dom = document.createElement("span");
    dom.className = "composer-inline-chip relative inline-flex align-[-0.125em] leading-none";
    return dom;
  }

  override updateDOM(): false {
    return false;
  }

  override getTextContent(): string {
    if (this.__toolMention) return this.__path;
    return this.__reference ? this.__reference.source : serializeComposerFileLink(this.__path);
  }

  override isInline(): true {
    return true;
  }

  override decorate(): React.ReactElement {
    if (this.__toolMention) return <ComposerSollaToolDecorator source={this.__path} />;
    return this.__reference ? (
      <ComposerReferenceDecorator {...this.__reference} />
    ) : (
      <ComposerMentionDecorator path={this.__path} />
    );
  }
}

function $createComposerMentionNode(
  path: string,
  reference: ComposerMentionReference | null,
  toolMention: boolean,
): ComposerMentionNode {
  return $applyNodeReplacement(new ComposerMentionNode(path, reference, toolMention));
}

/** The mention node for a parsed mention token or segment. */
function $createComposerMentionNodeFromToken(token: {
  readonly path: string;
  readonly source: string;
  readonly reference?: ComposerReference | undefined;
  readonly toolMention?: true | undefined;
  readonly label?: string | undefined;
}): ComposerMentionNode {
  return $createComposerMentionNode(
    token.path,
    token.reference
      ? { reference: token.reference, label: token.label ?? "", source: token.source }
      : null,
    token.toolMention === true,
  );
}

function resolveSkillDescription(
  skill: Pick<ServerProviderSkill, "shortDescription" | "description">,
): string | null {
  const shortDescription = skill.shortDescription?.trim();
  if (shortDescription) {
    return shortDescription;
  }
  const description = skill.description?.trim();
  return description || null;
}

type ComposerSkillMetadata = {
  label: string;
  description: string | null;
};

function skillMetadataByName(
  skills: ReadonlyArray<ServerProviderSkill>,
): ReadonlyMap<string, ComposerSkillMetadata> {
  return new Map(
    skills.map((skill) => [
      skill.name,
      {
        label: formatProviderSkillDisplayName(skill),
        description: resolveSkillDescription(skill),
      },
    ]),
  );
}

function ComposerSkillDecorator(props: { skillLabel: string; skillDescription: string | null }) {
  const chip = (
    <span
      className={COMPOSER_INLINE_SKILL_CHIP_CLASS_NAME}
      contentEditable={false}
      spellCheck={false}
      data-composer-skill-chip="true"
    >
      <span
        aria-hidden="true"
        className={COMPOSER_INLINE_CHIP_ICON_CLASS_NAME}
        dangerouslySetInnerHTML={{ __html: SKILL_CHIP_ICON_SVG }}
      />
      <span className={COMPOSER_INLINE_SKILL_CHIP_LABEL_CLASS_NAME}>{props.skillLabel}</span>
    </span>
  );

  if (!props.skillDescription) {
    return chip;
  }

  return (
    <Tooltip>
      <TooltipTrigger render={chip} />
      <TooltipPopup side="top" className="max-w-120 whitespace-normal leading-tight">
        {props.skillDescription}
      </TooltipPopup>
    </Tooltip>
  );
}

class ComposerSkillNode extends DecoratorNode<React.ReactElement> {
  __skillName: string;
  __skillLabel: string;
  __skillDescription: string | null;

  static override getType(): string {
    return "composer-skill";
  }

  static override clone(node: ComposerSkillNode): ComposerSkillNode {
    return new ComposerSkillNode(
      node.__skillName,
      node.__skillLabel,
      node.__skillDescription,
      node.__key,
    );
  }

  static override importJSON(serializedNode: SerializedComposerSkillNode): ComposerSkillNode {
    return $createComposerSkillNode(
      serializedNode.skillName,
      serializedNode.skillLabel ?? serializedNode.skillName,
      serializedNode.skillDescription ?? null,
    ).updateFromJSON(serializedNode);
  }

  constructor(
    skillName: string,
    skillLabel: string,
    skillDescription: string | null,
    key?: NodeKey,
  ) {
    super(key);
    const normalizedSkillName = skillName.startsWith("$") ? skillName.slice(1) : skillName;
    this.__skillName = normalizedSkillName;
    this.__skillLabel = skillLabel;
    this.__skillDescription = skillDescription;
  }

  override exportJSON(): SerializedComposerSkillNode {
    return {
      ...super.exportJSON(),
      skillName: this.__skillName,
      skillLabel: this.__skillLabel,
      ...(this.__skillDescription ? { skillDescription: this.__skillDescription } : {}),
      type: "composer-skill",
      version: 1,
    };
  }

  override createDOM(): HTMLElement {
    const dom = document.createElement("span");
    dom.className = "composer-inline-chip relative inline-flex align-[-0.125em] leading-none";
    return dom;
  }

  override updateDOM(): false {
    return false;
  }

  override getTextContent(): string {
    return `$${this.__skillName}`;
  }

  override isInline(): true {
    return true;
  }

  override decorate(): React.ReactElement {
    return (
      <ComposerSkillDecorator
        skillLabel={this.__skillLabel}
        skillDescription={this.__skillDescription}
      />
    );
  }
}

function $createComposerSkillNode(
  skillName: string,
  skillLabel: string,
  skillDescription: string | null,
): ComposerSkillNode {
  return $applyNodeReplacement(new ComposerSkillNode(skillName, skillLabel, skillDescription));
}

function ComposerTerminalContextDecorator(props: { context: TerminalContextDraft }) {
  return <ComposerPendingTerminalContextChip context={props.context} />;
}

class ComposerTerminalContextNode extends DecoratorNode<React.ReactElement> {
  __context: TerminalContextDraft;

  static override getType(): string {
    return "composer-terminal-context";
  }

  static override clone(node: ComposerTerminalContextNode): ComposerTerminalContextNode {
    return new ComposerTerminalContextNode(node.__context, node.__key);
  }

  static override importJSON(
    serializedNode: SerializedComposerTerminalContextNode,
  ): ComposerTerminalContextNode {
    return $createComposerTerminalContextNode(serializedNode.context);
  }

  constructor(context: TerminalContextDraft, key?: NodeKey) {
    super(key);
    this.__context = context;
  }

  override exportJSON(): SerializedComposerTerminalContextNode {
    return {
      ...super.exportJSON(),
      context: this.__context,
      type: "composer-terminal-context",
      version: 1,
    };
  }

  override createDOM(): HTMLElement {
    const dom = document.createElement("span");
    dom.className = "composer-inline-chip relative inline-flex align-[-0.125em] leading-none";
    return dom;
  }

  override updateDOM(): false {
    return false;
  }

  override getTextContent(): string {
    return INLINE_TERMINAL_CONTEXT_PLACEHOLDER;
  }

  override isInline(): true {
    return true;
  }

  override decorate(): React.ReactElement {
    return <ComposerTerminalContextDecorator context={this.__context} />;
  }
}

function $createComposerTerminalContextNode(
  context: TerminalContextDraft,
): ComposerTerminalContextNode {
  return $applyNodeReplacement(new ComposerTerminalContextNode(context));
}

type ComposerInlineTokenNode =
  | ComposerMentionNode
  | ComposerSkillNode
  | ComposerTerminalContextNode;

function isComposerInlineTokenNode(candidate: unknown): candidate is ComposerInlineTokenNode {
  return (
    candidate instanceof ComposerMentionNode ||
    candidate instanceof ComposerSkillNode ||
    candidate instanceof ComposerTerminalContextNode
  );
}

function resolvedThemeFromDocument(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

function terminalContextSignature(contexts: ReadonlyArray<TerminalContextDraft>): string {
  return contexts
    .map((context) =>
      [
        context.id,
        context.threadId,
        context.terminalId,
        context.terminalLabel,
        context.lineStart,
        context.lineEnd,
        context.createdAt,
        context.text,
      ].join("\u001f"),
    )
    .join("\u001e");
}

function skillSignature(skills: ReadonlyArray<ServerProviderSkill>): string {
  return skills
    .map((skill) =>
      [
        skill.name,
        skill.displayName ?? "",
        skill.shortDescription ?? "",
        skill.description ?? "",
        skill.path,
        skill.scope ?? "",
        skill.enabled ? "1" : "0",
      ].join("\u001f"),
    )
    .join("\u001e");
}

function clampExpandedCursor(value: string, cursor: number): number {
  if (!Number.isFinite(cursor)) return value.length;
  return Math.max(0, Math.min(value.length, Math.floor(cursor)));
}

function getComposerInlineTokenTextLength(_node: ComposerInlineTokenNode): 1 {
  return 1;
}

function getComposerInlineTokenExpandedTextLength(node: ComposerInlineTokenNode): number {
  return node.getTextContentSize();
}

function getAbsoluteOffsetForInlineTokenPoint(
  node: ComposerInlineTokenNode,
  absoluteOffset: number,
  pointOffset: number,
): number {
  return absoluteOffset + (pointOffset > 0 ? getComposerInlineTokenTextLength(node) : 0);
}

function getExpandedAbsoluteOffsetForInlineTokenPoint(
  node: ComposerInlineTokenNode,
  absoluteOffset: number,
  pointOffset: number,
): number {
  return absoluteOffset + (pointOffset > 0 ? getComposerInlineTokenExpandedTextLength(node) : 0);
}

function findSelectionPointForInlineToken(
  node: ComposerInlineTokenNode,
  remainingRef: { value: number },
): { key: string; offset: number; type: "element" } | null {
  const parent = node.getParent();
  if (!parent || !$isElementNode(parent)) return null;
  const index = node.getIndexWithinParent();
  if (remainingRef.value === 0) {
    return {
      key: parent.getKey(),
      offset: index,
      type: "element",
    };
  }
  if (remainingRef.value === getComposerInlineTokenTextLength(node)) {
    return {
      key: parent.getKey(),
      offset: index + 1,
      type: "element",
    };
  }
  remainingRef.value -= getComposerInlineTokenTextLength(node);
  return null;
}

function getComposerNodeTextLength(node: LexicalNode): number {
  if (isComposerInlineTokenNode(node)) {
    return getComposerInlineTokenTextLength(node);
  }
  if ($isTextNode(node)) {
    return node.getTextContentSize();
  }
  if ($isLineBreakNode(node)) {
    return 1;
  }
  if ($isElementNode(node)) {
    return node.getChildren().reduce((total, child) => total + getComposerNodeTextLength(child), 0);
  }
  return 0;
}

function getComposerNodeExpandedTextLength(node: LexicalNode): number {
  if (isComposerInlineTokenNode(node)) {
    return getComposerInlineTokenExpandedTextLength(node);
  }
  if ($isTextNode(node)) {
    return node.getTextContentSize();
  }
  if ($isLineBreakNode(node)) {
    return 1;
  }
  if ($isElementNode(node)) {
    return node
      .getChildren()
      .reduce((total, child) => total + getComposerNodeExpandedTextLength(child), 0);
  }
  return 0;
}

function getAbsoluteOffsetForPoint(node: LexicalNode, pointOffset: number): number {
  let offset = 0;
  let current: LexicalNode | null = node;

  while (current) {
    const nextParent = current.getParent() as LexicalNode | null;
    if (!nextParent || !$isElementNode(nextParent)) {
      break;
    }
    const siblings = nextParent.getChildren();
    const index = current.getIndexWithinParent();
    for (let i = 0; i < index; i += 1) {
      const sibling = siblings[i];
      if (!sibling) continue;
      offset += getComposerNodeTextLength(sibling);
    }
    current = nextParent;
  }

  if ($isTextNode(node)) {
    return offset + Math.min(pointOffset, node.getTextContentSize());
  }
  if (isComposerInlineTokenNode(node)) {
    return getAbsoluteOffsetForInlineTokenPoint(node, offset, pointOffset);
  }

  if ($isLineBreakNode(node)) {
    return offset + Math.min(pointOffset, 1);
  }

  if ($isElementNode(node)) {
    const children = node.getChildren();
    const clampedOffset = Math.max(0, Math.min(pointOffset, children.length));
    for (let i = 0; i < clampedOffset; i += 1) {
      const child = children[i];
      if (!child) continue;
      offset += getComposerNodeTextLength(child);
    }
    return offset;
  }

  return offset;
}

function getExpandedAbsoluteOffsetForPoint(node: LexicalNode, pointOffset: number): number {
  let offset = 0;
  let current: LexicalNode | null = node;

  while (current) {
    const nextParent = current.getParent() as LexicalNode | null;
    if (!nextParent || !$isElementNode(nextParent)) {
      break;
    }
    const siblings = nextParent.getChildren();
    const index = current.getIndexWithinParent();
    for (let i = 0; i < index; i += 1) {
      const sibling = siblings[i];
      if (!sibling) continue;
      offset += getComposerNodeExpandedTextLength(sibling);
    }
    current = nextParent;
  }

  if ($isTextNode(node)) {
    return offset + Math.min(pointOffset, node.getTextContentSize());
  }
  if (isComposerInlineTokenNode(node)) {
    return getExpandedAbsoluteOffsetForInlineTokenPoint(node, offset, pointOffset);
  }

  if ($isLineBreakNode(node)) {
    return offset + Math.min(pointOffset, 1);
  }

  if ($isElementNode(node)) {
    const children = node.getChildren();
    const clampedOffset = Math.max(0, Math.min(pointOffset, children.length));
    for (let i = 0; i < clampedOffset; i += 1) {
      const child = children[i];
      if (!child) continue;
      offset += getComposerNodeExpandedTextLength(child);
    }
    return offset;
  }

  return offset;
}

function findSelectionPointAtOffset(
  node: LexicalNode,
  remainingRef: { value: number },
): { key: string; offset: number; type: "text" | "element" } | null {
  if (isComposerInlineTokenNode(node)) {
    return findSelectionPointForInlineToken(node, remainingRef);
  }

  if ($isTextNode(node)) {
    const size = node.getTextContentSize();
    if (remainingRef.value <= size) {
      return {
        key: node.getKey(),
        offset: remainingRef.value,
        type: "text",
      };
    }
    remainingRef.value -= size;
    return null;
  }

  if ($isLineBreakNode(node)) {
    const parent = node.getParent();
    if (!parent) return null;
    const index = node.getIndexWithinParent();
    if (remainingRef.value === 0) {
      return {
        key: parent.getKey(),
        offset: index,
        type: "element",
      };
    }
    if (remainingRef.value === 1) {
      return {
        key: parent.getKey(),
        offset: index + 1,
        type: "element",
      };
    }
    remainingRef.value -= 1;
    return null;
  }

  if ($isElementNode(node)) {
    const children = node.getChildren();
    for (const child of children) {
      const point = findSelectionPointAtOffset(child, remainingRef);
      if (point) {
        return point;
      }
    }
    if (remainingRef.value === 0) {
      return {
        key: node.getKey(),
        offset: children.length,
        type: "element",
      };
    }
  }

  return null;
}

function $getComposerRootLength(): number {
  const root = $getRoot();
  const children = root.getChildren();
  return children.reduce((sum, child) => sum + getComposerNodeTextLength(child), 0);
}

function $setSelectionAtComposerOffset(nextOffset: number): void {
  const root = $getRoot();
  const composerLength = $getComposerRootLength();
  const boundedOffset = Math.max(0, Math.min(nextOffset, composerLength));
  const remainingRef = { value: boundedOffset };
  const point = findSelectionPointAtOffset(root, remainingRef) ?? {
    key: root.getKey(),
    offset: root.getChildren().length,
    type: "element" as const,
  };
  const selection = $createRangeSelection();
  selection.anchor.set(point.key, point.offset, point.type);
  selection.focus.set(point.key, point.offset, point.type);
  $setSelection(selection);
}

function $setSelectionRangeAtComposerOffsets(startOffset: number, endOffset: number): void {
  const root = $getRoot();
  const composerLength = $getComposerRootLength();
  const boundedStart = Math.max(0, Math.min(startOffset, composerLength));
  const boundedEnd = Math.max(0, Math.min(endOffset, composerLength));
  const anchorRemainingRef = { value: boundedStart };
  const focusRemainingRef = { value: boundedEnd };
  const anchorPoint = findSelectionPointAtOffset(root, anchorRemainingRef) ?? {
    key: root.getKey(),
    offset: root.getChildren().length,
    type: "element" as const,
  };
  const focusPoint = findSelectionPointAtOffset(root, focusRemainingRef) ?? {
    key: root.getKey(),
    offset: root.getChildren().length,
    type: "element" as const,
  };
  const selection = $createRangeSelection();
  selection.anchor.set(anchorPoint.key, anchorPoint.offset, anchorPoint.type);
  selection.focus.set(focusPoint.key, focusPoint.offset, focusPoint.type);
  $setSelection(selection);
}

function getSelectionRangeForExpandedComposerOffsets(selection: ReturnType<typeof $getSelection>): {
  start: number;
  end: number;
} | null {
  if (!$isRangeSelection(selection)) {
    return null;
  }
  const anchorNode = selection.anchor.getNode();
  const focusNode = selection.focus.getNode();
  const anchorOffset = getExpandedAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  const focusOffset = getExpandedAbsoluteOffsetForPoint(focusNode, selection.focus.offset);
  return {
    start: Math.min(anchorOffset, focusOffset),
    end: Math.max(anchorOffset, focusOffset),
  };
}

function $selectionTouchesInlineToken(selection: ReturnType<typeof $getSelection>): boolean {
  if (!$isRangeSelection(selection)) {
    return false;
  }
  return selection.getNodes().some((node) => isComposerInlineTokenNode(node));
}

function $readSelectionOffsetFromEditorState(fallback: number): number {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return fallback;
  }
  const anchorNode = selection.anchor.getNode();
  const offset = getAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  const composerLength = $getComposerRootLength();
  return Math.max(0, Math.min(offset, composerLength));
}

function $readExpandedSelectionOffsetFromEditorState(fallback: number): number {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return fallback;
  }
  const anchorNode = selection.anchor.getNode();
  const offset = getExpandedAbsoluteOffsetForPoint(anchorNode, selection.anchor.offset);
  const expandedLength = $getRoot().getTextContent().length;
  return Math.max(0, Math.min(offset, expandedLength));
}

function $appendTextWithLineBreaks(parent: ElementNode, text: string): void {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.length > 0) {
      parent.append($createTextNode(line));
    }
    if (index < lines.length - 1) {
      parent.append($createLineBreakNode());
    }
  }
}

function $setComposerEditorPrompt(
  prompt: string,
  terminalContexts: ReadonlyArray<TerminalContextDraft>,
  skillMetadata: ReadonlyMap<string, ComposerSkillMetadata>,
): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  root.append(paragraph);

  const segments = splitPromptIntoComposerSegments(prompt, terminalContexts);
  for (const segment of segments) {
    if (segment.type === "mention") {
      paragraph.append($createComposerMentionNodeFromToken(segment));
      continue;
    }
    if (segment.type === "skill") {
      const metadata = skillMetadata.get(segment.name);
      paragraph.append(
        $createComposerSkillNode(
          segment.name,
          metadata?.label ?? formatProviderSkillDisplayName({ name: segment.name }),
          metadata?.description ?? null,
        ),
      );
      continue;
    }
    if (segment.type === "terminal-context") {
      if (segment.context) {
        paragraph.append($createComposerTerminalContextNode(segment.context));
      }
      continue;
    }
    $appendTextWithLineBreaks(paragraph, segment.text);
  }
}

function collectTerminalContextIds(node: LexicalNode): string[] {
  if (node instanceof ComposerTerminalContextNode) {
    return [node.__context.id];
  }
  if ($isElementNode(node)) {
    return node.getChildren().flatMap((child) => collectTerminalContextIds(child));
  }
  return [];
}

export interface ComposerPromptEditorHandle {
  blur: () => void;
  focus: () => void;
  focusAt: (cursor: number) => void;
  focusAtEnd: () => void;
  readSnapshot: () => {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
  };
}

interface ComposerPromptEditorProps {
  value: string;
  cursor: number;
  /** Where the chat being written in lives; chat and project mentions resolve here. */
  environmentId?: EnvironmentId | null;
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  skills: ReadonlyArray<ServerProviderSkill>;
  /** The provider's slash commands; a message that opens with one shows it as a link. */
  providerSlashCommands?: ReadonlyArray<ServerProviderSlashCommand>;
  disabled: boolean;
  placeholder: string;
  className?: string;
  ariaDescribedBy?: string | undefined;
  ariaInvalid?: boolean | undefined;
  onRemoveTerminalContext: (contextId: string) => void;
  onChange: (
    nextValue: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    terminalContextIds: string[],
  ) => void;
  onTextPresenceChange?: (hasText: boolean) => void;
  onCommandKeyDown?: (
    key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab",
    event: KeyboardEvent,
  ) => boolean;
  onPaste: React.ClipboardEventHandler<HTMLElement>;
  editorRef: React.RefObject<ComposerPromptEditorHandle | null>;
}

export function ComposerFollowUpSuggestion(props: { suggestion: string; onAccept: () => void }) {
  return (
    <div
      data-testid="composer-follow-up-suggestion"
      className="mb-2 flex min-w-0 items-start gap-2 rounded-lg border border-border/60 bg-muted/35 px-2.5 py-2"
    >
      <div
        role="region"
        aria-label="Suggested reply"
        tabIndex={0}
        data-chat-composer-scroll-container="true"
        className="max-h-24 min-w-0 flex-1 touch-pan-y overflow-y-auto overscroll-y-contain whitespace-pre-wrap wrap-break-word text-[14px] leading-relaxed text-muted-foreground select-text [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {props.suggestion}
      </div>
      <button
        type="button"
        aria-label="Use this suggestion"
        title="Use this suggestion (Tab from the end of the draft)"
        className="relative inline-flex min-h-6 shrink-0 items-center rounded-md border border-border/80 px-2 py-0.5 text-xs font-medium text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onMouseDown={(event) => event.preventDefault()}
        onClick={props.onAccept}
      >
        Use suggestion
      </button>
    </div>
  );
}

const NO_PROVIDER_SLASH_COMMANDS: ReadonlyArray<ServerProviderSlashCommand> = [];
const NATIVE_COMPOSER_MIN_HEIGHT_PX = 70;

function ComposerEditorViewport({ children }: { readonly children: React.ReactNode }) {
  return (
    <div
      className="max-h-50 touch-pan-y overflow-y-auto overscroll-y-contain"
      data-chat-composer-scroll-container="true"
    >
      <div className="relative grid grid-cols-1">{children}</div>
    </div>
  );
}

function currentBrowserNeedsNativeComposer(): boolean {
  if (typeof navigator === "undefined") return false;
  return shouldUseNativeIOSComposer({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints,
  });
}

/**
 * Mobile WebKit does not expose iOS keyboard dictation as a composition and
 * Lexical's contenteditable event interception also takes ownership away from
 * Safari's native selection gestures. Keep this input DOM-owned: React never
 * writes a controlled `value` during typing, dictation, autocorrect, selection,
 * long-press paste, or caret dragging.
 */
function NativeIOSComposerPromptEditor(props: ComposerPromptEditorProps) {
  const {
    value,
    cursor,
    terminalContexts,
    providerSlashCommands = NO_PROVIDER_SLASH_COMMANDS,
    disabled,
    placeholder,
    className,
    onRemoveTerminalContext,
    onChange,
    onTextPresenceChange,
    onCommandKeyDown,
    onPaste,
    editorRef,
  } = props;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const nativeProjection = useMemo(() => projectNativeComposerPrompt(value), [value]);
  // Use the accepted draft for the overlays even when an older prop echo arrives.
  const [displayedProjection, setDisplayedProjection] = useState(nativeProjection);
  const nativeText = displayedProjection.text;
  const hasInlineMentions = displayedProjection.spans.some(
    (span) => span.kind === "chat" || span.kind === "project",
  );
  const slashCommandOverlay = useNativeComposerSlashCommandOverlay({
    text: nativeText,
    commands: providerSlashCommands,
  });
  const onChangeRef = useRef(onChange);
  const emittedEchoesRef = useRef<readonly ComposerEmittedEcho[]>([]);
  const snapshotRef = useRef({
    value,
    cursor: clampCollapsedComposerCursor(value, cursor),
    expandedCursor: expandCollapsedComposerCursor(
      value,
      clampCollapsedComposerCursor(value, cursor),
    ),
    terminalContextIds: terminalContexts.map((context) => context.id),
  });
  const terminalContextsSignature = terminalContextSignature(terminalContexts);
  const terminalContextsSignatureRef = useRef(terminalContextsSignature);
  const showsPlaceholder = nativeText.length === 0 && terminalContexts.length === 0;

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const resizeTextarea = useCallback((element: HTMLTextAreaElement) => {
    element.style.height = "auto";
    const nextHeight = Math.max(NATIVE_COMPOSER_MIN_HEIGHT_PX, element.scrollHeight);
    element.style.height = `${String(nextHeight)}px`;
  }, []);

  const readSelectionExpandedOffset = useCallback(
    (element: HTMLTextAreaElement, prompt: string): number => {
      const nativeOffset =
        element.selectionDirection === "backward"
          ? (element.selectionStart ?? 0)
          : (element.selectionEnd ?? element.value.length);
      return nativeComposerOffsetToPromptOffset(prompt, nativeOffset);
    },
    [],
  );

  const emitTextareaSnapshot = useCallback(
    (element: HTMLTextAreaElement, textChanged: boolean, isComposing = false) => {
      const previous = snapshotRef.current;
      const edit = textChanged
        ? mergeNativeComposerText(previous.value, element.value, element.selectionEnd)
        : null;
      const nextValue = edit?.prompt ?? previous.value;
      if (edit?.correction) {
        // Let the IME finish before replacing an edit that crosses a chip.
        if (isComposing) return;
        element.value = edit.correction.text;
        element.setSelectionRange(edit.correction.cursor, edit.correction.cursor);
      }
      if (textChanged) {
        resizeTextarea(element);
        if (nextValue !== previous.value)
          setDisplayedProjection(projectNativeComposerPrompt(nextValue));
      }
      const nextExpandedCursor = readSelectionExpandedOffset(element, nextValue);
      const nextCursor = collapseExpandedComposerCursor(nextValue, nextExpandedCursor);
      const terminalContextIds = terminalContexts.map((context) => context.id);
      if (
        previous.value === nextValue &&
        previous.cursor === nextCursor &&
        previous.expandedCursor === nextExpandedCursor &&
        previous.terminalContextIds.length === terminalContextIds.length &&
        previous.terminalContextIds.every((id, index) => id === terminalContextIds[index])
      ) {
        return;
      }
      snapshotRef.current = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        terminalContextIds,
      };
      if (textChanged) {
        emittedEchoesRef.current = rememberComposerEmittedValue(
          emittedEchoesRef.current,
          nextValue,
          performance.now(),
        );
      }
      onTextPresenceChange?.(element.value.trim().length > 0);
      const cursorAdjacentToMention =
        isCollapsedCursorAdjacentToInlineToken(nextValue, nextCursor, "left") ||
        isCollapsedCursorAdjacentToInlineToken(nextValue, nextCursor, "right");
      onChangeRef.current(
        nextValue,
        nextCursor,
        nextExpandedCursor,
        cursorAdjacentToMention,
        terminalContextIds,
      );
    },
    [onTextPresenceChange, readSelectionExpandedOffset, resizeTextarea, terminalContexts],
  );

  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    const previous = snapshotRef.current;
    const normalizedCursor = clampCollapsedComposerCursor(value, cursor);
    const contextsChanged = terminalContextsSignatureRef.current !== terminalContextsSignature;
    const staleEcho = isComposerStaleEcho({
      history: emittedEchoesRef.current,
      incomingValue: value,
      snapshotValue: previous.value,
      now: performance.now(),
    });

    if (staleEcho && !contextsChanged) return;
    if (value !== previous.value) emittedEchoesRef.current = NO_EMITTED_ECHOES;

    const nextExpandedCursor = expandCollapsedComposerCursor(value, normalizedCursor);
    const nextNativeText = nativeProjection.text;
    const visibleTextChanged = element.value !== nextNativeText;
    snapshotRef.current = {
      value,
      cursor: normalizedCursor,
      expandedCursor: nextExpandedCursor,
      terminalContextIds: terminalContexts.map((context) => context.id),
    };
    terminalContextsSignatureRef.current = terminalContextsSignature;

    setDisplayedProjection(nativeProjection);
    if (visibleTextChanged) {
      element.value = nextNativeText;
      const nativeCursor = promptOffsetToNativeComposerOffset(value, nextExpandedCursor);
      element.setSelectionRange(nativeCursor, nativeCursor);
    }
    onTextPresenceChange?.(nextNativeText.trim().length > 0);
    // Selection updates also render this effect. Toggling height to "auto"
    // during a native selection drag changes the geometry under Safari's
    // handles, even though the text has not changed.
    if (visibleTextChanged || element.style.height === "") resizeTextarea(element);
  }, [
    cursor,
    nativeProjection,
    onTextPresenceChange,
    resizeTextarea,
    terminalContexts,
    terminalContextsSignature,
    value,
  ]);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      resizeTextarea(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [resizeTextarea]);

  const focusAt = useCallback((nextCursor: number) => {
    const element = textareaRef.current;
    if (!element) return;
    const snapshot = snapshotRef.current;
    const boundedCursor = clampCollapsedComposerCursor(snapshot.value, nextCursor);
    const expandedCursor = expandCollapsedComposerCursor(snapshot.value, boundedCursor);
    const nativeCursor = promptOffsetToNativeComposerOffset(snapshot.value, expandedCursor);
    element.focus({ preventScroll: true });
    element.setSelectionRange(nativeCursor, nativeCursor);
    snapshotRef.current = { ...snapshot, cursor: boundedCursor, expandedCursor };
  }, []);

  const readSnapshot = useCallback(() => {
    const element = textareaRef.current;
    if (!element) return snapshotRef.current;
    const snapshot = snapshotRef.current;
    const edit = mergeNativeComposerText(snapshot.value, element.value, element.selectionEnd);
    const nextValue = edit.prompt;
    const expandedCursor = edit.correction
      ? nativeComposerOffsetToPromptOffset(nextValue, edit.correction.cursor)
      : readSelectionExpandedOffset(element, nextValue);
    const nextSnapshot = {
      value: nextValue,
      cursor: collapseExpandedComposerCursor(nextValue, expandedCursor),
      expandedCursor,
      terminalContextIds: terminalContexts.map((context) => context.id),
    };
    snapshotRef.current = nextSnapshot;
    return nextSnapshot;
  }, [readSelectionExpandedOffset, terminalContexts]);

  useImperativeHandle(
    editorRef,
    () => ({
      blur: () => textareaRef.current?.blur(),
      focus: () => focusAt(snapshotRef.current.cursor),
      focusAt,
      focusAtEnd: () => {
        const snapshot = snapshotRef.current;
        focusAt(collapseExpandedComposerCursor(snapshot.value, snapshot.value.length));
      },
      readSnapshot,
    }),
    [focusAt, readSnapshot],
  );

  return (
    <div className="relative" data-composer-prompt-editor="true" data-native-ios-editor="true">
      {terminalContexts.length > 0 ? (
        <div className="mb-2 flex flex-wrap gap-1.5" data-native-composer-contexts="true">
          {terminalContexts.map((context) => (
            <span
              key={context.id}
              className={cn(
                "inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-accent/40 px-1.5 py-0.5 text-[12px] font-medium leading-tight text-foreground",
                isTerminalContextExpired(context) &&
                  "border-destructive/35 bg-destructive/8 text-destructive",
              )}
            >
              <span className="truncate">{formatTerminalContextLabel(context)}</span>
              <button
                type="button"
                className="relative inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={`Remove ${formatTerminalContextLabel(context)}`}
                onClick={() => onRemoveTerminalContext(context.id)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {/* Keep the native input for keyboard and selection, but pan the whole
          editor viewport so WebKit scrolls the text and its overlays together. */}
      <ComposerEditorViewport>
        {hasInlineMentions ? (
          <div
            aria-hidden="true"
            data-native-composer-inline-mentions="true"
            className={cn(
              "pointer-events-none absolute inset-x-0 top-0 overflow-hidden whitespace-pre-wrap wrap-break-word text-[16px] leading-relaxed text-transparent select-none",
              className,
            )}
          >
            {displayedProjection.spans.map((span) => {
              const text = nativeText.slice(span.nativeStart, span.nativeEnd);
              if (span.kind === "text" || span.kind === "terminal") return text;
              return (
                <span
                  key={span.start}
                  data-composer-reference-kind={span.kind}
                  className="box-decoration-clone rounded bg-accent/60"
                >
                  {text}
                </span>
              );
            })}
            {/* Retain the textarea's final blank line when it ends in a newline. */}
            {"​"}
          </div>
        ) : null}
        {slashCommandOverlay.overlay(className)}
        {showsPlaceholder ? (
          // Drawn here rather than through the textarea's placeholder: Safari
          // on iOS can leave the box blank after a sent message clears it.
          <div
            aria-hidden="true"
            data-testid="composer-placeholder"
            className={cn(
              "pointer-events-none col-start-1 row-start-1 min-w-0 overflow-hidden whitespace-pre-wrap wrap-break-word text-[16px] leading-relaxed text-muted-foreground select-none",
              className,
              "pe-8",
            )}
          >
            {placeholder}
          </div>
        ) : null}
        {/* No `defaultValue`. React rewrites a textarea's default text on
            every update, and text filled into a box nobody has typed in yet
            (a used suggestion) arrived that way, so the field stayed "not
            dirty". iOS WebKit then reset the caret to the start on every
            render, so a tap could not move it. The layout effect above
            writes `value`, which marks the field dirty. */}
        <textarea
          ref={textareaRef}
          disabled={disabled}
          aria-label="Message composer"
          aria-placeholder={placeholder || undefined}
          aria-describedby={props.ariaDescribedBy}
          aria-invalid={props.ariaInvalid || undefined}
          data-testid="composer-editor"
          autoCapitalize="sentences"
          autoCorrect="on"
          spellCheck
          {...NO_INLINE_PREDICTIONS}
          rows={1}
          className={cn(
            "relative col-start-1 row-start-1 block min-h-17.5 w-full min-w-0 self-start resize-none overflow-hidden whitespace-pre-wrap wrap-break-word bg-transparent text-[16px] leading-relaxed text-foreground outline-none touch-auto",
            slashCommandOverlay.active && "text-transparent caret-foreground",
            className,
            // Keeps the hint clear of the emoji button floating at the top right.
            nativeText.length === 0 && "pe-8",
          )}
          onInput={(event) =>
            emitTextareaSnapshot(
              event.currentTarget,
              true,
              "isComposing" in event.nativeEvent && event.nativeEvent.isComposing === true,
            )
          }
          onCompositionEnd={(event) => emitTextareaSnapshot(event.currentTarget, true)}
          onClick={(event) => slashCommandOverlay.onClick(event)}
          onSelect={(event) => emitTextareaSnapshot(event.currentTarget, false)}
          onKeyDown={(event) => {
            if (
              event.key !== "ArrowDown" &&
              event.key !== "ArrowUp" &&
              event.key !== "Enter" &&
              event.key !== "Tab"
            ) {
              return;
            }
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (onCommandKeyDown?.(event.key, event.nativeEvent)) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          onPaste={(event) => {
            onPaste(event);
            if (
              event.defaultPrevented ||
              event.clipboardData.files.length > 0 ||
              !props.environmentId
            ) {
              return;
            }
            // A copied chat id pastes as that chat's mention, as in the
            // desktop editor.
            const link = environmentThreadShells.chatLinkForPastedId(
              appAtomRegistry,
              props.environmentId,
              event.clipboardData.getData("text/plain"),
            );
            if (link === null) return;
            event.preventDefault();
            const element = event.currentTarget;
            const prompt = readSnapshot().value;
            const start = nativeComposerOffsetToPromptOffset(prompt, element.selectionStart);
            const end = nativeComposerOffsetToPromptOffset(prompt, element.selectionEnd);
            const precedingChar = prompt.slice(start - 1, start);
            const inserted = `${precedingChar.length > 0 && !/\s/.test(precedingChar) ? " " : ""}${link} `;
            const nextPrompt = prompt.slice(0, start) + inserted + prompt.slice(end);
            const nextCursor = start + inserted.length;
            // echo-exempt: the paste was cancelled, so the textarea does not
            // hold this text yet. The prop coming back must rewrite it.
            onChangeRef.current(
              nextPrompt,
              collapseExpandedComposerCursor(nextPrompt, nextCursor),
              nextCursor,
              true,
              snapshotRef.current.terminalContextIds,
            );
          }}
        />
      </ComposerEditorViewport>
      {slashCommandOverlay.infoPopover}
    </div>
  );
}

function ComposerCommandKeyPlugin(props: {
  onCommandKeyDown?: (
    key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab",
    event: KeyboardEvent,
  ) => boolean;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const handleCommand = (
      key: "ArrowDown" | "ArrowUp" | "Enter" | "Tab",
      event: KeyboardEvent | null,
    ): boolean => {
      if (!props.onCommandKeyDown || !event) {
        return false;
      }

      if (key === "Enter" && (event.isComposing || event.keyCode === 229)) {
        event.stopPropagation();
        return true;
      }

      const handled = props.onCommandKeyDown(key, event);
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      }
      return handled;
    };

    const unregisterArrowDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => handleCommand("ArrowDown", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterArrowUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => handleCommand("ArrowUp", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => handleCommand("Enter", event),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => handleCommand("Tab", event),
      COMMAND_PRIORITY_HIGH,
    );

    return () => {
      unregisterArrowDown();
      unregisterArrowUp();
      unregisterEnter();
      unregisterTab();
    };
  }, [editor, props]);

  return null;
}

function ComposerInlineTokenArrowPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const unregisterLeft = editor.registerCommand(
      KEY_ARROW_LEFT_COMMAND,
      (event) => {
        let nextOffset: number | null = null;
        editor.getEditorState().read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
          const currentOffset = $readSelectionOffsetFromEditorState(0);
          if (currentOffset <= 0) return;
          const promptValue = $getRoot().getTextContent();
          if (!isCollapsedCursorAdjacentToInlineToken(promptValue, currentOffset, "left")) {
            return;
          }
          nextOffset = currentOffset - 1;
        });
        if (nextOffset === null) return false;
        const selectionOffset = nextOffset;
        event?.preventDefault();
        event?.stopPropagation();
        editor.update(() => {
          $setSelectionAtComposerOffset(selectionOffset);
        });
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterRight = editor.registerCommand(
      KEY_ARROW_RIGHT_COMMAND,
      (event) => {
        let nextOffset: number | null = null;
        editor.getEditorState().read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
          const currentOffset = $readSelectionOffsetFromEditorState(0);
          const composerLength = $getComposerRootLength();
          if (currentOffset >= composerLength) return;
          const promptValue = $getRoot().getTextContent();
          if (!isCollapsedCursorAdjacentToInlineToken(promptValue, currentOffset, "right")) {
            return;
          }
          nextOffset = currentOffset + 1;
        });
        if (nextOffset === null) return false;
        const selectionOffset = nextOffset;
        event?.preventDefault();
        event?.stopPropagation();
        editor.update(() => {
          $setSelectionAtComposerOffset(selectionOffset);
        });
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    return () => {
      unregisterLeft();
      unregisterRight();
    };
  }, [editor]);

  return null;
}

function ComposerHomeEndKeyPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerCommand(
      KEY_DOWN_COMMAND,
      (event) => {
        if (!isMacPlatform(navigator.platform)) {
          return false;
        }
        if (event.key !== "Home" && event.key !== "End") {
          return false;
        }
        if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) {
          return false;
        }

        const rootElement = editor.getRootElement();
        const selection = window.getSelection();
        const anchorNode = selection?.anchorNode;
        if (!rootElement || !selection || !anchorNode || !rootElement.contains(anchorNode)) {
          return false;
        }
        if (selection.rangeCount === 0 || typeof selection.modify !== "function") {
          return false;
        }

        event.preventDefault();
        event.stopPropagation();

        selection.modify(
          event.shiftKey ? "extend" : "move",
          event.key === "Home" ? "backward" : "forward",
          "lineboundary",
        );
        editor.update(() => {
          $setSelection($createRangeSelectionFromDom(selection, editor));
        });
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor]);

  return null;
}

function ComposerInlineTokenSelectionNormalizePlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      let afterOffset: number | null = null;
      editorState.read(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
        const anchorNode = selection.anchor.getNode();
        if (!isComposerInlineTokenNode(anchorNode)) return;
        if (selection.anchor.offset === 0) return;
        const beforeOffset = getAbsoluteOffsetForPoint(anchorNode, 0);
        afterOffset = beforeOffset + 1;
      });
      if (afterOffset !== null) {
        queueMicrotask(() => {
          editor.update(() => {
            $setSelectionAtComposerOffset(afterOffset!);
          });
        });
      }
    });
  }, [editor]);

  return null;
}

function ComposerInlineTokenBackspacePlugin() {
  const [editor] = useLexicalComposerContext();
  const { onRemoveTerminalContext } = use(ComposerTerminalContextActionsContext);

  useEffect(() => {
    return editor.registerCommand(
      KEY_BACKSPACE_COMMAND,
      (event) => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
          return false;
        }

        const anchorNode = selection.anchor.getNode();
        const selectionOffset = $readSelectionOffsetFromEditorState(0);
        const removeInlineTokenNode = (candidate: unknown): boolean => {
          if (!isComposerInlineTokenNode(candidate)) {
            return false;
          }
          const tokenStart = getAbsoluteOffsetForPoint(candidate, 0);
          candidate.remove();
          if (candidate instanceof ComposerTerminalContextNode) {
            onRemoveTerminalContext(candidate.__context.id);
            $setSelectionAtComposerOffset(selectionOffset);
          } else {
            $setSelectionAtComposerOffset(tokenStart);
          }
          event?.preventDefault();
          return true;
        };
        if (removeInlineTokenNode(anchorNode)) {
          return true;
        }

        if ($isTextNode(anchorNode)) {
          if (selection.anchor.offset > 0) {
            return false;
          }
          if (removeInlineTokenNode(anchorNode.getPreviousSibling())) {
            return true;
          }
          const parent = anchorNode.getParent();
          if ($isElementNode(parent)) {
            const index = anchorNode.getIndexWithinParent();
            if (index > 0 && removeInlineTokenNode(parent.getChildAtIndex(index - 1))) {
              return true;
            }
          }
          return false;
        }

        if ($isElementNode(anchorNode)) {
          const childIndex = selection.anchor.offset - 1;
          if (childIndex >= 0 && removeInlineTokenNode(anchorNode.getChildAtIndex(childIndex))) {
            return true;
          }
        }

        return false;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor, onRemoveTerminalContext]);

  return null;
}

/**
 * Chips render as non-editable decorators, so the browser never paints the
 * native text selection over them; without help, a selection spanning chips
 * is only visible in the slivers between them. Mirror the selection onto the
 * chips with a data attribute the stylesheet turns into a highlight overlay.
 */
function ComposerChipSelectionPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    let selectedKeys = new Set<string>();
    // Lexical keeps the range selection on blur without emitting an update,
    // so focus is tracked separately; while blurred the native highlight is
    // gone and the mirrored one has to go with it.
    let hasFocus = editor.getRootElement() === document.activeElement;

    const applyKeys = (nextKeys: Set<string>) => {
      for (const key of selectedKeys) {
        if (!nextKeys.has(key)) {
          editor.getElementByKey(key)?.removeAttribute("data-composer-chip-selected");
        }
      }
      for (const key of nextKeys) {
        editor.getElementByKey(key)?.setAttribute("data-composer-chip-selected", "true");
      }
      selectedKeys = nextKeys;
    };

    const readSelectedKeys = () => {
      const nextKeys = new Set<string>();
      editor.getEditorState().read(() => {
        const selection = $getSelection();
        if ($isRangeSelection(selection) && !selection.isCollapsed()) {
          for (const node of selection.getNodes()) {
            if (node instanceof DecoratorNode) {
              nextKeys.add(node.getKey());
            }
          }
        }
      });
      return nextKeys;
    };

    const unregisterUpdate = editor.registerUpdateListener(() => {
      applyKeys(hasFocus ? readSelectedKeys() : new Set());
    });
    const unregisterFocus = editor.registerCommand(
      FOCUS_COMMAND,
      () => {
        hasFocus = true;
        applyKeys(readSelectedKeys());
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    const unregisterBlur = editor.registerCommand(
      BLUR_COMMAND,
      () => {
        hasFocus = false;
        applyKeys(new Set());
        return false;
      },
      COMMAND_PRIORITY_LOW,
    );
    return () => {
      unregisterUpdate();
      unregisterFocus();
      unregisterBlur();
    };
  }, [editor]);

  return null;
}

function ComposerInlineTokenPastePlugin() {
  const environmentId = use(ComposerReferenceEnvironmentContext);
  const [editor] = useLexicalComposerContext();

  useEffect(
    () =>
      registerComposerInlineTokenPaste(editor, {
        resolvePastedChatLink: (text) =>
          environmentId
            ? environmentThreadShells.chatLinkForPastedId(appAtomRegistry, environmentId, text)
            : null,
        createMentionNode: $createComposerMentionNodeFromToken,
        getExpandedAbsoluteOffsetForPoint,
      }),
    [editor, environmentId],
  );

  return null;
}

function ComposerSurroundSelectionPlugin(props: {
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  skills: ReadonlyArray<ServerProviderSkill>;
}) {
  const [editor] = useLexicalComposerContext();
  const terminalContextsRef = useRef(props.terminalContexts);
  const skillMetadataRef = useRef(skillMetadataByName(props.skills));
  const pendingSurroundSelectionRef = useRef<{
    value: string;
    expandedStart: number;
    expandedEnd: number;
  } | null>(null);
  const pendingDeadKeySelectionRef = useRef<{
    value: string;
    expandedStart: number;
    expandedEnd: number;
  } | null>(null);

  useEffect(() => {
    terminalContextsRef.current = props.terminalContexts;
  }, [props.terminalContexts]);

  useEffect(() => {
    skillMetadataRef.current = skillMetadataByName(props.skills);
  }, [props.skills]);

  const applySurroundInsertion = useEffectEvent((inputData: string): boolean => {
    const surroundCloseSymbol = SURROUND_SYMBOLS_MAP.get(inputData);
    const pendingSurroundSelection = pendingSurroundSelectionRef.current;
    if (!surroundCloseSymbol) {
      pendingSurroundSelectionRef.current = null;
      return false;
    }

    let handled = false;
    editor.update(() => {
      const selectionSnapshot =
        pendingSurroundSelection ??
        (() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || selection.isCollapsed()) {
            return null;
          }
          if ($selectionTouchesInlineToken(selection)) {
            return null;
          }
          const range = getSelectionRangeForExpandedComposerOffsets(selection);
          if (!range || range.start === range.end) {
            return null;
          }
          const value = $getRoot().getTextContent();
          if (selectionTouchesMentionBoundary(value, range.start, range.end)) {
            return null;
          }
          return {
            value,
            expandedStart: range.start,
            expandedEnd: range.end,
          };
        })();

      if (!selectionSnapshot || !surroundCloseSymbol) {
        return;
      }

      const selectedText = selectionSnapshot.value.slice(
        selectionSnapshot.expandedStart,
        selectionSnapshot.expandedEnd,
      );
      const nextValue = `${selectionSnapshot.value.slice(0, selectionSnapshot.expandedStart)}${inputData}${selectedText}${surroundCloseSymbol}${selectionSnapshot.value.slice(selectionSnapshot.expandedEnd)}`;
      $setComposerEditorPrompt(nextValue, terminalContextsRef.current, skillMetadataRef.current);
      const selectionStart = collapseExpandedComposerCursor(
        nextValue,
        selectionSnapshot.expandedStart,
      );
      $setSelectionRangeAtComposerOffsets(
        selectionStart + inputData.length,
        selectionStart + inputData.length + selectedText.length,
      );
      handled = true;
      pendingSurroundSelectionRef.current = null;
    });

    return handled;
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (pendingDeadKeySelectionRef.current) {
        if (event.key === "Dead" || event.key === " " || event.code === "Space") {
          return;
        }
        pendingDeadKeySelectionRef.current = null;
      }

      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey) {
        pendingSurroundSelectionRef.current = null;
        pendingDeadKeySelectionRef.current = null;
        return;
      }

      editor.getEditorState().read(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || selection.isCollapsed()) {
          pendingSurroundSelectionRef.current = null;
          pendingDeadKeySelectionRef.current = null;
          return;
        }
        if ($selectionTouchesInlineToken(selection)) {
          pendingSurroundSelectionRef.current = null;
          pendingDeadKeySelectionRef.current = null;
          return;
        }
        const range = getSelectionRangeForExpandedComposerOffsets(selection);
        if (!range || range.start === range.end) {
          pendingSurroundSelectionRef.current = null;
          pendingDeadKeySelectionRef.current = null;
          return;
        }
        const value = $getRoot().getTextContent();
        if (selectionTouchesMentionBoundary(value, range.start, range.end)) {
          pendingSurroundSelectionRef.current = null;
          pendingDeadKeySelectionRef.current = null;
          return;
        }
        const snapshot = {
          value,
          expandedStart: range.start,
          expandedEnd: range.end,
        };
        pendingSurroundSelectionRef.current = snapshot;
        pendingDeadKeySelectionRef.current = null;
      });
    };

    const onBeforeInput = (event: InputEvent) => {
      if (
        event.inputType === "insertCompositionText" &&
        event.data === "`" &&
        BACKTICK_SURROUND_CLOSE_SYMBOL !== null &&
        pendingSurroundSelectionRef.current
      ) {
        pendingDeadKeySelectionRef.current = pendingSurroundSelectionRef.current;
        return;
      }

      if (pendingDeadKeySelectionRef.current) {
        return;
      }

      if (event.inputType === "insertCompositionText") {
        return;
      }

      if (typeof event.data !== "string") {
        pendingSurroundSelectionRef.current = null;
        return;
      }
      const inputData = event.inputType === "insertText" ? event.data : null;
      if (!inputData || inputData.length !== 1) {
        pendingSurroundSelectionRef.current = null;
        return;
      }
      if (!applySurroundInsertion(inputData)) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    const tryApplyDeadKeyBacktickSurround = (options?: { finalAttempt?: boolean }) => {
      queueMicrotask(() => {
        editor.update(
          () => {
            const pendingDeadKeySelection = pendingDeadKeySelectionRef.current;
            if (!pendingDeadKeySelection) {
              return;
            }

            const currentValue = $getRoot().getTextContent();
            const backtickCloseSymbol = BACKTICK_SURROUND_CLOSE_SYMBOL;
            if (backtickCloseSymbol === null) {
              pendingDeadKeySelectionRef.current = null;
              return;
            }

            const expectedResolvedValue = `${pendingDeadKeySelection.value.slice(0, pendingDeadKeySelection.expandedStart)}\`${pendingDeadKeySelection.value.slice(pendingDeadKeySelection.expandedEnd)}`;
            if (currentValue !== expectedResolvedValue) {
              if (options?.finalAttempt) {
                pendingSurroundSelectionRef.current = null;
                pendingDeadKeySelectionRef.current = null;
              }
              return;
            }

            const selectedText = pendingDeadKeySelection.value.slice(
              pendingDeadKeySelection.expandedStart,
              pendingDeadKeySelection.expandedEnd,
            );
            const replacementStart = collapseExpandedComposerCursor(
              currentValue,
              pendingDeadKeySelection.expandedStart,
            );
            $setSelectionRangeAtComposerOffsets(replacementStart, replacementStart + 1);
            const replacementSelection = $getSelection();
            if (!$isRangeSelection(replacementSelection)) {
              pendingSurroundSelectionRef.current = null;
              pendingDeadKeySelectionRef.current = null;
              return;
            }
            replacementSelection.insertText(`\`${selectedText}${backtickCloseSymbol}`);
            $setSelectionRangeAtComposerOffsets(
              replacementStart + 1,
              replacementStart + 1 + selectedText.length,
            );
            pendingSurroundSelectionRef.current = null;
            pendingDeadKeySelectionRef.current = null;
          },
          { tag: HISTORY_MERGE_TAG },
        );
      });
    };

    const onInput = (event: Event) => {
      const inputEvent = event as InputEvent;
      if (
        inputEvent.inputType === "insertText" ||
        inputEvent.inputType === "insertCompositionText"
      ) {
        tryApplyDeadKeyBacktickSurround();
      }
    };

    const onCompositionEnd = () => {
      tryApplyDeadKeyBacktickSurround({ finalAttempt: true });
    };

    let activeRootElement: HTMLElement | null = null;
    const unregisterRootListener = editor.registerRootListener((rootElement, prevRootElement) => {
      prevRootElement?.removeEventListener("keydown", onKeyDown);
      prevRootElement?.removeEventListener("beforeinput", onBeforeInput, true);
      prevRootElement?.removeEventListener("input", onInput);
      prevRootElement?.removeEventListener("compositionend", onCompositionEnd);
      rootElement?.addEventListener("keydown", onKeyDown);
      rootElement?.addEventListener("beforeinput", onBeforeInput, true);
      rootElement?.addEventListener("input", onInput);
      rootElement?.addEventListener("compositionend", onCompositionEnd);
      activeRootElement = rootElement;
    });

    return () => {
      if (activeRootElement) {
        activeRootElement.removeEventListener("keydown", onKeyDown);
        activeRootElement.removeEventListener("beforeinput", onBeforeInput, true);
        activeRootElement.removeEventListener("input", onInput);
        activeRootElement.removeEventListener("compositionend", onCompositionEnd);
      }
      unregisterRootListener();
    };
  }, [editor]);

  return null;
}

function ComposerPromptEditorInner({
  value,
  cursor,
  terminalContexts,
  skills,
  providerSlashCommands = NO_PROVIDER_SLASH_COMMANDS,
  disabled,
  placeholder,
  className,
  ariaDescribedBy,
  ariaInvalid,
  onRemoveTerminalContext,
  onChange,
  onTextPresenceChange,
  onCommandKeyDown,
  onPaste,
  editorRef,
}: ComposerPromptEditorProps) {
  const [editor] = useLexicalComposerContext();
  const onChangeRef = useRef(onChange);
  const initialCursor = clampCollapsedComposerCursor(value, cursor);
  const terminalContextsSignature = terminalContextSignature(terminalContexts);
  const terminalContextsSignatureRef = useRef(terminalContextsSignature);
  const skillsSignature = skillSignature(skills);
  const skillsSignatureRef = useRef(skillsSignature);
  const skillMetadataRef = useRef(skillMetadataByName(skills));
  const snapshotRef = useRef({
    value,
    cursor: initialCursor,
    expandedCursor: expandCollapsedComposerCursor(value, initialCursor),
    terminalContextIds: terminalContexts.map((context) => context.id),
  });
  const isApplyingControlledUpdateRef = useRef(false);
  // Tracks whether an input method (macOS dictation, an IME, autocorrect) is
  // currently mid-edit. See composerDictationSync for why that blocks
  // controlled write-backs.
  const dictationRef = useRef({ composing: false, settleUntil: 0 });
  // Values this editor recently sent upward. iOS keyboard dictation commits
  // words directly instead of opening a composition, so there is no event that
  // marks it as in flight; recognising our own echo does not need one.
  const emittedEchoesRef = useRef<readonly ComposerEmittedEcho[]>([]);
  // Set when a controlled write-back was skipped because dictation was active,
  // so the settle-window re-run knows to resolve the divergence rather than
  // blindly applying a stale value.
  const dictationFlushPendingRef = useRef(false);
  const [dictationSettleEpoch, setDictationSettleEpoch] = useState(0);
  const terminalContextActions = useMemo(
    () => ({ onRemoveTerminalContext }),
    [onRemoveTerminalContext],
  );

  const isDictating = useCallback(
    () => dictationRef.current.composing || performance.now() < dictationRef.current.settleUntil,
    [],
  );

  /** Push the editor's live content up to the parent, making it authoritative. */
  const adoptEditorStateUpward = useCallback(() => {
    editor.getEditorState().read(() => {
      const nextValue = $getRoot().getTextContent();
      const nextCursor = clampCollapsedComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(snapshotRef.current.cursor),
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(snapshotRef.current.expandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      snapshotRef.current = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        terminalContextIds,
      };
      emittedEchoesRef.current = rememberComposerEmittedValue(
        emittedEchoesRef.current,
        nextValue,
        performance.now(),
      );
      onChangeRef.current(nextValue, nextCursor, nextExpandedCursor, false, terminalContextIds);
    });
  }, [editor]);

  useEffect(() => {
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const endSettleWindow = () => {
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        // Re-run the controlled sync now that the input method has let go.
        setDictationSettleEpoch((epoch) => epoch + 1);
      }, COMPOSER_DICTATION_SETTLE_MS);
    };

    const onCompositionStart = () => {
      dictationRef.current.composing = true;
    };
    const onCompositionEnd = () => {
      dictationRef.current.composing = false;
      dictationRef.current.settleUntil = performance.now() + COMPOSER_DICTATION_SETTLE_MS;
      endSettleWindow();
    };
    // macOS delivers dictation's post-processing pass as a replacement that can
    // land just after compositionend, so it extends the window too.
    const replacingInputTypes: ReadonlySet<string> = new Set(COMPOSER_REPLACING_INPUT_TYPES);
    const onBeforeInputReplacement = (event: Event) => {
      const inputEvent = event as InputEvent;
      const inputType = inputEvent.inputType;
      if (!replacingInputTypes.has(inputType)) return;
      if (inputType === "insertReplacementText" || inputType === "insertFromComposition") {
        dictationRef.current.settleUntil = performance.now() + COMPOSER_DICTATION_SETTLE_MS;
        endSettleWindow();
      }

      // Runs in the capture phase, ahead of Lexical. By then the selection has
      // been widened to whatever the input method is revising, so an event that
      // carries no replacement text deletes that whole span and leaves its
      // spaces behind.
      const decision = resolveComposerBeforeInput({
        inputType,
        dataTransferText:
          inputEvent.dataTransfer === null ? null : inputEvent.dataTransfer.getData("text/plain"),
        data: inputEvent.data,
      });
      if (decision.kind === "allow") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (decision.kind === "block") return;
      editor.update(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection)) return;
        selection.insertText(decision.text);
      });
    };

    let attached: HTMLElement | null = null;
    const detach = (element: HTMLElement | null) => {
      element?.removeEventListener("compositionstart", onCompositionStart);
      element?.removeEventListener("compositionend", onCompositionEnd);
      element?.removeEventListener("beforeinput", onBeforeInputReplacement, true);
    };
    const unregister = editor.registerRootListener((rootElement, prevRootElement) => {
      detach(prevRootElement);
      rootElement?.addEventListener("compositionstart", onCompositionStart);
      rootElement?.addEventListener("compositionend", onCompositionEnd);
      rootElement?.addEventListener("beforeinput", onBeforeInputReplacement, true);
      attached = rootElement;
    });
    return () => {
      detach(attached);
      if (settleTimer !== null) clearTimeout(settleTimer);
      dictationRef.current = { composing: false, settleUntil: 0 };
      unregister();
    };
  }, [editor]);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useLayoutEffect(() => {
    skillMetadataRef.current = skillMetadataByName(skills);
  }, [skills]);

  useEffect(() => {
    editor.setEditable(!disabled);
  }, [disabled, editor]);

  useLayoutEffect(() => {
    const normalizedCursor = clampCollapsedComposerCursor(value, cursor);
    const previousSnapshot = snapshotRef.current;
    const contextsChanged = terminalContextsSignatureRef.current !== terminalContextsSignature;
    const skillsChanged = skillsSignatureRef.current !== skillsSignature;
    const rootElement = editor.getRootElement();
    const isFocused = Boolean(rootElement && document.activeElement === rootElement);

    const decision = resolveComposerControlledSync({
      incomingValue: value,
      incomingCursor: normalizedCursor,
      snapshotValue: previousSnapshot.value,
      snapshotCursor: previousSnapshot.cursor,
      contextsChanged,
      skillsChanged,
      isFocused,
      isDictating: isDictating(),
      isStaleEcho: isComposerStaleEcho({
        history: emittedEchoesRef.current,
        incomingValue: value,
        snapshotValue: previousSnapshot.value,
        now: performance.now(),
      }),
    });

    if (decision.kind === "skip") {
      return;
    }

    // An input method is mid-edit. Leave the editor and the snapshot alone so
    // the settle-window re-run re-evaluates against the real editor content.
    if (decision.kind === "defer") {
      dictationFlushPendingRef.current = true;
      return;
    }

    // Reaching here after dictation means props and editor diverged while the
    // input method held the text. The spoken text wins over the lagging echo.
    if (dictationFlushPendingRef.current) {
      dictationFlushPendingRef.current = false;
      const flush = resolveComposerDictationFlush({
        contextsChanged,
        skillsChanged,
        valueDiverged: previousSnapshot.value !== value,
      });
      if (flush.kind === "adopt-editor") {
        terminalContextsSignatureRef.current = terminalContextsSignature;
        skillsSignatureRef.current = skillsSignature;
        adoptEditorStateUpward();
        return;
      }
    }

    snapshotRef.current = {
      value,
      cursor: normalizedCursor,
      expandedCursor: expandCollapsedComposerCursor(value, normalizedCursor),
      terminalContextIds: terminalContexts.map((context) => context.id),
    };
    terminalContextsSignatureRef.current = terminalContextsSignature;
    skillsSignatureRef.current = skillsSignature;

    if (decision.rewrite && previousSnapshot.value !== value) {
      emittedEchoesRef.current = NO_EMITTED_ECHOES;
    }
    isApplyingControlledUpdateRef.current = true;
    editor.update(() => {
      if (decision.rewrite) {
        $setComposerEditorPrompt(value, terminalContexts, skillMetadataRef.current);
      }
      if (decision.setSelection) {
        $setSelectionAtComposerOffset(normalizedCursor);
      }
    });
    queueMicrotask(() => {
      isApplyingControlledUpdateRef.current = false;
    });
  }, [
    adoptEditorStateUpward,
    cursor,
    dictationSettleEpoch,
    editor,
    isDictating,
    skillsSignature,
    terminalContexts,
    terminalContextsSignature,
    value,
  ]);

  const focusAt = useCallback(
    (nextCursor: number) => {
      const rootElement = editor.getRootElement();
      if (!rootElement) return;
      const boundedCursor = clampCollapsedComposerCursor(snapshotRef.current.value, nextCursor);
      rootElement.focus({ preventScroll: true });
      editor.update(() => {
        $setSelectionAtComposerOffset(boundedCursor);
      });
      snapshotRef.current = {
        value: snapshotRef.current.value,
        cursor: boundedCursor,
        expandedCursor: expandCollapsedComposerCursor(snapshotRef.current.value, boundedCursor),
        terminalContextIds: snapshotRef.current.terminalContextIds,
      };
      emittedEchoesRef.current = rememberComposerEmittedValue(
        emittedEchoesRef.current,
        snapshotRef.current.value,
        performance.now(),
      );
      onChangeRef.current(
        snapshotRef.current.value,
        boundedCursor,
        snapshotRef.current.expandedCursor,
        false,
        snapshotRef.current.terminalContextIds,
      );
    },
    [editor],
  );

  const readSnapshot = useCallback((): {
    value: string;
    cursor: number;
    expandedCursor: number;
    terminalContextIds: string[];
  } => {
    let snapshot = snapshotRef.current;
    editor.getEditorState().read(() => {
      const nextValue = $getRoot().getTextContent();
      const fallbackCursor = clampCollapsedComposerCursor(nextValue, snapshotRef.current.cursor);
      const nextCursor = clampCollapsedComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(fallbackCursor),
      );
      const fallbackExpandedCursor = clampExpandedCursor(
        nextValue,
        snapshotRef.current.expandedCursor,
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(fallbackExpandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      snapshot = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        terminalContextIds,
      };
    });
    snapshotRef.current = snapshot;
    emittedEchoesRef.current = rememberComposerEmittedValue(
      emittedEchoesRef.current,
      snapshot.value,
      performance.now(),
    );
    return snapshot;
  }, [editor]);

  useImperativeHandle(
    editorRef,
    () => ({
      blur: () => {
        editor.getRootElement()?.blur();
      },
      focus: () => {
        focusAt(snapshotRef.current.cursor);
      },
      focusAt,
      focusAtEnd: () => {
        focusAt(
          collapseExpandedComposerCursor(
            snapshotRef.current.value,
            snapshotRef.current.value.length,
          ),
        );
      },
      readSnapshot,
    }),
    [editor, focusAt, readSnapshot],
  );

  const handleEditorChange = useCallback((editorState: EditorState) => {
    editorState.read(() => {
      const nextValue = $getRoot().getTextContent();
      const fallbackCursor = clampCollapsedComposerCursor(nextValue, snapshotRef.current.cursor);
      const nextCursor = clampCollapsedComposerCursor(
        nextValue,
        $readSelectionOffsetFromEditorState(fallbackCursor),
      );
      const fallbackExpandedCursor = clampExpandedCursor(
        nextValue,
        snapshotRef.current.expandedCursor,
      );
      const nextExpandedCursor = clampExpandedCursor(
        nextValue,
        $readExpandedSelectionOffsetFromEditorState(fallbackExpandedCursor),
      );
      const terminalContextIds = collectTerminalContextIds($getRoot());
      const previousSnapshot = snapshotRef.current;
      if (
        previousSnapshot.value === nextValue &&
        previousSnapshot.cursor === nextCursor &&
        previousSnapshot.expandedCursor === nextExpandedCursor &&
        previousSnapshot.terminalContextIds.length === terminalContextIds.length &&
        previousSnapshot.terminalContextIds.every((id, index) => id === terminalContextIds[index])
      ) {
        return;
      }
      if (isApplyingControlledUpdateRef.current) {
        return;
      }
      snapshotRef.current = {
        value: nextValue,
        cursor: nextCursor,
        expandedCursor: nextExpandedCursor,
        terminalContextIds,
      };
      emittedEchoesRef.current = rememberComposerEmittedValue(
        emittedEchoesRef.current,
        nextValue,
        performance.now(),
      );
      const cursorAdjacentToMention =
        isCollapsedCursorAdjacentToInlineToken(nextValue, nextCursor, "left") ||
        isCollapsedCursorAdjacentToInlineToken(nextValue, nextCursor, "right");
      onChangeRef.current(
        nextValue,
        nextCursor,
        nextExpandedCursor,
        cursorAdjacentToMention,
        terminalContextIds,
      );
    });
  }, []);
  const handleVisibleEditorInput = useCallback(
    (element: HTMLElement) => {
      onTextPresenceChange?.((element.textContent ?? "").trim().length > 0);
    },
    [onTextPresenceChange],
  );

  return (
    <ComposerTerminalContextActionsContext value={terminalContextActions}>
      <div className="relative" data-composer-prompt-editor="true">
        <ComposerEditorViewport>
          <PlainTextPlugin
            contentEditable={
              <ContentEditable
                className={cn(
                  "col-start-1 row-start-1 block min-h-17.5 w-full min-w-0 self-start whitespace-pre-wrap wrap-break-word bg-transparent text-[16px] leading-relaxed text-foreground focus:outline-none sm:text-[14px]",
                  className,
                )}
                data-testid="composer-editor"
                {...NO_INLINE_PREDICTIONS}
                aria-label="Message composer"
                aria-placeholder={placeholder}
                aria-describedby={ariaDescribedBy}
                aria-invalid={ariaInvalid || undefined}
                placeholder={() => null}
                onCompositionEnd={(event) => handleVisibleEditorInput(event.currentTarget)}
                onCompositionUpdate={(event) => handleVisibleEditorInput(event.currentTarget)}
                onInput={(event) => handleVisibleEditorInput(event.currentTarget)}
                onPaste={onPaste}
              />
            }
            placeholder={
              terminalContexts.length > 0 ? null : (
                <div
                  aria-hidden="true"
                  data-testid="composer-placeholder"
                  className={cn(
                    "pointer-events-none absolute inset-x-0 top-0 overflow-hidden whitespace-pre-wrap wrap-break-word text-[16px] leading-relaxed text-muted-foreground select-none sm:text-[14px]",
                    className,
                    // Stays clear of the emoji button floating at the top right,
                    // which hid words of the hint on phones.
                    "pe-8",
                  )}
                >
                  {placeholder}
                </div>
              )
            }
            ErrorBoundary={LexicalErrorBoundary}
          />
        </ComposerEditorViewport>
        <OnChangePlugin onChange={handleEditorChange} />
        <ComposerCommandKeyPlugin {...(onCommandKeyDown ? { onCommandKeyDown } : {})} />
        <ComposerSurroundSelectionPlugin terminalContexts={terminalContexts} skills={skills} />
        <ComposerHomeEndKeyPlugin />
        <ComposerInlineTokenArrowPlugin />
        <ComposerInlineTokenSelectionNormalizePlugin />
        <ComposerInlineTokenBackspacePlugin />
        <ComposerInlineTokenPastePlugin />
        <ComposerChipSelectionPlugin />
        <ComposerProviderSlashCommandPlugin commands={providerSlashCommands} />
        <HistoryPlugin />
      </div>
    </ComposerTerminalContextActionsContext>
  );
}

function LexicalComposerPromptEditor({
  value,
  cursor,
  terminalContexts,
  skills,
  providerSlashCommands = NO_PROVIDER_SLASH_COMMANDS,
  disabled,
  placeholder,
  className,
  ariaDescribedBy,
  ariaInvalid,
  onRemoveTerminalContext,
  onChange,
  onTextPresenceChange,
  onCommandKeyDown,
  onPaste,
  editorRef,
}: ComposerPromptEditorProps) {
  const initialValueRef = useRef(value);
  const initialTerminalContextsRef = useRef(terminalContexts);
  const initialSkillMetadataRef = useRef(skillMetadataByName(skills));
  const initialConfig = useMemo<InitialConfigType>(
    () => ({
      namespace: "t3tools-composer-editor",
      editable: true,
      nodes: [ComposerMentionNode, ComposerSkillNode, ComposerTerminalContextNode],
      editorState: () => {
        $setComposerEditorPrompt(
          initialValueRef.current,
          initialTerminalContextsRef.current,
          initialSkillMetadataRef.current,
        );
      },
      onError: (error) => {
        throw error;
      },
    }),
    [],
  );

  return (
    <LexicalComposer key={COMPOSER_EDITOR_HMR_KEY} initialConfig={initialConfig}>
      <ComposerPromptEditorInner
        value={value}
        cursor={cursor}
        terminalContexts={terminalContexts}
        skills={skills}
        providerSlashCommands={providerSlashCommands}
        disabled={disabled}
        placeholder={placeholder}
        ariaDescribedBy={ariaDescribedBy}
        ariaInvalid={ariaInvalid}
        onRemoveTerminalContext={onRemoveTerminalContext}
        onChange={onChange}
        onPaste={onPaste}
        editorRef={editorRef}
        {...(onTextPresenceChange ? { onTextPresenceChange } : {})}
        {...(onCommandKeyDown ? { onCommandKeyDown } : {})}
        {...(className ? { className } : {})}
      />
    </LexicalComposer>
  );
}

export function ComposerPromptEditor(props: ComposerPromptEditorProps) {
  return (
    <ComposerReferenceEnvironmentContext value={props.environmentId ?? null}>
      {currentBrowserNeedsNativeComposer() ? (
        <NativeIOSComposerPromptEditor {...props} />
      ) : (
        <LexicalComposerPromptEditor {...props} />
      )}
    </ComposerReferenceEnvironmentContext>
  );
}
