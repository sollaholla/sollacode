/**
 * Linear-time Pike/Thompson NFA regular expression engine for interactive chat search.
 *
 * Unlike backtracking JS `RegExp`, every character step visits each NFA state at most
 * once (`O(states * text.length)` worst-case), completely eliminating exponential and
 * polynomial ReDoS freezes while supporting standard non-backtracking syntax (groups,
 * `(?:...)`, `(?<name>...)`, character classes, shorthands, alternations, greedy &
 * lazy quantifiers, and anchors) plus mid-scan wall-clock deadlines.
 */

const MAX_QUANTIFIER_BOUND = 64;
const MAX_NFA_STATES = 512;

export interface LinearRegexMatch {
  readonly start: number;
  readonly end: number;
}

export interface CompiledLinearRegex {
  readonly findMatches: (
    text: string,
    maxHits: number,
    deadlineMs: number,
  ) => { readonly hits: LinearRegexMatch[]; readonly timedOut: boolean };
}

export type CompileLinearRegexResult =
  | { readonly ok: true; readonly regex: CompiledLinearRegex }
  | { readonly ok: false; readonly error: string };

type CharMatcher = (ch: string, code: number) => boolean;

type AssertionKind = "start" | "end" | "word-boundary" | "non-word-boundary";

type NfaState =
  | { readonly kind: "char"; readonly match: CharMatcher; out: number }
  | { readonly kind: "assert"; readonly assertion: AssertionKind; out: number }
  | { readonly kind: "split"; out1: number; out2: number }
  | { readonly kind: "match" };

type AstNode =
  | { readonly kind: "empty" }
  | { readonly kind: "char"; readonly match: CharMatcher }
  | { readonly kind: "assert"; readonly assertion: AssertionKind }
  | { readonly kind: "concat"; readonly parts: ReadonlyArray<AstNode> }
  | { readonly kind: "alt"; readonly branches: ReadonlyArray<AstNode> }
  | {
      readonly kind: "repeat";
      readonly child: AstNode;
      readonly min: number;
      readonly max: number; // Infinity for unbounded
      readonly lazy: boolean;
    };

class CompileError extends Error {}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isWordCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isSpaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function makeLiteralMatcher(literal: string, caseSensitive: boolean): CharMatcher {
  if (caseSensitive) {
    const target = literal.charCodeAt(0);
    return (_ch, code) => code === target;
  }
  const lower = literal.toLowerCase();
  const upper = literal.toUpperCase();
  if (lower === upper) {
    const target = literal.charCodeAt(0);
    return (_ch, code) => code === target;
  }
  return (ch) => ch === lower || ch === upper || ch.toLowerCase() === lower;
}

function isSurrogateCode(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff;
}

function makeSurrogatePairNode(): AstNode {
  return {
    kind: "concat",
    parts: [
      { kind: "char", match: (_ch, code) => code >= 0xd800 && code <= 0xdbff },
      { kind: "char", match: (_ch, code) => code >= 0xdc00 && code <= 0xdfff },
    ],
  };
}

function makeDotNode(): AstNode {
  return {
    kind: "alt",
    branches: [
      {
        kind: "char",
        match: (_ch, code) =>
          code !== 10 &&
          code !== 13 &&
          code !== 0x2028 &&
          code !== 0x2029 &&
          !isSurrogateCode(code),
      },
      makeSurrogatePairNode(),
    ],
  };
}

function makeShorthandMatcher(escapeChar: string): CharMatcher | null {
  switch (escapeChar) {
    case "d":
      return (_ch, code) => isDigitCode(code);
    case "D":
      return (_ch, code) => !isDigitCode(code) && !isSurrogateCode(code);
    case "w":
      return (_ch, code) => isWordCode(code);
    case "W":
      return (_ch, code) => !isWordCode(code) && !isSurrogateCode(code);
    case "s":
      return (_ch, code) => isSpaceCode(code);
    case "S":
      return (_ch, code) => !isSpaceCode(code) && !isSurrogateCode(code);
    default:
      return null;
  }
}

function isNegatedShorthand(escapeChar: string): boolean {
  return escapeChar === "D" || escapeChar === "W" || escapeChar === "S";
}

interface CharClassRange {
  readonly from: number;
  readonly to: number;
}

function makeCodeRangeMatcher(from: number, to: number): CharMatcher {
  return from === to ? (_ch, code) => code === from : (_ch, code) => code >= from && code <= to;
}

/**
 * Compiles a supplementary Unicode code-point range (`0x10000..0x10FFFF`) into
 * at most three exact 2-code-unit UTF-16 surrogate-pair branches.
 */
function buildSupplementaryRangeNodes(fromCp: number, toCp: number): AstNode[] {
  const hi1 = 0xd800 + ((fromCp - 0x10000) >> 10);
  const lo1 = 0xdc00 + ((fromCp - 0x10000) & 0x3ff);
  const hi2 = 0xd800 + ((toCp - 0x10000) >> 10);
  const lo2 = 0xdc00 + ((toCp - 0x10000) & 0x3ff);

  const makePair = (hFrom: number, hTo: number, lFrom: number, lTo: number): AstNode => ({
    kind: "concat",
    parts: [
      { kind: "char", match: makeCodeRangeMatcher(hFrom, hTo) },
      { kind: "char", match: makeCodeRangeMatcher(lFrom, lTo) },
    ],
  });

  if (hi1 === hi2) {
    return [makePair(hi1, hi1, lo1, lo2)];
  }
  const nodes: AstNode[] = [makePair(hi1, hi1, lo1, 0xdfff)];
  if (hi1 + 1 <= hi2 - 1) {
    nodes.push(makePair(hi1 + 1, hi2 - 1, 0xdc00, 0xdfff));
  }
  nodes.push(makePair(hi2, hi2, 0xdc00, lo2));
  return nodes;
}

function makeCharClassMatcher(
  ranges: ReadonlyArray<CharClassRange>,
  predicates: ReadonlyArray<CharMatcher>,
  negated: boolean,
  caseSensitive: boolean,
): CharMatcher {
  const matchesSingleChar = (ch: string, code: number): boolean => {
    for (const r of ranges) {
      if (code >= r.from && code <= r.to) return true;
    }
    for (const pred of predicates) {
      if (pred(ch, code)) return true;
    }
    return false;
  };

  if (caseSensitive) {
    return (ch, code) => {
      const hit = matchesSingleChar(ch, code);
      return negated ? !hit : hit;
    };
  }

  return (ch, code) => {
    let hit = matchesSingleChar(ch, code);
    if (!hit) {
      const lower = ch.toLowerCase();
      if (lower !== ch && lower.length === 1) {
        hit = matchesSingleChar(lower, lower.charCodeAt(0));
      }
    }
    if (!hit) {
      const upper = ch.toUpperCase();
      if (upper !== ch && upper.length === 1) {
        hit = matchesSingleChar(upper, upper.charCodeAt(0));
      }
    }
    return negated ? !hit : hit;
  };
}

class RegexParser {
  private pos = 0;
  private readonly pattern: string;
  private readonly caseSensitive: boolean;

  constructor(pattern: string, caseSensitive: boolean) {
    this.pattern = pattern;
    this.caseSensitive = caseSensitive;
  }

  parse(): AstNode {
    const node = this.parseAlternation();
    if (this.pos < this.pattern.length) {
      throw new CompileError(`Unexpected '${this.pattern[this.pos]}' in regex pattern`);
    }
    return node;
  }

  private peek(): string | undefined {
    return this.pattern[this.pos];
  }

  private parseAlternation(): AstNode {
    const branches: AstNode[] = [this.parseConcat()];
    while (this.peek() === "|") {
      this.pos += 1;
      branches.push(this.parseConcat());
    }
    return branches.length === 1 ? branches[0]! : { kind: "alt", branches };
  }

  private parseConcat(): AstNode {
    const parts: AstNode[] = [];
    while (this.pos < this.pattern.length) {
      const ch = this.peek()!;
      if (ch === "|" || ch === ")") break;
      parts.push(this.parseQuantified());
    }
    if (parts.length === 0) return { kind: "empty" };
    return parts.length === 1 ? parts[0]! : { kind: "concat", parts };
  }

  private parseQuantified(): AstNode {
    const atom = this.parseAtom();
    const quant = this.tryParseQuantifier();
    if (quant === null) return atom;
    if (atom.kind === "assert") {
      throw new CompileError("Nothing to repeat before quantifier");
    }
    // Reject stacked quantifiers like `a**` or `a++`.
    if (this.tryPeekQuantifier()) {
      throw new CompileError("Nested quantifiers without grouping are invalid");
    }
    return {
      kind: "repeat",
      child: atom,
      min: quant.min,
      max: quant.max,
      lazy: quant.lazy,
    };
  }

  private tryPeekQuantifier(): boolean {
    const ch = this.peek();
    if (ch === "*" || ch === "+" || ch === "?") return true;
    if (ch === "{") {
      return /^\{(\d+)(?:,(\d*))?\}/.test(this.pattern.slice(this.pos));
    }
    return false;
  }

  private tryParseQuantifier(): {
    readonly min: number;
    readonly max: number;
    readonly lazy: boolean;
  } | null {
    const ch = this.peek();
    if (ch === "*") {
      this.pos += 1;
      const lazy = this.peek() === "?";
      if (lazy) this.pos += 1;
      return { min: 0, max: Infinity, lazy };
    }
    if (ch === "+") {
      this.pos += 1;
      const lazy = this.peek() === "?";
      if (lazy) this.pos += 1;
      return { min: 1, max: Infinity, lazy };
    }
    if (ch === "?") {
      this.pos += 1;
      const lazy = this.peek() === "?";
      if (lazy) this.pos += 1;
      return { min: 0, max: 1, lazy };
    }
    if (ch === "{") {
      const match = /^\{(\d+)(?:,(\d*))?\}/.exec(this.pattern.slice(this.pos));
      if (!match) return null;
      const min = Number(match[1]);
      const maxStr = match[2];
      const max = maxStr === undefined ? min : maxStr === "" ? Infinity : Number(maxStr);
      if (max < min) {
        throw new CompileError("Numbers out of order in {} quantifier");
      }
      if (min > MAX_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_QUANTIFIER_BOUND)) {
        throw new CompileError("Pattern repetition count is too large for chat regex search");
      }
      this.pos += match[0].length;
      const lazy = this.peek() === "?";
      if (lazy) this.pos += 1;
      return { min, max, lazy };
    }
    return null;
  }

  private parseAtom(): AstNode {
    const ch = this.peek();
    if (ch === undefined) {
      throw new CompileError("Unexpected end of regex pattern");
    }
    if (ch === "*" || ch === "+" || ch === "?") {
      throw new CompileError(`Nothing to repeat before '${ch}'`);
    }
    if (ch === "{" && /^\{(\d+)(?:,(\d*))?\}/.test(this.pattern.slice(this.pos))) {
      throw new CompileError("Nothing to repeat before quantifier");
    }
    if (ch === "^") {
      this.pos += 1;
      return { kind: "assert", assertion: "start" };
    }
    if (ch === "$") {
      this.pos += 1;
      return { kind: "assert", assertion: "end" };
    }
    if (ch === ".") {
      this.pos += 1;
      return makeDotNode();
    }
    if (ch === "[") {
      return this.parseCharClass();
    }
    if (ch === "(") {
      return this.parseGroup();
    }
    if (ch === "\\") {
      return this.parseEscapeOutsideClass();
    }
    const code = ch.charCodeAt(0);
    if (code >= 0xd800 && code <= 0xdbff && this.pos + 1 < this.pattern.length) {
      const low = this.pattern.charCodeAt(this.pos + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const pair = this.pattern.slice(this.pos, this.pos + 2);
        this.pos += 2;
        return this.nodeFromDecodedString(pair);
      }
    }
    this.pos += 1;
    if (isSurrogateCode(code)) {
      return { kind: "char", match: () => false };
    }
    return { kind: "char", match: makeLiteralMatcher(ch, this.caseSensitive) };
  }

  private parseGroup(): AstNode {
    this.pos += 1; // consume '('
    if (this.peek() === "?") {
      this.pos += 1;
      const next = this.peek();
      if (next === ":") {
        this.pos += 1;
      } else if (next === "=" || next === "!") {
        throw new CompileError("Lookarounds are not supported in chat regex search");
      } else if (next === "<") {
        const afterLt = this.pattern[this.pos + 1];
        if (afterLt === "=" || afterLt === "!") {
          throw new CompileError("Lookarounds are not supported in chat regex search");
        }
        const closeAngle = this.pattern.indexOf(">", this.pos + 1);
        if (closeAngle === -1) {
          throw new CompileError("Unterminated named capture group");
        }
        const groupName = this.pattern.slice(this.pos + 1, closeAngle);
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(groupName)) {
          throw new CompileError("Invalid capture group name");
        }
        this.pos = closeAngle + 1;
      } else {
        throw new CompileError("Unsupported group modifier in chat regex search");
      }
    }
    const inner = this.parseAlternation();
    if (this.peek() !== ")") {
      throw new CompileError("Unterminated group in regex pattern");
    }
    this.pos += 1; // consume ')'
    return inner;
  }

  private parseEscapeChar(): string {
    const ch = this.peek();
    if (ch === undefined) {
      throw new CompileError("Trailing backslash in regex pattern");
    }
    this.pos += 1;
    switch (ch) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "f":
        return "\f";
      case "v":
        return "\v";
      case "0":
        return "\0";
      case "c": {
        const ctrl = this.peek();
        if (ctrl === undefined || !/[A-Za-z]/.test(ctrl)) {
          throw new CompileError("Invalid control escape in regex pattern");
        }
        this.pos += 1;
        return String.fromCharCode(ctrl.charCodeAt(0) % 32);
      }
      case "x": {
        const hex = this.pattern.slice(this.pos, this.pos + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          return "x";
        }
        this.pos += 2;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      case "u": {
        if (this.peek() === "{") {
          const close = this.pattern.indexOf("}", this.pos + 1);
          if (close === -1) throw new CompileError("Invalid Unicode escape");
          const hex = this.pattern.slice(this.pos + 1, close);
          if (!/^[0-9a-fA-F]+$/.test(hex)) throw new CompileError("Invalid Unicode escape");
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint > 0x10ffff) throw new CompileError("Unicode code point out of range");
          this.pos = close + 1;
          return String.fromCodePoint(codePoint);
        }
        const hex = this.pattern.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          return "u";
        }
        this.pos += 4;
        const unit = Number.parseInt(hex, 16);
        // Pair adjacent `\uD800..\uDBFF` + `\uDC00..\uDFFF` escapes into one supplementary character.
        if (
          unit >= 0xd800 &&
          unit <= 0xdbff &&
          this.pattern[this.pos] === "\\" &&
          this.pattern[this.pos + 1] === "u"
        ) {
          const lowHex = this.pattern.slice(this.pos + 2, this.pos + 6);
          if (/^[0-9a-fA-F]{4}$/.test(lowHex)) {
            const lowUnit = Number.parseInt(lowHex, 16);
            if (lowUnit >= 0xdc00 && lowUnit <= 0xdfff) {
              this.pos += 6;
              return String.fromCharCode(unit, lowUnit);
            }
          }
        }
        return String.fromCharCode(unit);
      }
      default: {
        const code = ch.charCodeAt(0);
        if (code >= 0xd800 && code <= 0xdbff && this.pos < this.pattern.length) {
          const low = this.pattern.charCodeAt(this.pos);
          if (low >= 0xdc00 && low <= 0xdfff) {
            const pair = ch + this.pattern[this.pos]!;
            this.pos += 1;
            return pair;
          }
        }
        return ch;
      }
    }
  }

  private parseEscapeOutsideClass(): AstNode {
    this.pos += 1; // consume '\'
    const next = this.peek();
    if (next === undefined) {
      throw new CompileError("Trailing backslash in regex pattern");
    }
    if ((next >= "1" && next <= "9") || next === "k") {
      throw new CompileError("Backreferences are not supported in chat regex search");
    }
    if (next === "b") {
      this.pos += 1;
      return { kind: "assert", assertion: "word-boundary" };
    }
    if (next === "B") {
      this.pos += 1;
      return { kind: "assert", assertion: "non-word-boundary" };
    }
    const shorthand = makeShorthandMatcher(next);
    if (shorthand !== null) {
      this.pos += 1;
      const bmpNode: AstNode = { kind: "char", match: shorthand };
      return isNegatedShorthand(next)
        ? { kind: "alt", branches: [bmpNode, makeSurrogatePairNode()] }
        : bmpNode;
    }
    const decoded = this.parseEscapeChar();
    return this.nodeFromDecodedString(decoded);
  }

  private nodeFromDecodedString(decoded: string): AstNode {
    if (decoded.length === 1) {
      if (isSurrogateCode(decoded.charCodeAt(0))) {
        return { kind: "char", match: () => false };
      }
      return { kind: "char", match: makeLiteralMatcher(decoded, this.caseSensitive) };
    }
    const parts: AstNode[] = [];
    for (let i = 0; i < decoded.length; i += 1) {
      parts.push({ kind: "char", match: makeLiteralMatcher(decoded[i]!, this.caseSensitive) });
    }
    return { kind: "concat", parts };
  }

  private parseCharClass(): AstNode {
    this.pos += 1; // consume '['
    let negated = false;
    if (this.peek() === "^") {
      negated = true;
      this.pos += 1;
    }
    const ranges: CharClassRange[] = [];
    const predicates: CharMatcher[] = [];
    const supplementaryNodes: AstNode[] = [];
    let hasNegatedShorthand = false;

    const addCodePointRange = (fromCp: number, toCp: number) => {
      if (toCp < fromCp) {
        throw new CompileError("Range out of order in character class");
      }
      // Always exclude UTF-16 surrogates (`0xD800..0xDFFF`) so BMP or mixed ranges
      // like `[\u0000-\uFFFF]`, `[\uD7FF-\uE000]`, or `[a-😀]` never split emojis.
      if (fromCp <= 0xd7ff) {
        ranges.push({ from: fromCp, to: Math.min(toCp, 0xd7ff) });
      }
      if (fromCp <= 0xffff && toCp >= 0xe000) {
        ranges.push({ from: Math.max(fromCp, 0xe000), to: Math.min(toCp, 0xffff) });
      }
      if (toCp >= 0x10000) {
        supplementaryNodes.push(...buildSupplementaryRangeNodes(Math.max(fromCp, 0x10000), toCp));
      }
    };

    while (this.pos < this.pattern.length) {
      const ch = this.peek()!;
      if (ch === "]") {
        this.pos += 1;
        if (supplementaryNodes.length > 0) {
          if (negated) {
            throw new CompileError(
              "Negated character classes with supplementary Unicode characters are not supported",
            );
          }
          const branches: AstNode[] = [];
          if (ranges.length > 0 || predicates.length > 0) {
            branches.push({
              kind: "char",
              match: makeCharClassMatcher(ranges, predicates, false, this.caseSensitive),
            });
          }
          if (hasNegatedShorthand) {
            branches.push(makeSurrogatePairNode());
          } else {
            branches.push(...supplementaryNodes);
          }
          return branches.length === 1 ? branches[0]! : { kind: "alt", branches };
        }
        const bmpMatcher = makeCharClassMatcher(ranges, predicates, negated, this.caseSensitive);
        if (negated) {
          const bmpNode: AstNode = {
            kind: "char",
            match: (ch, code) => !isSurrogateCode(code) && bmpMatcher(ch, code),
          };
          // If the negated class contains `\D`/`\W`/`\S`, supplementary chars are excluded too.
          return hasNegatedShorthand
            ? bmpNode
            : { kind: "alt", branches: [bmpNode, makeSurrogatePairNode()] };
        }
        if (hasNegatedShorthand) {
          return {
            kind: "alt",
            branches: [{ kind: "char", match: bmpMatcher }, makeSurrogatePairNode()],
          };
        }
        return {
          kind: "char",
          match: bmpMatcher,
        };
      }

      const item = this.parseCharClassAtom();
      if (
        item.kind === "cp" &&
        this.peek() === "-" &&
        this.pattern[this.pos + 1] !== undefined &&
        this.pattern[this.pos + 1] !== "]"
      ) {
        const dashPos = this.pos;
        this.pos += 1; // consume '-'
        const endItem = this.parseCharClassAtom();
        if (endItem.kind === "cp") {
          addCodePointRange(item.codePoint, endItem.codePoint);
        } else {
          // Treat '-' literally before a shorthand class like `[a-\d]`.
          this.pos = dashPos;
          addCodePointRange(item.codePoint, item.codePoint);
        }
      } else if (item.kind === "cp") {
        addCodePointRange(item.codePoint, item.codePoint);
      } else {
        predicates.push(item.matcher);
        if (item.matchesSupplementary) {
          hasNegatedShorthand = true;
        }
      }
    }

    throw new CompileError("Unterminated character class");
  }

  private parseCharClassAtom():
    | { readonly kind: "cp"; readonly codePoint: number }
    | {
        readonly kind: "pred";
        readonly matcher: CharMatcher;
        readonly matchesSupplementary: boolean;
      } {
    const ch = this.peek()!;
    if (ch === "\\") {
      this.pos += 1;
      const next = this.peek();
      if (next === undefined) {
        throw new CompileError("Trailing backslash in character class");
      }
      const shorthand = makeShorthandMatcher(next);
      if (shorthand !== null) {
        this.pos += 1;
        return { kind: "pred", matcher: shorthand, matchesSupplementary: isNegatedShorthand(next) };
      }
      if (next === "b") {
        this.pos += 1;
        return { kind: "cp", codePoint: 8 };
      }
      const decoded = this.parseEscapeChar();
      return { kind: "cp", codePoint: decoded.codePointAt(0)! };
    }
    const code = ch.charCodeAt(0);
    if (code >= 0xd800 && code <= 0xdbff && this.pos + 1 < this.pattern.length) {
      const low = this.pattern.charCodeAt(this.pos + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const codePoint = this.pattern.codePointAt(this.pos)!;
        this.pos += 2;
        return { kind: "cp", codePoint };
      }
    }
    this.pos += 1;
    return { kind: "cp", codePoint: code };
  }
}

class NfaCompiler {
  readonly states: NfaState[] = [];

  private addState(state: NfaState): number {
    if (this.states.length >= MAX_NFA_STATES) {
      throw new CompileError("Pattern is too complex for chat regex search");
    }
    const id = this.states.length;
    this.states.push(state);
    return id;
  }

  compile(ast: AstNode): { readonly start: number; readonly states: ReadonlyArray<NfaState> } {
    const frag = this.buildFrag(ast);
    const matchState = this.addState({ kind: "match" });
    for (const setter of frag.setters) setter(matchState);
    return { start: frag.start, states: this.states };
  }

  private buildFrag(node: AstNode): {
    readonly start: number;
    readonly setters: ReadonlyArray<(target: number) => void>;
  } {
    switch (node.kind) {
      case "empty": {
        const state: Extract<NfaState, { kind: "split" }> = { kind: "split", out1: -1, out2: -1 };
        const id = this.addState(state);
        return {
          start: id,
          setters: [
            (target) => {
              state.out1 = target;
              state.out2 = -1;
            },
          ],
        };
      }
      case "char": {
        const state: Extract<NfaState, { kind: "char" }> = {
          kind: "char",
          match: node.match,
          out: -1,
        };
        const id = this.addState(state);
        return {
          start: id,
          setters: [
            (target) => {
              state.out = target;
            },
          ],
        };
      }
      case "assert": {
        const state: Extract<NfaState, { kind: "assert" }> = {
          kind: "assert",
          assertion: node.assertion,
          out: -1,
        };
        const id = this.addState(state);
        return {
          start: id,
          setters: [
            (target) => {
              state.out = target;
            },
          ],
        };
      }
      case "concat": {
        let current = this.buildFrag(node.parts[0]!);
        for (let i = 1; i < node.parts.length; i += 1) {
          const next = this.buildFrag(node.parts[i]!);
          for (const setter of current.setters) setter(next.start);
          current = { start: current.start, setters: next.setters };
        }
        return current;
      }
      case "alt": {
        let current = this.buildFrag(node.branches[0]!);
        for (let i = 1; i < node.branches.length; i += 1) {
          const right = this.buildFrag(node.branches[i]!);
          const split: Extract<NfaState, { kind: "split" }> = {
            kind: "split",
            out1: current.start,
            out2: right.start,
          };
          const id = this.addState(split);
          current = {
            start: id,
            setters: [...current.setters, ...right.setters],
          };
        }
        return current;
      }
      case "repeat": {
        const sequence: AstNode[] = [];
        for (let i = 0; i < node.min; i += 1) {
          sequence.push(node.child);
        }
        if (!Number.isFinite(node.max)) {
          // Tail is zero-or-more: `child*` or `child*?`
          const tail = this.buildZeroOrMore(node.child, node.lazy);
          if (sequence.length === 0) return tail;
          let head = this.buildFrag(sequence[0]!);
          for (let i = 1; i < sequence.length; i += 1) {
            const next = this.buildFrag(sequence[i]!);
            for (const setter of head.setters) setter(next.start);
            head = { start: head.start, setters: next.setters };
          }
          for (const setter of head.setters) setter(tail.start);
          return { start: head.start, setters: tail.setters };
        }
        const optionalCount = node.max - node.min;
        if (sequence.length === 0 && optionalCount === 0) {
          return this.buildFrag({ kind: "empty" });
        }
        const frags: Array<{
          readonly start: number;
          readonly setters: ReadonlyArray<(target: number) => void>;
        }> = [];
        for (const req of sequence) {
          frags.push(this.buildFrag(req));
        }
        for (let i = 0; i < optionalCount; i += 1) {
          frags.push(this.buildOptional(node.child, node.lazy));
        }
        let combined = frags[0]!;
        for (let i = 1; i < frags.length; i += 1) {
          const next = frags[i]!;
          for (const setter of combined.setters) setter(next.start);
          combined = { start: combined.start, setters: next.setters };
        }
        return combined;
      }
    }
  }

  private buildOptional(
    child: AstNode,
    lazy: boolean,
  ): {
    readonly start: number;
    readonly setters: ReadonlyArray<(target: number) => void>;
  } {
    const inner = this.buildFrag(child);
    const split: Extract<NfaState, { kind: "split" }> = {
      kind: "split",
      out1: lazy ? -1 : inner.start,
      out2: lazy ? inner.start : -1,
    };
    const id = this.addState(split);
    const exitSetter = (target: number) => {
      if (lazy) split.out1 = target;
      else split.out2 = target;
    };
    return {
      start: id,
      setters: [...inner.setters, exitSetter],
    };
  }

  private buildZeroOrMore(
    child: AstNode,
    lazy: boolean,
  ): {
    readonly start: number;
    readonly setters: ReadonlyArray<(target: number) => void>;
  } {
    const inner = this.buildFrag(child);
    const split: Extract<NfaState, { kind: "split" }> = {
      kind: "split",
      out1: lazy ? -1 : inner.start,
      out2: lazy ? inner.start : -1,
    };
    const id = this.addState(split);
    for (const setter of inner.setters) setter(id);
    const exitSetter = (target: number) => {
      if (lazy) split.out1 = target;
      else split.out2 = target;
    };
    return {
      start: id,
      setters: [exitSetter],
    };
  }
}

function checkAssertion(assertion: AssertionKind, text: string, pos: number): boolean {
  switch (assertion) {
    case "start":
      return pos === 0;
    case "end":
      return pos === text.length;
    case "word-boundary": {
      const prevWord = pos > 0 && isWordCode(text.charCodeAt(pos - 1));
      const currWord = pos < text.length && isWordCode(text.charCodeAt(pos));
      return prevWord !== currWord;
    }
    case "non-word-boundary": {
      const prevWord = pos > 0 && isWordCode(text.charCodeAt(pos - 1));
      const currWord = pos < text.length && isWordCode(text.charCodeAt(pos));
      return prevWord === currWord;
    }
  }
}

interface ActiveThread {
  readonly state: number;
  readonly start: number;
}

/**
 * Compiles `pattern` into a linear-time Pike/Thompson NFA matcher.
 * Never delegates to V8's backtracking `RegExp.exec()`.
 */
export function compileLinearRegex(
  pattern: string,
  caseSensitive: boolean,
): CompileLinearRegexResult {
  try {
    const parser = new RegexParser(pattern, caseSensitive);
    const ast = parser.parse();
    const compiler = new NfaCompiler();
    const { start: startState, states } = compiler.compile(ast);
    const stateCount = states.length;

    const findMatches: CompiledLinearRegex["findMatches"] = (text, maxHits, deadlineMs) => {
      const visitedGen = new Int32Array(stateCount);
      let gen = 0;

      const findNextNonEmpty = (
        fromIndex: number,
      ): { readonly match: LinearRegexMatch | null; readonly timedOut: boolean } => {
        let curr: ActiveThread[] = [];
        let next: ActiveThread[] = [];
        let bestMatch: LinearRegexMatch | null = null;
        let stopAddingAtThisPos = false;

        const addThread = (list: ActiveThread[], stateId: number, start: number, pos: number) => {
          if (stateId < 0 || stopAddingAtThisPos) return;
          if (visitedGen[stateId] === gen) return;
          visitedGen[stateId] = gen;

          const state = states[stateId]!;
          if (state.kind === "split") {
            addThread(list, state.out1, start, pos);
            if (state.out2 >= 0) {
              addThread(list, state.out2, start, pos);
            }
            return;
          }
          if (state.kind === "assert") {
            if (checkAssertion(state.assertion, text, pos)) {
              addThread(list, state.out, start, pos);
            }
            return;
          }
          if (state.kind === "match") {
            if (pos > start) {
              if (bestMatch === null || start <= bestMatch.start) {
                bestMatch = { start, end: pos };
              }
            }
            // Lower-priority threads at `pos` cannot outrank this match; skipping empty
            // matches (`pos === start`) without locking `bestMatch` keeps nullable regexes
            // such as `(?:b+x)?` strictly O(S * N) in a single forward pass.
            stopAddingAtThisPos = true;
            return;
          }
          list.push({ state: stateId, start });
        };

        const len = text.length;
        for (let pos = fromIndex; pos <= len; pos += 1) {
          if (deadlineMs > 0 && ((pos - fromIndex) & 255) === 0 && performance.now() > deadlineMs) {
            return { match: null, timedOut: true };
          }

          if (gen >= 0x7fff_0000) {
            visitedGen.fill(0);
            gen = 0;
          }
          gen += 1;
          stopAddingAtThisPos = false;
          const expanded: ActiveThread[] = [];

          for (let t = 0; t < curr.length; t += 1) {
            const thread = curr[t]!;
            const lockedMatch = bestMatch as LinearRegexMatch | null;
            if (lockedMatch !== null && thread.start > lockedMatch.start) {
              // Later-starting threads can never beat an already-found earlier leftmost match.
              break;
            }
            addThread(expanded, thread.state, thread.start, pos);
            if (stopAddingAtThisPos) break;
          }

          // Inject a fresh start candidate at `pos` only while no leftmost match has been locked in.
          if (bestMatch === null && !stopAddingAtThisPos) {
            addThread(expanded, startState, pos, pos);
          }

          if (expanded.length === 0) {
            if (bestMatch !== null) {
              return { match: bestMatch, timedOut: false };
            }
            curr = [];
            continue;
          }

          if (pos === len) {
            break;
          }

          const ch = text[pos]!;
          const code = text.charCodeAt(pos);
          next = [];
          for (let t = 0; t < expanded.length; t += 1) {
            const thread = expanded[t]!;
            const state = states[thread.state]!;
            if (state.kind === "char" && state.match(ch, code)) {
              next.push({ state: state.out, start: thread.start });
            }
          }
          curr = next;
        }

        return { match: bestMatch, timedOut: false };
      };

      const hits: LinearRegexMatch[] = [];
      let searchFrom = 0;
      let steps = 0;

      while (searchFrom <= text.length && hits.length < maxHits) {
        steps += 1;
        if (deadlineMs > 0 && (steps & 127) === 0 && performance.now() > deadlineMs) {
          return { hits, timedOut: true };
        }
        const { match, timedOut } = findNextNonEmpty(searchFrom);
        if (timedOut) {
          return { hits, timedOut: true };
        }
        if (match === null) break;
        if (match.end <= match.start) {
          searchFrom = match.end + 1;
          continue;
        }
        hits.push(match);
        searchFrom = match.end;
      }

      return { hits, timedOut: false };
    };

    return { ok: true, regex: { findMatches } };
  } catch (error) {
    if (error instanceof CompileError) {
      return { ok: false, error: error.message };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Invalid regular expression",
    };
  }
}
