export const WINDOWS_REMOTE_INPUT_SOURCE = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;

public static class SollaRemoteInput {
  private const uint INPUT_MOUSE = 0;
  private const uint INPUT_KEYBOARD = 1;
  private const uint MOUSEEVENTF_MOVE = 0x0001;
  private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  // Without VIRTUALDESK, absolute coordinates address the primary monitor only,
  // so input aimed at any secondary display lands on the primary one.
  private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  private const uint KEYEVENTF_KEYUP = 0x0002;
  // Games are the reason these two exist here.
  //
  // A virtual-key SendInput is enough for Win32 windows, which read WM_KEYDOWN,
  // but DirectInput and Raw Input read the *scan code* off the keyboard packet.
  // Injecting with scanCode = 0 leaves that field empty, so a game sees a key
  // that never physically went down: taps sometimes register, holds never do —
  // exactly the reported "WASD doesn't work while held".
  private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  private const uint KEYEVENTF_SCANCODE = 0x0008;
  private const uint MAPVK_VK_TO_VSC = 0;

  [StructLayout(LayoutKind.Sequential)]
  private struct INPUT {
    public uint type;
    public InputUnion data;
  }

  [StructLayout(LayoutKind.Explicit)]
  private struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mouse;
    [FieldOffset(0)] public KEYBDINPUT keyboard;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint flags;
    public uint time;
    public UIntPtr extraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct KEYBDINPUT {
    public ushort virtualKey;
    public ushort scanCode;
    public uint flags;
    public uint time;
    public UIntPtr extraInfo;
  }

  [DllImport("user32.dll", SetLastError = true)]
  private static extern uint SendInput(uint inputCount, INPUT[] inputs, int inputSize);

  [DllImport("user32.dll")]
  private static extern uint MapVirtualKey(uint code, uint mapType);

  [DllImport("user32.dll")]
  private static extern int GetSystemMetrics(int index);

  // Browser buttons express primary/secondary actions; SendInput uses physical buttons.
  public static bool ButtonsSwapped() { return GetSystemMetrics(23) != 0; }

  [StructLayout(LayoutKind.Sequential)]
  private struct POINT { public int x; public int y; }

  [StructLayout(LayoutKind.Sequential)]
  private struct CURSORINFO {
    public int cbSize;
    public int flags;
    public IntPtr hCursor;
    public POINT screenPos;
  }

  [DllImport("user32.dll")]
  private static extern bool GetCursorInfo(ref CURSORINFO info);

  private const int CURSOR_SHOWING = 0x0001;

  [DllImport("user32.dll", SetLastError = true)]
  private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint desiredAccess);

  [DllImport("user32.dll", SetLastError = true)]
  private static extern bool CloseDesktop(IntPtr desktop);

  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool GetUserObjectInformationW(
    IntPtr handle, int index, System.Text.StringBuilder info, uint byteCount, out uint bytesNeeded);

  private const int UOI_NAME = 2;
  private const uint DESKTOP_READOBJECTS = 0x0001;

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

  [DllImport("kernel32.dll")]
  private static extern bool CloseHandle(IntPtr handle);

  private const uint PROCESS_QUERY_INFORMATION = 0x0400;
  private const int ERROR_ACCESS_DENIED = 5;

  /**
   * Name of the desktop currently receiving input, or null when we are not
   * even allowed to ask.
   *
   * Windows runs UAC consent, the lock screen, and Ctrl+Alt+Del on a separate
   * "secure desktop" that ordinary processes cannot open, enumerate, capture,
   * or type into. That isolation is the entire point of the feature, so being
   * refused here is not an error — it is the answer.
   */
  private static string InputDesktopName() {
    var desktop = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
    if (desktop == IntPtr.Zero) return null;
    try {
      var buffer = new System.Text.StringBuilder(256);
      uint needed;
      if (!GetUserObjectInformationW(desktop, UOI_NAME, buffer, (uint)(buffer.Capacity * 2), out needed)) {
        return null;
      }
      return buffer.ToString();
    } finally {
      CloseDesktop(desktop);
    }
  }

  private static bool hasCheckedElevation = false;
  private static int lastElevationCheckTick = 0;
  private static bool lastElevationResult = false;

  /**
   * Whether the foreground window belongs to a process we cannot touch.
   *
   * UIPI silently discards input sent from a lower integrity level to a higher
   * one — SendInput still reports success, so there is no failure to observe.
   * The proxy used here is that opening the owning process for query access is
   * refused, which is true of an elevated window and false of an ordinary one.
   * It is a heuristic (a protected-process window answers the same way), so it
   * only ever shapes the message shown to the user; it never decides whether a
   * session lives. Rate-limited because it runs on the input path.
   */
  private static bool ForegroundOutranksUs() {
    var now = Environment.TickCount;
    if (hasCheckedElevation && unchecked(now - lastElevationCheckTick) < 500) {
      return lastElevationResult;
    }
    hasCheckedElevation = true;
    lastElevationCheckTick = now;
    lastElevationResult = false;

    var window = GetForegroundWindow();
    if (window == IntPtr.Zero) return false;
    uint processId;
    GetWindowThreadProcessId(window, out processId);
    if (processId == 0) return false;
    var handle = OpenProcess(PROCESS_QUERY_INFORMATION, false, processId);
    if (handle != IntPtr.Zero) {
      CloseHandle(handle);
      return false;
    }
    lastElevationResult = Marshal.GetLastWin32Error() == ERROR_ACCESS_DENIED;
    return lastElevationResult;
  }

  /**
   * Why injected input may not land, or null when nothing is in the way.
   *
   * Checked before every event rather than inferred from a failure, because
   * neither case produces one: SendInput happily succeeds against our own
   * desktop while the user is looking at another, and UIPI drops input to an
   * elevated window silently.
   *
   * Only secure-desktop stops the send (see the caller). elevated-window is
   * advisory - the caller sends anyway and lets Windows decide.
   */
  public static string BlockReason() {
    var desktop = InputDesktopName();
    if (desktop == null) return "secure-desktop";
    if (!string.Equals(desktop, "Default", StringComparison.OrdinalIgnoreCase)) {
      return "secure-desktop";
    }
    if (ForegroundOutranksUs()) return "elevated-window";
    return null;
  }

  [DllImport("user32.dll", EntryPoint = "SystemParametersInfoA")]
  private static extern bool SystemParametersInfo(uint action, uint param, int[] data, uint winIni);

  private const uint SPI_GETMOUSE = 0x0003;
  private const uint SPI_SETMOUSE = 0x0004;
  private static int[] savedMouseAcceleration = null;

  /**
   * Suspend "Enhance pointer precision" while the pointer is captive.
   *
   * Windows applies its acceleration curve to injected relative motion, and the
   * curve is savage at both ends. Measured on this host with the default
   * settings (thresholds 6/10, accel on): a 1px delta is swallowed entirely, a
   * 2px delta is swallowed entirely, and a 120px delta is delivered as 302px —
   * a 2.5x amplification. Fine aim becomes impossible and every flick overshoots,
   * which is the "fling" that makes shooters unplayable. Disabled, the same
   * sweep is 1:1 at every magnitude.
   *
   * The winIni argument is deliberately 0: without SPIF_UPDATEINIFILE the change is
   * runtime-only, so even a hard kill of this helper cannot outlive the session
   * — the user's saved preference is untouched on disk and returns at next
   * logon.
   */
  private static void SetRelativePointerMode(bool relative) {
    if (relative) {
      if (savedMouseAcceleration != null) return;
      var current = new int[3];
      if (!SystemParametersInfo(SPI_GETMOUSE, 0, current, 0)) return;
      savedMouseAcceleration = current;
      SystemParametersInfo(SPI_SETMOUSE, 0, new int[3] { 0, 0, 0 }, 0);
      return;
    }
    if (savedMouseAcceleration == null) return;
    SystemParametersInfo(SPI_SETMOUSE, 0, savedMouseAcceleration, 0);
    savedMouseAcceleration = null;
  }

  /** Restore the user's pointer settings; safe to call when already restored. */
  public static void RestorePointerMode() {
    SetRelativePointerMode(false);
  }

  /**
   * Whether some app has taken the cursor.
   *
   * Windows exposes no "is the pointer captured" query, but a hidden cursor is
   * the signal that always accompanies it: a game entering mouse-look hides
   * the pointer and switches to reading raw deltas. CURSOR_SHOWING clearing is
   * that transition, and it is what the controller mirrors into pointer lock.
   */
  public static bool CursorLocked() {
    var info = new CURSORINFO();
    info.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
    if (!GetCursorInfo(ref info)) return false;
    return (info.flags & CURSOR_SHOWING) == 0;
  }

  [DllImport("user32.dll")]
  private static extern IntPtr LoadCursor(IntPtr instance, int cursorName);

  private static System.Collections.Generic.Dictionary<IntPtr, string> knownCursors;

  private static void RegisterCursor(int id, string shape) {
    var handle = LoadCursor(IntPtr.Zero, id);
    if (handle != IntPtr.Zero && !knownCursors.ContainsKey(handle)) knownCursors[handle] = shape;
  }

  /**
   * The current global cursor as a CSS cursor keyword.
   *
   * The standard IDC_* cursors are shared system handles, so the handle that
   * GetCursorInfo reports can be compared against LoadCursor(NULL, IDC_*)
   * directly. Custom application cursors have private handles and report
   * "default" — matching their look is not possible from the outside.
   */
  public static string CursorShape() {
    if (knownCursors == null) {
      knownCursors = new System.Collections.Generic.Dictionary<IntPtr, string>();
      RegisterCursor(32512, "default");     // IDC_ARROW
      RegisterCursor(32513, "text");        // IDC_IBEAM
      RegisterCursor(32514, "wait");        // IDC_WAIT
      RegisterCursor(32515, "crosshair");   // IDC_CROSS
      RegisterCursor(32516, "default");     // IDC_UPARROW
      RegisterCursor(32642, "nwse-resize"); // IDC_SIZENWSE
      RegisterCursor(32643, "nesw-resize"); // IDC_SIZENESW
      RegisterCursor(32644, "ew-resize");   // IDC_SIZEWE
      RegisterCursor(32645, "ns-resize");   // IDC_SIZENS
      RegisterCursor(32646, "move");        // IDC_SIZEALL
      RegisterCursor(32648, "not-allowed"); // IDC_NO
      RegisterCursor(32649, "pointer");     // IDC_HAND
      RegisterCursor(32650, "progress");    // IDC_APPSTARTING
      RegisterCursor(32651, "help");        // IDC_HELP
    }
    var info = new CURSORINFO();
    info.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
    if (!GetCursorInfo(ref info)) return "default";
    if ((info.flags & CURSOR_SHOWING) == 0) return "none";
    string shape;
    return knownCursors.TryGetValue(info.hCursor, out shape) ? shape : "default";
  }

  /**
   * Extended-scan-code keys. These share a scan code with a numpad key and are
   * only told apart by the E0 prefix, so omitting the flag turns Arrow keys
   * into numpad digits and right-hand modifiers into their left twins.
   */
  private static bool IsExtendedKey(ushort virtualKey) {
    switch (virtualKey) {
      case 0x21: // PageUp
      case 0x22: // PageDown
      case 0x23: // End
      case 0x24: // Home
      case 0x25: // ArrowLeft
      case 0x26: // ArrowUp
      case 0x27: // ArrowRight
      case 0x28: // ArrowDown
      case 0x2C: // PrintScreen
      case 0x2D: // Insert
      case 0x2E: // Delete
      case 0x5B: // MetaLeft
      case 0x5C: // MetaRight
      case 0x6F: // NumpadDivide
      case 0x90: // NumLock
      case 0xA3: // ControlRight
      case 0xA5: // AltRight — also AltGr, which layouts read as Ctrl+Alt
        return true;
      default:
        return false;
    }
  }

  private static void SendChecked(INPUT input, string description) {
    var sent = SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT)));
    if (sent == 1) return;
    var code = Marshal.GetLastWin32Error();
    // A refusal means something outranked us between the pre-flight check and
    // this call — a UAC prompt opening is the usual race. That is a condition
    // to wait out, not a fault, so it is raised as its own type and the driver
    // loop reports it as blocked rather than failing the session.
    if (code == ERROR_ACCESS_DENIED) {
      throw new UnauthorizedAccessException("Windows blocked remote " + description + ".");
    }
    var suffix = code == 0 ? "" : " Windows error " + code + ".";
    throw new InvalidOperationException(
      "Windows rejected remote " + description +
      ". Make sure Solla Code is running in the signed-in desktop session and at the same " +
      "privilege level as the app being controlled." + suffix);
  }

  public static void Pointer(double normalizedX, double normalizedY, uint flags, int data) {
    // An absolute move means the cursor is free again, so the user's own
    // acceleration preference must come back. No-op when already restored.
    SetRelativePointerMode(false);
    var input = new INPUT {
      type = INPUT_MOUSE,
      data = new InputUnion {
        mouse = new MOUSEINPUT {
          dx = (int)Math.Round(Math.Max(0, Math.Min(1, normalizedX)) * 65535),
          dy = (int)Math.Round(Math.Max(0, Math.Min(1, normalizedY)) * 65535),
          mouseData = unchecked((uint)data),
          flags = flags | MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
          time = 0,
          extraInfo = UIntPtr.Zero
        }
      }
    };
    SendChecked(input, "pointer input");
  }

  /**
   * Relative motion, used while the remote app holds the pointer captive.
   *
   * An absolute warp is the wrong primitive for a game in mouse-look: the game
   * reads the delta between successive cursor positions, so a warp across the
   * screen reads as one enormous flick and the view spins. Sending the delta
   * itself keeps the magnitude the controller intended, and omitting
   * MOUSEEVENTF_ABSOLUTE keeps Windows from re-anchoring the cursor.
   */
  public static void MoveRelative(int dx, int dy) {
    // Entering relative motion is the signal that the pointer is captive.
    SetRelativePointerMode(true);
    if (dx == 0 && dy == 0) return;
    var input = new INPUT {
      type = INPUT_MOUSE,
      data = new InputUnion {
        mouse = new MOUSEINPUT {
          dx = dx,
          dy = dy,
          mouseData = 0,
          flags = MOUSEEVENTF_MOVE,
          time = 0,
          extraInfo = UIntPtr.Zero
        }
      }
    };
    SendChecked(input, "relative pointer input");
  }

  public static void Mouse(uint flags, int data) {
    var input = new INPUT {
      type = INPUT_MOUSE,
      data = new InputUnion {
        mouse = new MOUSEINPUT {
          dx = 0,
          dy = 0,
          mouseData = unchecked((uint)data),
          flags = flags,
          time = 0,
          extraInfo = UIntPtr.Zero
        }
      }
    };
    SendChecked(input, "mouse input");
  }

  private const uint KEYEVENTF_UNICODE = 0x0004;

  /**
   * Literal text injection, one UTF-16 unit per down/up pair. KEYEVENTF_UNICODE
   * bypasses the virtual-key layer entirely, so it types correctly on every
   * keyboard layout — which is why touch keyboards send text instead of codes.
   */
  public static void Text(string text) {
    foreach (var unit in text) {
      var down = new INPUT {
        type = INPUT_KEYBOARD,
        data = new InputUnion {
          keyboard = new KEYBDINPUT {
            virtualKey = 0,
            scanCode = unit,
            flags = KEYEVENTF_UNICODE,
            time = 0,
            extraInfo = UIntPtr.Zero
          }
        }
      };
      var up = new INPUT {
        type = INPUT_KEYBOARD,
        data = new InputUnion {
          keyboard = new KEYBDINPUT {
            virtualKey = 0,
            scanCode = unit,
            flags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
            time = 0,
            extraInfo = UIntPtr.Zero
          }
        }
      };
      SendChecked(down, "text input");
      SendChecked(up, "text input");
    }
  }

  public static void Key(ushort virtualKey, bool down) {
    var scanCode = (ushort)MapVirtualKey(virtualKey, MAPVK_VK_TO_VSC);
    var flags = down ? 0u : KEYEVENTF_KEYUP;
    if (scanCode != 0) {
      // Carry the scan code so DirectInput/Raw Input games see a real key. The
      // virtual key stays populated: Windows still derives WM_KEYDOWN from it
      // for ordinary windows, so desktop apps are unaffected.
      flags |= KEYEVENTF_SCANCODE;
      if (IsExtendedKey(virtualKey)) flags |= KEYEVENTF_EXTENDEDKEY;
    }
    var input = new INPUT {
      type = INPUT_KEYBOARD,
      data = new InputUnion {
        keyboard = new KEYBDINPUT {
          virtualKey = virtualKey,
          scanCode = scanCode,
          flags = flags,
          time = 0,
          extraInfo = UIntPtr.Zero
        }
      }
    };
    SendChecked(input, "keyboard input");
  }
}
'@

$keyCodes = @{
  Backspace=0x08; Tab=0x09; Enter=0x0D;
  # Side-specific virtual keys, not the ambiguous VK_SHIFT/CONTROL/MENU. Input
  # is injected by scan code so DirectInput games see a real key, and the scan
  # code is derived from the virtual key — so the generic form silently turns
  # every right-hand modifier into its left twin, and AltGr stops working on
  # layouts that need it.
  ShiftLeft=0xA0; ShiftRight=0xA1;
  ControlLeft=0xA2; ControlRight=0xA3; AltLeft=0xA4; AltRight=0xA5;
  Pause=0x13; CapsLock=0x14; Escape=0x1B; Space=0x20; PageUp=0x21;
  PageDown=0x22; End=0x23; Home=0x24; ArrowLeft=0x25; ArrowUp=0x26;
  ArrowRight=0x27; ArrowDown=0x28; PrintScreen=0x2C; Insert=0x2D;
  Delete=0x2E; Digit0=0x30; Digit1=0x31; Digit2=0x32; Digit3=0x33;
  Digit4=0x34; Digit5=0x35; Digit6=0x36; Digit7=0x37; Digit8=0x38;
  Digit9=0x39; KeyA=0x41; KeyB=0x42; KeyC=0x43; KeyD=0x44; KeyE=0x45;
  KeyF=0x46; KeyG=0x47; KeyH=0x48; KeyI=0x49; KeyJ=0x4A; KeyK=0x4B;
  KeyL=0x4C; KeyM=0x4D; KeyN=0x4E; KeyO=0x4F; KeyP=0x50; KeyQ=0x51;
  KeyR=0x52; KeyS=0x53; KeyT=0x54; KeyU=0x55; KeyV=0x56; KeyW=0x57;
  KeyX=0x58; KeyY=0x59; KeyZ=0x5A; MetaLeft=0x5B; MetaRight=0x5C;
  PrimaryLeft=0xA2; PrimaryRight=0xA3; Numpad0=0x60; Numpad1=0x61;
  Numpad2=0x62; Numpad3=0x63; Numpad4=0x64; Numpad5=0x65;
  Numpad6=0x66; Numpad7=0x67; Numpad8=0x68; Numpad9=0x69;
  NumpadMultiply=0x6A; NumpadAdd=0x6B; NumpadSubtract=0x6D;
  NumpadDecimal=0x6E; NumpadDivide=0x6F; F1=0x70; F2=0x71; F3=0x72;
  F4=0x73; F5=0x74; F6=0x75; F7=0x76; F8=0x77; F9=0x78; F10=0x79;
  F11=0x7A; F12=0x7B; NumLock=0x90; ScrollLock=0x91; Semicolon=0xBA;
  Equal=0xBB; Comma=0xBC; Minus=0xBD; Period=0xBE; Slash=0xBF;
  Backquote=0xC0; BracketLeft=0xDB; Backslash=0xDC; BracketRight=0xDD;
  Quote=0xDE
}

# Which of the tracked keys are modifiers, and which modifier each one is. A
# shortcut has to stay a shortcut, so the literal-text path below needs to tell
# Shift - the case it exists for - from Ctrl/Alt/Win.
$modifierKinds = @{
  ShiftLeft='shift'; ShiftRight='shift';
  ControlLeft='control'; ControlRight='control';
  AltLeft='alt'; AltRight='alt';
  MetaLeft='meta'; MetaRight='meta';
  PrimaryLeft='control'; PrimaryRight='control'
}

# What each key produces with no modifiers on a US layout. Only used to notice
# that a reported character cannot have come from the bare key.
$unshiftedChars = @{
  KeyA='a'; KeyB='b'; KeyC='c'; KeyD='d'; KeyE='e'; KeyF='f'; KeyG='g';
  KeyH='h'; KeyI='i'; KeyJ='j'; KeyK='k'; KeyL='l'; KeyM='m'; KeyN='n';
  KeyO='o'; KeyP='p'; KeyQ='q'; KeyR='r'; KeyS='s'; KeyT='t'; KeyU='u';
  KeyV='v'; KeyW='w'; KeyX='x'; KeyY='y'; KeyZ='z';
  Digit0='0'; Digit1='1'; Digit2='2'; Digit3='3'; Digit4='4';
  Digit5='5'; Digit6='6'; Digit7='7'; Digit8='8'; Digit9='9';
  Minus='-'; Equal='='; BracketLeft='['; BracketRight=']'; Backslash='\';
  Semicolon=';'; Quote="'"; Comma=','; Period='.'; Slash='/';
  # [char]0x60 is the backtick. A literal one would both end the template
  # holding this script and escape the next character in PowerShell.
  Backquote=([string][char]0x60)
}

$pressedKeys = @{}
$pressedButtons = @{}

<#
Whether Windows draws the UAC consent prompt on its separate secure desktop.

This is the difference between a secure-desktop block the owner can do
something about and one they cannot. With the prompt on the secure desktop
(the default, 1) nothing outside it can capture or type into it at all. With
it off (0) UAC draws on the ordinary desktop, so at minimum it becomes
VISIBLE over remote control - whether input also reaches it depends on UIPI,
since consent.exe outranks us either way.

Read, never written: turning this off is a real reduction in UAC's protection
and belongs to the person at the machine, not to a remote session. Cached
because it sits on the status path and a registry read per event is waste; a
change needs a UAC prompt, so a stale read cannot last long in practice.
#>
$script:secureDesktopPromptCache = $null
$script:secureDesktopPromptCachedAtTick = 0
function Get-SecureDesktopPrompt {
  $now = [Environment]::TickCount
  if (
    $null -ne $script:secureDesktopPromptCache -and
    [Math]::Abs($now - $script:secureDesktopPromptCachedAtTick) -lt 30000
  ) {
    return $script:secureDesktopPromptCache
  }
  $script:secureDesktopPromptCachedAtTick = $now
  # Absent means the Windows default, which is on.
  $value = 1
  try {
    $systemPolicyPath = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
    $entry = Get-ItemProperty -Path $systemPolicyPath -Name 'PromptOnSecureDesktop' -ErrorAction Stop
    if ($null -ne $entry -and $null -ne $entry.PromptOnSecureDesktop) {
      $value = [int]$entry.PromptOnSecureDesktop
    }
  } catch {
    $value = 1
  }
  $script:secureDesktopPromptCache = ($value -ne 0)
  return $script:secureDesktopPromptCache
}

function Test-NonShiftModifierHeld {
  foreach ($codeName in @($pressedKeys.Keys)) {
    $kind = $modifierKinds[[string]$codeName]
    if ($null -ne $kind -and $kind -ne 'shift') { return $true }
  }
  return $false
}

<#
Whether this keystroke has to be typed as text rather than posted as a key.

Touch keyboards never send a Shift key of their own: "@" arrives as one event
with key "@" and code "Digit2". Posting that code produces "2", because the
code table is the unshifted US layout - the same reason a capital letter
arrived lowercase.

The test is that the reported character cannot have come from the bare key.
That keeps every held key on the key path, which matters: a game holding W
needs a real down edge, and typing it as text would fire once and never
repeat. A character the key really does produce is left alone for the same
reason.
#>
function Test-NeedsLiteralText($eventData) {
  if ($eventData.action -ne 'down') { return $false }
  $key = $eventData.key
  if ($key -isnot [string] -or $key.Length -ne 1) { return $false }
  # A Ctrl/Alt/Win combination is a shortcut, not typing: Ctrl+2 must stay
  # Ctrl+2. Shift alone is the case this exists for.
  if (Test-NonShiftModifierHeld) { return $false }
  $bare = $unshiftedChars[[string]$eventData.code]
  if ($null -eq $bare) { return $false }
  # -cne, not -ne: PowerShell comparison is case-insensitive by default, which
  # would make "A" equal "a" and send every capital down the unshifted path.
  return ([string]$key -cne [string]$bare)
}

function Set-PointerPosition($eventData) {
  [SollaRemoteInput]::Pointer([double]$eventData.x, [double]$eventData.y, 0, 0)
}

function Get-MouseFlag([string]$button, [string]$action) {
  # Release the physical button we pressed, even if the host preference changes mid-drag.
  if ($pressedButtons.ContainsKey($button)) {
    $upFlag = [uint32]$pressedButtons[$button]
    return $(if ($action -eq 'down') { $upFlag -shr 1 } else { $upFlag })
  }
  if ($button -ne 'middle' -and [SollaRemoteInput]::ButtonsSwapped()) {
    $button = $(if ($button -eq 'right') { 'left' } else { 'right' })
  }
  if ($button -eq 'right') { return $(if ($action -eq 'down') { 0x0008 } else { 0x0010 }) }
  if ($button -eq 'middle') { return $(if ($action -eq 'down') { 0x0020 } else { 0x0040 }) }
  return $(if ($action -eq 'down') { 0x0002 } else { 0x0004 })
}

function Invoke-RemoteInput($eventData) {
  if ($eventData.type -eq 'pointer') {
    $flag = if ($eventData.action -eq 'move') {
      0
    } else {
      Get-MouseFlag $eventData.button $eventData.action
    }
    # Relative motion when the controller is in pointer lock. Button events
    # still ride the relative path so a click never warps the aim point: with
    # the cursor captive, x/y describe a position the game does not use.
    $hasDelta = ($null -ne $eventData.dx) -or ($null -ne $eventData.dy)
    if ($hasDelta) {
      $dx = 0
      $dy = 0
      if ($null -ne $eventData.dx) { $dx = [int][Math]::Round([double]$eventData.dx) }
      if ($null -ne $eventData.dy) { $dy = [int][Math]::Round([double]$eventData.dy) }
      [SollaRemoteInput]::MoveRelative($dx, $dy)
      if ($flag -ne 0) { [SollaRemoteInput]::Mouse([uint32]$flag, 0) }
      if ($eventData.action -ne 'move') {
        if ($eventData.action -eq 'down') { $pressedButtons[$eventData.button] = ($flag -shl 1) }
        else { $pressedButtons.Remove([string]$eventData.button) }
      }
      return
    }
    [SollaRemoteInput]::Pointer(
      [double]$eventData.x,
      [double]$eventData.y,
      [uint32]$flag,
      0
    )
    if ($eventData.action -ne 'move') {
      if ($eventData.action -eq 'down') { $pressedButtons[$eventData.button] = ($flag -shl 1) }
      else { $pressedButtons.Remove([string]$eventData.button) }
    }
    return
  }
  if ($eventData.type -eq 'wheel') {
    Set-PointerPosition $eventData
    $vertical = [Math]::Round([Math]::Max(-2000, [Math]::Min(2000, -[double]$eventData.deltaY)))
    $horizontal = [Math]::Round([Math]::Max(-2000, [Math]::Min(2000, -[double]$eventData.deltaX)))
    if ($vertical -ne 0) { [SollaRemoteInput]::Mouse(0x0800, $vertical) }
    if ($horizontal -ne 0) { [SollaRemoteInput]::Mouse(0x1000, $horizontal) }
    return
  }
  if ($eventData.type -eq 'key') {
    $virtualKey = $keyCodes[[string]$eventData.code]
    if ($null -eq $virtualKey) { return }
    if (Test-NeedsLiteralText $eventData) {
      [SollaRemoteInput]::Text([string]$eventData.key)
      return
    }
    $down = $eventData.action -eq 'down'
    [SollaRemoteInput]::Key([uint16]$virtualKey, $down)
    if ($down) { $pressedKeys[[string]$eventData.code] = [uint16]$virtualKey }
    else { $pressedKeys.Remove([string]$eventData.code) }
    return
  }
  if ($eventData.type -eq 'text') {
    [SollaRemoteInput]::Text([string]$eventData.text)
  }
}

function Reset-RemoteInput {
  foreach ($virtualKey in @($pressedKeys.Values)) {
    [SollaRemoteInput]::Key([uint16]$virtualKey, $false)
  }
  foreach ($button in @($pressedButtons.Keys)) {
    [SollaRemoteInput]::Mouse((Get-MouseFlag ([string]$button) 'up'), 0)
  }
  $pressedKeys.Clear()
  $pressedButtons.Clear()
  [SollaRemoteInput]::RestorePointerMode()
}

# True while the host desktop is unreachable, so the first event that gets
# through again knows it has to clean up after the outage.
$script:wasBlocked = $false

function Resume-AfterBlock {
  if (-not $script:wasBlocked) { return }
  # Anything held when input was taken away is still physically down over
  # there, and the controller sent its key-ups into the void meanwhile. Release
  # everything before resuming so the desktop does not come back with a stuck
  # modifier.
  Reset-RemoteInput
  $script:wasBlocked = $false
}

while (($line = [Console]::In.ReadLine()) -ne $null) {
  $command = $null
  try {
    $command = $line | ConvertFrom-Json
    if ($command.kind -eq 'reset') {
      Reset-RemoteInput
      $script:wasBlocked = $false
      [Console]::Out.WriteLine((@{ id = $command.id; ok = $true } | ConvertTo-Json -Compress))
      continue
    }
    if ($command.kind -eq 'cursor') {
      # The lock poll doubles as the recovery detector: it keeps running while
      # the desktop is unreachable, so the session learns that input came back
      # even if nobody is typing.
      $blocked = [SollaRemoteInput]::BlockReason()
      $locked = [SollaRemoteInput]::CursorLocked()
      $reply = @{ id = $command.id; ok = $true; locked = $locked }
      $reply.cursor = [SollaRemoteInput]::CursorShape()
      if ($null -ne $blocked) {
        $reply.blocked = $blocked
        $reply.secureDesktopPrompt = (Get-SecureDesktopPrompt)
      }
      [Console]::Out.WriteLine(($reply | ConvertTo-Json -Compress))
      continue
    }

    $blocked = [SollaRemoteInput]::BlockReason()
    if ($blocked -eq 'secure-desktop') {
      # The only condition worth refusing. UAC, the lock screen and
      # Ctrl+Alt+Del live on a desktop this process cannot open, so SendInput
      # would succeed against our OWN desktop instead - delivering the
      # keystrokes to whatever window happens to be focused there. Someone
      # typing a password into a UAC prompt would type it into that window
      # in the clear. Dropping it protects them; this is not a failure.
      $script:wasBlocked = $true
      [Console]::Out.WriteLine((@{
        id = $command.id
        ok = $true
        blocked = $blocked
        # Lets the viewer separate "nothing can be done from here" from "this
        # machine is one setting away from showing you the prompt".
        secureDesktopPrompt = (Get-SecureDesktopPrompt)
      } | ConvertTo-Json -Compress))
      continue
    }
    if ($null -ne $blocked) {
      # Everything else - an elevated foreground window - is advisory. Windows
      # drops the event itself under UIPI, and the event goes to the right
      # desktop either way, so attempting costs nothing and refusing would
      # strand someone whose detection was merely wrong: OpenProcess also
      # fails with ACCESS_DENIED for protected processes that are not
      # actually elevated.
      $script:wasBlocked = $true
    } else {
      Resume-AfterBlock
    }
    Invoke-RemoteInput $command.input
    $reply = @{ id = $command.id; ok = $true }
    if ($null -ne $blocked) { $reply.blocked = $blocked }
    [Console]::Out.WriteLine(($reply | ConvertTo-Json -Compress))
  } catch [System.UnauthorizedAccessException] {
    $script:wasBlocked = $true
    $id = if ($null -ne $command) { $command.id } else { -1 }
    [Console]::Out.WriteLine((@{ id = $id; ok = $true; blocked = 'elevated-window' } | ConvertTo-Json -Compress))
  } catch {
    $id = if ($null -ne $command) { $command.id } else { -1 }
    [Console]::Out.WriteLine((@{ id = $id; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
  }
}
Reset-RemoteInput
`;
