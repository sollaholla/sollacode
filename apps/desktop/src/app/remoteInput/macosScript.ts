export const MACOS_REMOTE_INPUT_SOURCE = String.raw`
ObjC.import("ApplicationServices");
ObjC.import("Foundation");
// NSScreen is AppKit, not Foundation. Without this import $.NSScreen is
// undefined and every pointer event dies on "undefined is not an object",
// which the viewer then reports as a capture problem. Guarded so a runtime
// without AppKit degrades instead of taking the helper down.
var hasAppKit = false;
try {
  ObjC.import("AppKit");
  hasAppKit = true;
} catch (error) {
  hasAppKit = false;
}

var keyCodes = {
  KeyA: 0, KeyS: 1, KeyD: 2, KeyF: 3, KeyH: 4, KeyG: 5, KeyZ: 6, KeyX: 7,
  KeyC: 8, KeyV: 9, KeyB: 11, KeyQ: 12, KeyW: 13, KeyE: 14, KeyR: 15,
  KeyY: 16, KeyT: 17, Digit1: 18, Digit2: 19, Digit3: 20, Digit4: 21,
  Digit6: 22, Digit5: 23, Equal: 24, Digit9: 25, Digit7: 26, Minus: 27,
  Digit8: 28, Digit0: 29, BracketRight: 30, KeyO: 31, KeyU: 32, BracketLeft: 33,
  KeyI: 34, KeyP: 35, Enter: 36, KeyL: 37, KeyJ: 38, Quote: 39, KeyK: 40,
  Semicolon: 41, Backslash: 42, Comma: 43, Slash: 44, KeyN: 45, KeyM: 46,
  Period: 47, Tab: 48, Space: 49, Backquote: 50, Backspace: 51, Escape: 53,
  PrimaryRight: 54, PrimaryLeft: 55, ShiftLeft: 56, AltLeft: 58, ControlLeft: 59,
  ShiftRight: 60, AltRight: 61, ControlRight: 62, MetaRight: 54, MetaLeft: 55,
  F17: 64, NumpadDecimal: 65, NumpadMultiply: 67, NumpadAdd: 69, NumLock: 71,
  NumpadDivide: 75, NumpadEnter: 76, NumpadSubtract: 78, F18: 79, F19: 80,
  NumpadEqual: 81, Numpad0: 82, Numpad1: 83, Numpad2: 84, Numpad3: 85,
  Numpad4: 86, Numpad5: 87, Numpad6: 88, Numpad7: 89, F20: 90,
  Numpad8: 91, Numpad9: 92, F5: 96, F6: 97, F7: 98, F3: 99, F8: 100,
  F9: 101, F11: 103, F13: 105, F16: 106, F14: 107, F10: 109, F12: 111,
  F15: 113, Insert: 114, Home: 115, PageUp: 116, Delete: 117, F4: 118,
  End: 119, F2: 120, PageDown: 121, F1: 122, ArrowLeft: 123, ArrowRight: 124,
  ArrowDown: 125, ArrowUp: 126
};

var pressedKeys = {};
var pressedButtons = {};
var lastPoint = $.CGPointMake(0, 0);
// CGEventField: the per-event motion a mouse-look game reads (NSEvent
// deltaX/deltaY come straight from these).
var kMouseEventDeltaX = 4;
var kMouseEventDeltaY = 5;

// Synthetic CGEvents do not inherit modifier state from earlier synthetic
// modifier key events the way physical keyboards do: every event carries its
// own flags word, and an empty one means "no modifiers held". Without stamping
// flags, Cmd+C arrives as a bare C and shift-click as a plain click.
var MODIFIER_KINDS = {
  ShiftLeft: "shift", ShiftRight: "shift",
  ControlLeft: "control", ControlRight: "control",
  AltLeft: "alt", AltRight: "alt",
  MetaLeft: "command", MetaRight: "command",
  PrimaryLeft: "command", PrimaryRight: "command"
};

function heldModifierFlags() {
  var flags = 0;
  Object.keys(pressedKeys).forEach(function (codeName) {
    var kind = MODIFIER_KINDS[codeName];
    if (kind === "shift") flags |= $.kCGEventFlagMaskShift;
    else if (kind === "control") flags |= $.kCGEventFlagMaskControl;
    else if (kind === "alt") flags |= $.kCGEventFlagMaskAlternate;
    else if (kind === "command") flags |= $.kCGEventFlagMaskCommand;
  });
  return flags;
}

function writeReply(value) {
  var text = JSON.stringify(value) + "\n";
  var data = $(text).dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
}

// The union of every display, or the main display alone when AppKit is
// missing. CGDisplayBounds is ApplicationServices, which is always imported,
// so the fallback still puts the pointer somewhere sane on one monitor.
function virtualDesktopBounds() {
  if (hasAppKit && $.NSScreen !== undefined && $.NSScreen.screens !== undefined) {
    return $.NSScreen.screens.js.reduce(function (acc, screen) {
      var frame = screen.frame;
      return {
        minX: Math.min(acc.minX, frame.origin.x),
        minY: Math.min(acc.minY, frame.origin.y),
        maxX: Math.max(acc.maxX, frame.origin.x + frame.size.width),
        maxY: Math.max(acc.maxY, frame.origin.y + frame.size.height)
      };
    }, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
  }
  var main = $.CGDisplayBounds($.CGMainDisplayID());
  return {
    minX: main.origin.x,
    minY: main.origin.y,
    maxX: main.origin.x + main.size.width,
    maxY: main.origin.y + main.size.height
  };
}

function displayPoint(input) {
  // Coordinates arrive normalized across the whole virtual desktop, and
  // CGEventPost addresses that same global space, so scale by the union of all
  // displays rather than the main one — otherwise secondary monitors are
  // unreachable.
  var bounds = virtualDesktopBounds();
  var width = Math.max(1, bounds.maxX - bounds.minX);
  var height = Math.max(1, bounds.maxY - bounds.minY);
  lastPoint = $.CGPointMake(
    Math.round(bounds.minX + Math.max(0, Math.min(1, input.x)) * (width - 1)),
    Math.round(bounds.minY + Math.max(0, Math.min(1, input.y)) * (height - 1))
  );
  return lastPoint;
}

function mouseButton(name) {
  if (name === "right") return $.kCGMouseButtonRight;
  if (name === "middle") return $.kCGMouseButtonCenter;
  return $.kCGMouseButtonLeft;
}

function mouseEventType(action, name) {
  if (action === "move") {
    if (pressedButtons.left) return $.kCGEventLeftMouseDragged;
    if (pressedButtons.right) return $.kCGEventRightMouseDragged;
    return $.kCGEventMouseMoved;
  }
  if (name === "right") {
    return action === "down" ? $.kCGEventRightMouseDown : $.kCGEventRightMouseUp;
  }
  if (name === "middle") {
    return action === "down" ? $.kCGEventOtherMouseDown : $.kCGEventOtherMouseUp;
  }
  return action === "down" ? $.kCGEventLeftMouseDown : $.kCGEventLeftMouseUp;
}

function postPointer(input) {
  var previous = lastPoint;
  var point = displayPoint(input);
  var button = mouseButton(input.button);
  var event = $.CGEventCreateMouseEvent(null, mouseEventType(input.action, input.button), point, button);
  if (input.action === "move") {
    // A game in mouse-look never looks at where the cursor is; it reads the
    // motion fields of each event, which a synthetic event leaves at zero. So
    // the cursor warped on every sample and the aim never moved. Explicit
    // deltas from the controller win (the position is meaningless to a
    // captured game, and the client clamps it at the screen edge); otherwise
    // report the motion from the previous point, as real hardware would.
    var dx = typeof input.dx === "number" ? input.dx : point.x - previous.x;
    var dy = typeof input.dy === "number" ? input.dy : point.y - previous.y;
    try {
      $.CGEventSetIntegerValueField(event, kMouseEventDeltaX, Math.round(dx));
      $.CGEventSetIntegerValueField(event, kMouseEventDeltaY, Math.round(dy));
    } catch (error) {
      // An older bridge without the setter still gets the positional move.
    }
  }
  // Shift-click, Cmd-click, Ctrl-click: pointer events carry modifiers too.
  $.CGEventSetFlags(event, heldModifierFlags());
  $.CGEventPost($.kCGHIDEventTap, event);
  if (input.action === "down") pressedButtons[input.button] = true;
  if (input.action === "up") delete pressedButtons[input.button];
}

function postWheel(input) {
  displayPoint(input);
  var vertical = Math.round(Math.max(-2000, Math.min(2000, -input.deltaY)));
  var horizontal = Math.round(Math.max(-2000, Math.min(2000, -input.deltaX)));
  var event = $.CGEventCreateScrollWheelEvent(
    null,
    $.kCGScrollEventUnitPixel,
    2,
    vertical,
    horizontal
  );
  $.CGEventSetFlags(event, heldModifierFlags());
  $.CGEventPost($.kCGHIDEventTap, event);
}

// What each key produces with no modifiers on a US layout. Only used to notice
// that a reported character cannot have come from the bare key.
var unshiftedChars = {
  KeyA: "a", KeyB: "b", KeyC: "c", KeyD: "d", KeyE: "e", KeyF: "f", KeyG: "g",
  KeyH: "h", KeyI: "i", KeyJ: "j", KeyK: "k", KeyL: "l", KeyM: "m", KeyN: "n",
  KeyO: "o", KeyP: "p", KeyQ: "q", KeyR: "r", KeyS: "s", KeyT: "t", KeyU: "u",
  KeyV: "v", KeyW: "w", KeyX: "x", KeyY: "y", KeyZ: "z",
  Digit0: "0", Digit1: "1", Digit2: "2", Digit3: "3", Digit4: "4",
  Digit5: "5", Digit6: "6", Digit7: "7", Digit8: "8", Digit9: "9",
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
  Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/",
  // A literal backtick would end the String.raw template holding this script.
  Backquote: "\u0060"
};

function hasNonShiftModifierHeld() {
  var found = false;
  Object.keys(pressedKeys).forEach(function (codeName) {
    var kind = MODIFIER_KINDS[codeName];
    if (kind !== undefined && kind !== "shift") found = true;
  });
  return found;
}

/**
 * Whether this keystroke has to be typed as text rather than posted as a key.
 *
 * Touch keyboards never send a Shift key of their own: "@" arrives as one
 * event with key "@" and code "Digit2". Posting that code produces "2",
 * because the code table is the unshifted US layout — the same reason a
 * capital letter arrived lowercase.
 *
 * The test is that the reported character cannot have come from the bare key.
 * That keeps every held key on the key path, which matters: a game holding W
 * needs a real down edge, and typing it as text would fire once and never
 * repeat. A character the key really does produce is left alone for the same
 * reason.
 */
function needsLiteralText(input) {
  if (input.action !== "down") return false;
  var key = input.key;
  if (typeof key !== "string" || Array.from(key).length !== 1) return false;
  // A command/control/option combination is a shortcut, not typing: Cmd+2 must
  // stay Cmd+2. Shift alone is the case this exists for.
  if (hasNonShiftModifierHeld()) return false;
  var bare = unshiftedChars[input.code];
  if (bare === undefined) return false;
  return key !== bare;
}

function postKey(input) {
  var code = keyCodes[input.code];
  if (code === undefined) return;
  if (needsLiteralText(input)) {
    postText({ text: input.key });
    return;
  }
  var isDown = input.action === "down";
  // Update held state first so a modifier's own down edge carries its flag and
  // its up edge does not — matching what a physical keyboard produces.
  if (isDown) pressedKeys[input.code] = code;
  else delete pressedKeys[input.code];
  var event = $.CGEventCreateKeyboardEvent(null, code, isDown);
  $.CGEventSetFlags(event, heldModifierFlags());
  $.CGEventPost($.kCGHIDEventTap, event);
}

var systemEventsApp = null;

// Literal text from touch keyboards and shifted characters. Prefer
// CGEventKeyboardSetUnicodeString so text types layout-independently even in
// password fields where System Events is blocked by Secure Event Input; fall
// back to System Events only if the CoreGraphics unicode helper is unavailable.
function postText(input) {
  var text = String(input.text || "");
  if (text.length === 0) return;
  try {
    for (var i = 0; i < text.length; i += 1) {
      var codeUnit = text.charCodeAt(i);
      var down = $.CGEventCreateKeyboardEvent(null, 0, true);
      var up = $.CGEventCreateKeyboardEvent(null, 0, false);
      var buf = Ref("uint16");
      buf[0] = codeUnit;
      $.CGEventKeyboardSetUnicodeString(down, 1, buf);
      $.CGEventKeyboardSetUnicodeString(up, 1, buf);
      $.CGEventSetFlags(down, 0);
      $.CGEventSetFlags(up, 0);
      $.CGEventPost($.kCGHIDEventTap, down);
      $.CGEventPost($.kCGHIDEventTap, up);
    }
    return;
  } catch (error) {
    // Fall back to System Events if JXA Ref/CGEventKeyboardSetUnicodeString fails.
  }
  if (systemEventsApp === null) {
    systemEventsApp = Application("System Events");
  }
  systemEventsApp.keystroke(text);
}

function resetInput() {
  Object.keys(pressedKeys).forEach(function(codeName) {
    var event = $.CGEventCreateKeyboardEvent(null, pressedKeys[codeName], false);
    $.CGEventSetFlags(event, 0);
    $.CGEventPost($.kCGHIDEventTap, event);
  });
  Object.keys(pressedButtons).forEach(function(buttonName) {
    var event = $.CGEventCreateMouseEvent(
      null,
      mouseEventType("up", buttonName),
      lastPoint,
      mouseButton(buttonName)
    );
    $.CGEventPost($.kCGHIDEventTap, event);
  });
  pressedKeys = {};
  pressedButtons = {};
}

/**
 * Whether some app has taken the cursor.
 *
 * A hidden cursor is the observable signal that an app switched to relative
 * mouse-look: games hide the pointer and read deltas. There is no public API
 * for "is the pointer captured", but CGCursorIsVisible tracks the hide/show
 * that always accompanies it.
 */
function cursorLocked() {
  try {
    return !$.CGCursorIsVisible();
  } catch (error) {
    return false;
  }
}

/**
 * The current global cursor as a CSS cursor keyword, best-effort.
 *
 * AppKit's named cursors are shared instances, so an identity comparison
 * against currentSystemCursor recognises the standard shapes. Apps that set a
 * custom cursor image (and macOS versions where currentSystemCursor answers
 * nil) report "default" — that is a graceful miss, not an error.
 */
function cursorShape() {
  try {
    if (cursorLocked()) return "none";
    var current = $.NSCursor.currentSystemCursor;
    if (!current || (current.isNil && current.isNil())) return "default";
    var named = [
      ["text", $.NSCursor.IBeamCursor],
      ["pointer", $.NSCursor.pointingHandCursor],
      ["crosshair", $.NSCursor.crosshairCursor],
      ["ew-resize", $.NSCursor.resizeLeftRightCursor],
      ["ns-resize", $.NSCursor.resizeUpDownCursor],
      ["grab", $.NSCursor.openHandCursor],
      ["grabbing", $.NSCursor.closedHandCursor],
      ["not-allowed", $.NSCursor.operationNotAllowedCursor],
      ["vertical-text", $.NSCursor.IBeamCursorForVerticalLayout],
      ["copy", $.NSCursor.dragCopyCursor],
      ["alias", $.NSCursor.dragLinkCursor],
      ["context-menu", $.NSCursor.contextualMenuCursor]
    ];
    for (var index = 0; index < named.length; index += 1) {
      var candidate = named[index][1];
      if (candidate && current.isEqual(candidate)) return named[index][0];
    }
    return "default";
  } catch (error) {
    return "default";
  }
}

/**
 * macOS reports nothing here, on purpose.
 *
 * This used to detect secure event input - what a password field or an
 * authorization prompt turns on - and refuse to inject, then merely warn. Both
 * are gone at the owner's request: they grant control of their own Mac from a
 * phone, where there is no keyboard to fall back to, so a banner about their
 * own password field was noise in front of the one thing they were trying to
 * do. Events are posted unconditionally and macOS decides.
 *
 * Windows keeps its secure-desktop refusal, which is a different thing: that
 * prompt lives on a desktop this process cannot open, so the keystrokes would
 * land in whatever window is focused on ours.
 */
function applyCommand(command) {
  if (command.kind === "reset") {
    resetInput();
    return null;
  }
  if (command.kind === "cursor") {
    return { locked: cursorLocked(), cursor: cursorShape() };
  }
  var input = command.input;
  if (input.type === "pointer") postPointer(input);
  else if (input.type === "wheel") postWheel(input);
  else if (input.type === "key") postKey(input);
  else if (input.type === "text") postText(input);
  return null;
}

var handle = $.NSFileHandle.fileHandleWithStandardInput;
var pending = "";
while (true) {
  var data = handle.availableData;
  if (Number(data.length) === 0) break;
  pending += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
  var newline = pending.indexOf("\n");
  while (newline >= 0) {
    var line = pending.slice(0, newline);
    pending = pending.slice(newline + 1);
    if (line.length > 0) {
      var command = null;
      try {
        command = JSON.parse(line);
        var result = applyCommand(command);
        var reply = { id: command.id, ok: true };
        if (result && typeof result.locked === "boolean") reply.locked = result.locked;
        if (result && typeof result.blocked === "string") reply.blocked = result.blocked;
        if (result && typeof result.cursor === "string") reply.cursor = result.cursor;
        writeReply(reply);
      } catch (error) {
        writeReply({
          id: command && command.id ? command.id : -1,
          ok: false,
          error: String(error)
        });
      }
    }
    newline = pending.indexOf("\n");
  }
}
resetInput();
`;
