import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerProviderSkill } from "@t3tools/contracts";
import {
  type ComposerReference,
  parseComposerReferenceHref,
} from "@t3tools/shared/composerReferences";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import {
  $applyNodeReplacement,
  DecoratorNode,
  type NodeKey,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import { createContext, use } from "react";

import {
  INLINE_TERMINAL_CONTEXT_PLACEHOLDER,
  type TerminalContextDraft,
} from "~/lib/terminalContext";
import { basenameOfPath } from "~/pierre-icons";
import { formatProviderSkillDisplayName } from "~/providerSkillPresentation";
import { serverEnvironment } from "../../state/server";
import { ComposerPendingTerminalContextChip } from "../chat/ComposerPendingTerminalContexts";
import { FILE_TAG_CHIP_CLASS_NAME, FileTagChipContent } from "../chat/FileTagChip";
import {
  COMPOSER_REFERENCE_CHIP_CLASS_NAME,
  ReferenceChipContent,
  ReferenceChipTooltipBody,
  useResolvedReference,
} from "../chat/ReferenceChip";
import { SollaToolMentionChip } from "../chat/SollaToolMentionChip";
import {
  COMPOSER_INLINE_CHIP_ICON_CLASS_NAME,
  COMPOSER_INLINE_SKILL_CHIP_CLASS_NAME,
  COMPOSER_INLINE_SKILL_CHIP_LABEL_CLASS_NAME,
  SKILL_CHIP_ICON_SVG,
} from "../composerInlineChip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const COMPOSER_INLINE_CHIP_WRAPPER_CLASS_NAME =
  "composer-inline-chip relative inline-flex max-w-full align-[-0.125em] leading-none";

export type SerializedComposerMentionNode = Spread<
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
export type ComposerMentionReference = {
  readonly reference: ComposerReference;
  readonly label: string;
  readonly source: string;
};

/** The environment chat and project mentions without their own resolve in. */
export const ComposerReferenceEnvironmentContext = createContext<EnvironmentId | null>(null);

export type SerializedComposerSkillNode = Spread<
  {
    skillName: string;
    skillLabel?: string;
    skillDescription?: string;
    type: "composer-skill";
    version: 1;
  },
  SerializedLexicalNode
>;

export type SerializedComposerTerminalContextNode = Spread<
  {
    context: TerminalContextDraft;
    type: "composer-terminal-context";
    version: 1;
  },
  SerializedLexicalNode
>;

export const ComposerTerminalContextActionsContext = createContext<{
  onRemoveTerminalContext: (contextId: string) => void;
}>({
  onRemoveTerminalContext: () => {},
});

function resolvedThemeFromDocument(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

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

export class ComposerMentionNode extends DecoratorNode<React.ReactElement> {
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
    dom.className = COMPOSER_INLINE_CHIP_WRAPPER_CLASS_NAME;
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

export function $createComposerMentionNode(
  path: string,
  reference: ComposerMentionReference | null,
  toolMention: boolean,
): ComposerMentionNode {
  return $applyNodeReplacement(new ComposerMentionNode(path, reference, toolMention));
}

/** The mention node for a parsed mention token or segment. */
export function $createComposerMentionNodeFromToken(token: {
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

export type ComposerSkillMetadata = {
  label: string;
  description: string | null;
};

export function skillMetadataByName(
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

export class ComposerSkillNode extends DecoratorNode<React.ReactElement> {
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
    dom.className = COMPOSER_INLINE_CHIP_WRAPPER_CLASS_NAME;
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

export function $createComposerSkillNode(
  skillName: string,
  skillLabel: string,
  skillDescription: string | null,
): ComposerSkillNode {
  return $applyNodeReplacement(new ComposerSkillNode(skillName, skillLabel, skillDescription));
}

function ComposerTerminalContextDecorator(props: { context: TerminalContextDraft }) {
  return <ComposerPendingTerminalContextChip context={props.context} />;
}

export class ComposerTerminalContextNode extends DecoratorNode<React.ReactElement> {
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
    dom.className = COMPOSER_INLINE_CHIP_WRAPPER_CLASS_NAME;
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

export function $createComposerTerminalContextNode(
  context: TerminalContextDraft,
): ComposerTerminalContextNode {
  return $applyNodeReplacement(new ComposerTerminalContextNode(context));
}

export type ComposerInlineTokenNode =
  | ComposerMentionNode
  | ComposerSkillNode
  | ComposerTerminalContextNode;

export function isComposerInlineTokenNode(
  candidate: unknown,
): candidate is ComposerInlineTokenNode {
  return (
    candidate instanceof ComposerMentionNode ||
    candidate instanceof ComposerSkillNode ||
    candidate instanceof ComposerTerminalContextNode
  );
}

export function terminalContextSignature(contexts: ReadonlyArray<TerminalContextDraft>): string {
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

export function skillSignature(skills: ReadonlyArray<ServerProviderSkill>): string {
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
