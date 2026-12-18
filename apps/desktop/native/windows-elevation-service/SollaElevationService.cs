// Solla Code Windows Elevation Service (LocalSystem + active-desktop workers)
//
// Compiles cleanly on Windows 10/11 with the built-in .NET Framework 4.8 C# compiler:
//   csc.exe /target:exe /optimize+ /platform:x64 ^
//     /r:System.ServiceProcess.dll /r:System.Drawing.dll /r:UIAutomationClient.dll /r:UIAutomationTypes.dll ^
//     /r:WindowsBase.dll /r:System.Web.Extensions.dll ^
//     /out:SollaElevationService.exe SollaElevationService.cs
//
// Architecture & Safety Invariants (see docs/project/uac-over-remote-control.md):
// 1. Windows Service running as NT AUTHORITY\SYSTEM from an admin-owned
//    `%ProgramData%\Solla Code\ElevationService` directory with a local-only Named Pipe
//    (`\\.\pipe\solla-elevation-v1`) whose PipeSecurity DACL allows only LocalSystem,
//    Administrators, and the active console interactive user, explicitly denying
//    NetworkSid. Every request is additionally gated fail-closed by BOTH:
//      (a) kernel-verified caller executable identity (`GetNamedPipeClientProcessId` +
//          `QueryFullProcessImageNameW` matching `authorized-client.json`), AND
//      (b) mutual HMAC-SHA256 challenge-response proof derived from the 256-bit
//          `authToken` stored in `authorized-client.json` (ACL-restricted to SYSTEM and
//          Administrators).
// 2. Never leaves a long-lived thread attached to `WinSta0\Winlogon`.
//    - UAC approval cards (`poll`/`respond`) and secure-desktop frames (`capture-secure-desktop`)
//      run in short-lived `--winlogon-worker` processes bound to a
//      `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object.
//    - Remote Control input (`remote-input-session`) runs a per-session `--remote-input-worker`
//      process in the active console session on `WinSta0\Default` with SYSTEM + UIAccess so
//      SendInput reaches elevated windows (`Taskmgr.exe`, admin terminals) and Windows Security
//      passkey / Windows Hello dialogs (`CredentialUIBroker.exe`). Whenever the active input
//      desktop switches to `Winlogon`, each input/cursor call executes on a short-lived thread
//      that attaches to the input desktop, injects, closes its handle, and exits immediately.
// 3. Fail-closed secure-desktop capture & UAC injection: re-verifies `OpenInputDesktop` ==
//    "Winlogon" before and after pixel capture or UAC card response. Never returns a stale
//    Default-desktop frame from `capture-secure-desktop`.
// 4. Secrets (passwords / Windows Hello PINs) are held in memory only for the single
//    injection call, never written to disk or event logs, and cleared immediately.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

namespace SollaElevation {
  internal static class Program {
    internal const string ServiceName = "SollaElevationService";
    internal const string PipeName = "solla-elevation-v1";
    internal const string WorkerPipePrefix = "solla-elevation-worker-";
    internal const string AuthorizedClientConfigFileName = "authorized-client.json";
    internal const int ProtocolVersion = 2;

    public static int Main(string[] args) {
      EnableDpiAwareness();
      if (args.Length >= 2 && string.Equals(args[0], "--winlogon-worker", StringComparison.OrdinalIgnoreCase)) {
        return WinlogonWorker.Run(args[1]);
      }
      if (args.Length >= 2 && string.Equals(args[0], "--remote-input-worker", StringComparison.OrdinalIgnoreCase)) {
        return RemoteInputWorker.Run(args[1]);
      }
      if (Environment.UserInteractive) {
        Console.Error.WriteLine("SollaElevationService must be installed and started as a Windows service.");
        return 1;
      }
      ServiceBase.Run(new ElevationHostService());
      return 0;
    }

    private static void EnableDpiAwareness() {
      try {
        // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        if (NativeMethods.SetProcessDpiAwarenessContext(new IntPtr(-4))) {
          return;
        }
      } catch {
        // Older Windows builds fall back to SetProcessDPIAware.
      }
      try {
        NativeMethods.SetProcessDPIAware();
      } catch {
        // Ignore if unavailable.
      }
    }
  }

  internal sealed class ElevationHostService : ServiceBase {
    private const int MaxConcurrentClients = 8;
    private const int MaxInitialRequestBytes = 64 * 1024;
    private const int MaxWorkerResponseBytes = 8 * 1024 * 1024;
    private const int InitialRequestReadTimeoutMs = 5000;
    private const int WorkerInputReadTimeoutMs = 5000;
    private const int WinlogonWorkerReadTimeoutMs = 8000;

    private readonly CancellationTokenSource _cts = new CancellationTokenSource();
    private readonly SemaphoreSlim _clientSlots = new SemaphoreSlim(MaxConcurrentClients, MaxConcurrentClients);
    private Thread _pipeThread;

    public ElevationHostService() {
      ServiceName = Program.ServiceName;
      CanStop = true;
      CanShutdown = true;
    }

    protected override void OnStart(string[] args) {
      _pipeThread = new Thread(RunPipeLoop) { IsBackground = true };
      _pipeThread.Start();
    }

    protected override void OnStop() {
      _cts.Cancel();
    }

    private void RunPipeLoop() {
      while (!_cts.IsCancellationRequested) {
        NamedPipeServerStream server = null;
        try {
          var security = BuildPipeSecurity();
          server = new NamedPipeServerStream(
            Program.PipeName,
            PipeDirection.InOut,
            NamedPipeServerStream.MaxAllowedServerInstances,
            PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous,
            64 * 1024,
            2 * 1024 * 1024,
            security
          );
          var asyncWait = server.BeginWaitForConnection(null, null);
          var handles = new WaitHandle[] { asyncWait.AsyncWaitHandle, _cts.Token.WaitHandle };
          var signaled = WaitHandle.WaitAny(handles);
          if (signaled != 0) {
            server.Dispose();
            break;
          }
          server.EndWaitForConnection(asyncWait);
          var accepted = server;
          server = null;
          if (!_clientSlots.Wait(0)) {
            accepted.Dispose();
            continue;
          }
          ThreadPool.QueueUserWorkItem(delegate {
            try {
              using (accepted) {
                HandleClient(accepted, _cts.Token);
              }
            } catch {
              // Individual client errors must never bring down the pipe accept loop.
            } finally {
              _clientSlots.Release();
            }
          });
        } catch (OperationCanceledException) {
          if (server != null) server.Dispose();
          break;
        } catch {
          if (server != null) server.Dispose();
          Thread.Sleep(250);
        }
      }
    }

    private static PipeSecurity BuildPipeSecurity() {
      var security = new PipeSecurity();
      security.AddAccessRule(new PipeAccessRule(
        new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
        PipeAccessRights.FullControl,
        AccessControlType.Allow
      ));
      security.AddAccessRule(new PipeAccessRule(
        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
        PipeAccessRights.FullControl,
        AccessControlType.Allow
      ));
      // Allow only the local interactive console user (never network / remote SMB clients).
      security.AddAccessRule(new PipeAccessRule(
        new SecurityIdentifier(WellKnownSidType.InteractiveSid, null),
        PipeAccessRights.ReadWrite,
        AccessControlType.Allow
      ));
      security.AddAccessRule(new PipeAccessRule(
        new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
        PipeAccessRights.FullControl,
        AccessControlType.Deny
      ));
      return security;
    }

    private sealed class AuthorizedClientConfig {
      public string ClientExePath;
      public string AuthToken;
    }

    private static readonly object AuthorizedClientLock = new object();
    private static DateTime CachedAuthorizedClientMtimeUtc = DateTime.MinValue;
    private static AuthorizedClientConfig CachedAuthorizedClient = null;

    private static string NormalizeWindowsExecutablePath(string rawPath) {
      if (string.IsNullOrWhiteSpace(rawPath)) return null;
      var trimmed = rawPath.Trim();
      if (trimmed.StartsWith("\\\\?\\", StringComparison.Ordinal)) {
        trimmed = trimmed.Substring(4);
      }
      try {
        return Path.GetFullPath(trimmed);
      } catch {
        return null;
      }
    }

    private static AuthorizedClientConfig LoadAuthorizedClientConfig(JavaScriptSerializer serializer) {
      var configPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, Program.AuthorizedClientConfigFileName);
      lock (AuthorizedClientLock) {
        try {
          if (!File.Exists(configPath)) {
            CachedAuthorizedClient = null;
            CachedAuthorizedClientMtimeUtc = DateTime.MinValue;
            return null;
          }
          var mtimeUtc = File.GetLastWriteTimeUtc(configPath);
          if (CachedAuthorizedClient != null && mtimeUtc == CachedAuthorizedClientMtimeUtc) {
            return CachedAuthorizedClient;
          }
          var raw = File.ReadAllText(configPath, Encoding.UTF8);
          var parsed = serializer.Deserialize<Dictionary<string, object>>(raw);
          if (parsed == null) {
            CachedAuthorizedClient = null;
            return null;
          }
          var clientExe = parsed.ContainsKey("clientExePath") ? parsed["clientExePath"] as string : null;
          var authToken = parsed.ContainsKey("authToken") ? parsed["authToken"] as string : null;
          var normalizedExe = NormalizeWindowsExecutablePath(clientExe);
          if (string.IsNullOrEmpty(normalizedExe) || string.IsNullOrEmpty(authToken) || authToken.Trim().Length < 32) {
            CachedAuthorizedClient = null;
            return null;
          }
          CachedAuthorizedClient = new AuthorizedClientConfig {
            ClientExePath = normalizedExe,
            AuthToken = authToken.Trim(),
          };
          CachedAuthorizedClientMtimeUtc = mtimeUtc;
          return CachedAuthorizedClient;
        } catch {
          CachedAuthorizedClient = null;
          return null;
        }
      }
    }

    private static string TryGetPipeClientExecutablePath(NamedPipeServerStream pipe) {
      if (pipe == null) return null;
      var safeHandle = pipe.SafePipeHandle;
      if (safeHandle == null || safeHandle.IsInvalid || safeHandle.IsClosed) return null;
      var addedRef = false;
      uint clientPid = 0;
      try {
        safeHandle.DangerousAddRef(ref addedRef);
        if (!NativeMethods.GetNamedPipeClientProcessId(safeHandle.DangerousGetHandle(), out clientPid) || clientPid == 0) {
          return null;
        }
      } catch {
        return null;
      } finally {
        if (addedRef) safeHandle.DangerousRelease();
      }
      var processHandle = NativeMethods.OpenProcess(NativeMethods.PROCESS_QUERY_LIMITED_INFORMATION, false, clientPid);
      if (processHandle == IntPtr.Zero) return null;
      try {
        uint capacity = 1024;
        var buffer = new StringBuilder((int)capacity);
        if (!NativeMethods.QueryFullProcessImageNameW(processHandle, 0, buffer, ref capacity)) {
          return null;
        }
        return NormalizeWindowsExecutablePath(buffer.ToString());
      } catch {
        return null;
      } finally {
        NativeMethods.CloseHandle(processHandle);
      }
    }

    private static bool FixedTimeEquals(string expected, string provided) {
      if (string.IsNullOrEmpty(expected) || string.IsNullOrEmpty(provided)) return false;
      var expectedBytes = Encoding.UTF8.GetBytes(expected);
      var providedBytes = Encoding.UTF8.GetBytes(provided);
      var diff = expectedBytes.Length ^ providedBytes.Length;
      var length = Math.Min(expectedBytes.Length, providedBytes.Length);
      for (var i = 0; i < length; i++) {
        diff |= expectedBytes[i] ^ providedBytes[i];
      }
      return diff == 0;
    }

    private sealed class BoundedPipeLineReader {
      private readonly NamedPipeServerStream _pipe;
      private readonly byte[] _buffer = new byte[4096];
      private int _offset = 0;
      private int _count = 0;

      public BoundedPipeLineReader(NamedPipeServerStream pipe) {
        _pipe = pipe;
      }

      public bool TryReadLine(
        int maxBytes,
        int timeoutMs,
        CancellationToken stopToken,
        out string line,
        out string error
      ) {
        line = null;
        error = null;
        var stopwatch = timeoutMs > 0 ? Stopwatch.StartNew() : null;
        using (var lineBytes = new MemoryStream()) {
          while (!stopToken.IsCancellationRequested) {
            while (_offset < _count) {
              var b = _buffer[_offset++];
              if (b == (byte)'\n') {
                var arr = lineBytes.ToArray();
                var len = arr.Length;
                if (len > 0 && arr[len - 1] == (byte)'\r') {
                  len -= 1;
                }
                line = Encoding.UTF8.GetString(arr, 0, len);
                return true;
              }
              if (lineBytes.Length >= maxBytes) {
                error = "Request exceeded maximum allowed size.";
                return false;
              }
              lineBytes.WriteByte(b);
            }

            var remainingMs = Timeout.Infinite;
            if (stopwatch != null) {
              remainingMs = timeoutMs - (int)stopwatch.ElapsedMilliseconds;
              if (remainingMs <= 0) {
                error = "Timed out waiting for elevation request.";
                return false;
              }
            }

            IAsyncResult asyncRead = _pipe.BeginRead(_buffer, 0, _buffer.Length, null, null);
            var handles = new WaitHandle[] { asyncRead.AsyncWaitHandle, stopToken.WaitHandle };
            var signaled = WaitHandle.WaitAny(handles, remainingMs);
            if (signaled != 0) {
              error = signaled == WaitHandle.WaitTimeout
                ? "Timed out waiting for elevation request."
                : "Service stopping.";
              return false;
            }
            var read = _pipe.EndRead(asyncRead);
            if (read <= 0) {
              if (lineBytes.Length == 0) {
                line = null;
                return true;
              }
              var arr = lineBytes.ToArray();
              var len = arr.Length;
              if (len > 0 && arr[len - 1] == (byte)'\r') {
                len -= 1;
              }
              line = Encoding.UTF8.GetString(arr, 0, len);
              return true;
            }
            _offset = 0;
            _count = read;
          }
        }
        error = "Service stopping.";
        return false;
      }
    }

    private static bool VerifyAuthorizedClientProcess(
      NamedPipeServerStream pipe,
      JavaScriptSerializer serializer,
      out AuthorizedClientConfig config,
      out string errorMessage
    ) {
      errorMessage = null;
      config = LoadAuthorizedClientConfig(serializer);
      if (config == null) {
        errorMessage = "Elevation service is not configured for an authorized client. Re-install the service.";
        return false;
      }
      var callerExePath = TryGetPipeClientExecutablePath(pipe);
      if (string.IsNullOrEmpty(callerExePath) || !string.Equals(callerExePath, config.ClientExePath, StringComparison.OrdinalIgnoreCase)) {
        errorMessage = "Unauthorized elevation pipe client.";
        return false;
      }
      return true;
    }

    private static string ComputeChallengeProofHex(string authToken, string purpose, string clientNonce, string serverNonce) {
      using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(authToken))) {
        var bytes = hmac.ComputeHash(Encoding.UTF8.GetBytes(purpose + ":" + clientNonce + ":" + serverNonce));
        var sb = new StringBuilder(bytes.Length * 2);
        for (int i = 0; i < bytes.Length; i++) {
          sb.Append(bytes[i].ToString("x2"));
        }
        return sb.ToString();
      }
    }

    private static string GenerateNonceHex() {
      var bytes = new byte[16];
      using (var rng = RandomNumberGenerator.Create()) {
        rng.GetBytes(bytes);
      }
      var sb = new StringBuilder(bytes.Length * 2);
      for (int i = 0; i < bytes.Length; i++) {
        sb.Append(bytes[i].ToString("x2"));
      }
      return sb.ToString();
    }

    private static bool IsValidNonceHex(string nonce) {
      if (string.IsNullOrEmpty(nonce) || nonce.Length < 16 || nonce.Length > 64) return false;
      for (int i = 0; i < nonce.Length; i++) {
        var c = nonce[i];
        var isHex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
        if (!isHex) return false;
      }
      return true;
    }

    private static bool VerifyAuthorizedClientToken(
      AuthorizedClientConfig config,
      Dictionary<string, object> request,
      string challengeClientNonce,
      string challengeServerNonce,
      out string errorMessage
    ) {
      errorMessage = null;
      if (string.IsNullOrEmpty(challengeClientNonce) || string.IsNullOrEmpty(challengeServerNonce)) {
        errorMessage = "Challenge handshake required.";
        return false;
      }
      var providedProof = request != null && request.ContainsKey("clientProof") ? request["clientProof"] as string : null;
      var expectedProof = ComputeChallengeProofHex(config.AuthToken, "solla-elev-client", challengeClientNonce, challengeServerNonce);
      if (!FixedTimeEquals(expectedProof, providedProof)) {
        errorMessage = "Unauthorized elevation pipe proof.";
        return false;
      }
      return true;
    }

    private static void HandleClient(NamedPipeServerStream pipe, CancellationToken stopToken) {
      var requestSerializer = new JavaScriptSerializer { MaxJsonLength = MaxInitialRequestBytes };
      var responseSerializer = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };

      // Verify caller executable identity via kernel pipe PID BEFORE reading or
      // deserializing any bytes from an untrusted interactive process.
      AuthorizedClientConfig config;
      string authError;
      if (!VerifyAuthorizedClientProcess(pipe, requestSerializer, out config, out authError)) {
        return;
      }

      var lineReader = new BoundedPipeLineReader(pipe);
      using (var writer = new StreamWriter(pipe, new UTF8Encoding(false), 8192, true) { AutoFlush = true }) {
        string line;
        string readError;
        if (!lineReader.TryReadLine(MaxInitialRequestBytes, InitialRequestReadTimeoutMs, stopToken, out line, out readError)) {
          if (!string.IsNullOrEmpty(readError)) {
            writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = readError }));
          }
          return;
        }
        if (string.IsNullOrWhiteSpace(line)) return;
        Dictionary<string, object> request;
        try {
          request = requestSerializer.Deserialize<Dictionary<string, object>>(line);
        } catch {
          writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = "Invalid JSON request." }));
          return;
        }
        if (request == null) {
          writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = "Invalid JSON request." }));
          return;
        }

        var initialKind = request.ContainsKey("kind") ? Convert.ToString(request["kind"]) : "";
        if (initialKind != "challenge") {
          writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = "Challenge handshake required." }));
          return;
        }
        var clientNonce = request.ContainsKey("clientNonce") ? request["clientNonce"] as string : null;
        if (!IsValidNonceHex(clientNonce)) {
          writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = "Invalid challenge nonce." }));
          return;
        }
        var challengeClientNonce = clientNonce;
        var challengeServerNonce = GenerateNonceHex();
        var serverProof = ComputeChallengeProofHex(config.AuthToken, "solla-elev-server", challengeClientNonce, challengeServerNonce);
        writer.WriteLine(responseSerializer.Serialize(new {
          ok = true,
          serverNonce = challengeServerNonce,
          serverProof = serverProof,
        }));
        if (!lineReader.TryReadLine(MaxInitialRequestBytes, InitialRequestReadTimeoutMs, stopToken, out line, out readError)) {
          if (!string.IsNullOrEmpty(readError)) {
            writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = readError }));
          }
          return;
        }
        if (string.IsNullOrWhiteSpace(line)) return;
        try {
          request = requestSerializer.Deserialize<Dictionary<string, object>>(line);
        } catch {
          writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = "Invalid JSON request." }));
          return;
        }
        if (request == null) {
          writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = "Invalid JSON request." }));
          return;
        }

        if (!VerifyAuthorizedClientToken(config, request, challengeClientNonce, challengeServerNonce, out authError)) {
          writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = authError }));
          return;
        }
        request.Remove("authToken");
        request.Remove("clientProof");
        var sanitizedLine = requestSerializer.Serialize(request);
        var kind = request.ContainsKey("kind") ? Convert.ToString(request["kind"]) : "";
        if (kind == "ping") {
          writer.WriteLine(responseSerializer.Serialize(new { ok = true, version = Program.ProtocolVersion }));
          return;
        }
        if (kind == "poll" || kind == "respond" || kind == "capture-secure-desktop") {
          var result = RunOneShotWinlogonWorker(sanitizedLine, responseSerializer, stopToken);
          writer.WriteLine(result);
          return;
        }
        if (kind == "remote-input-session") {
          RunRemoteInputSessionBridge(lineReader, writer, responseSerializer, stopToken);
          return;
        }
        writer.WriteLine(responseSerializer.Serialize(new { ok = false, error = "Unknown request kind." }));
      }
    }

    private static void RunRemoteInputSessionBridge(
      BoundedPipeLineReader clientReader,
      StreamWriter clientWriter,
      JavaScriptSerializer serializer,
      CancellationToken stopToken
    ) {
      var sessionId = NativeMethods.WTSGetActiveConsoleSessionId();
      if (sessionId == 0xFFFFFFFF) {
        clientWriter.WriteLine(serializer.Serialize(new { ok = false, error = "No active console session." }));
        return;
      }

      var workerPipeName = Program.WorkerPipePrefix + Guid.NewGuid().ToString("N");
      var workerSecurity = BuildLocalSystemPipeSecurity();
      IntPtr jobHandle = IntPtr.Zero;
      IntPtr processHandle = IntPtr.Zero;
      try {
        using (var workerPipe = new NamedPipeServerStream(
          workerPipeName,
          PipeDirection.InOut,
          1,
          PipeTransmissionMode.Byte,
          PipeOptions.Asynchronous,
          64 * 1024,
          1024 * 1024,
          workerSecurity
        )) {
          var wait = workerPipe.BeginWaitForConnection(null, null);
          if (!SpawnSessionWorker(sessionId, "WinSta0\\Default", "--remote-input-worker", workerPipeName, out jobHandle, out processHandle)) {
            clientWriter.WriteLine(serializer.Serialize(new { ok = false, error = "Could not launch remote-input worker." }));
            return;
          }
          var waitIndex = WaitHandle.WaitAny(new[] { wait.AsyncWaitHandle, stopToken.WaitHandle }, 4000);
          if (waitIndex != 0) {
            clientWriter.WriteLine(serializer.Serialize(new { ok = false, error = "Timed out waiting for remote-input worker." }));
            return;
          }
          workerPipe.EndWaitForConnection(wait);
          var workerReader = new BoundedPipeLineReader(workerPipe);
          using (var workerWriter = new StreamWriter(workerPipe, new UTF8Encoding(false), 8192, true) { AutoFlush = true }) {
            clientWriter.WriteLine(serializer.Serialize(new { ok = true, ready = true, version = Program.ProtocolVersion }));
            while (!stopToken.IsCancellationRequested) {
              string cmdLine;
              string cmdReadError;
              if (!clientReader.TryReadLine(MaxInitialRequestBytes, Timeout.Infinite, stopToken, out cmdLine, out cmdReadError)) {
                break;
              }
              if (cmdLine == null) break;
              if (string.IsNullOrWhiteSpace(cmdLine)) continue;
              // If the active console session switched (e.g. Fast User Switching / RDP),
              // drop this session cleanly so the client reconnects to the new session.
              if (NativeMethods.WTSGetActiveConsoleSessionId() != sessionId) {
                break;
              }
              workerWriter.WriteLine(cmdLine);
              string reply;
              string workerReadError;
              if (!workerReader.TryReadLine(MaxWorkerResponseBytes, WorkerInputReadTimeoutMs, stopToken, out reply, out workerReadError)) {
                break;
              }
              if (reply == null) break;
              clientWriter.WriteLine(reply);
            }
          }
        }
      } catch {
        // Pipe closed or worker exited; clean up via Job Object below.
      } finally {
        if (jobHandle != IntPtr.Zero) NativeMethods.CloseHandle(jobHandle);
        if (processHandle != IntPtr.Zero) NativeMethods.CloseHandle(processHandle);
      }
    }

    private static string RunOneShotWinlogonWorker(string requestLine, JavaScriptSerializer serializer, CancellationToken stopToken) {
      var sessionId = NativeMethods.WTSGetActiveConsoleSessionId();
      if (sessionId == 0xFFFFFFFF) {
        return serializer.Serialize(new { ok = true, prompt = (object)null, active = false });
      }

      var workerPipeName = Program.WorkerPipePrefix + Guid.NewGuid().ToString("N");
      var workerSecurity = BuildLocalSystemPipeSecurity();
      IntPtr jobHandle = IntPtr.Zero;
      IntPtr processHandle = IntPtr.Zero;
      try {
        using (var workerPipe = new NamedPipeServerStream(
          workerPipeName,
          PipeDirection.InOut,
          1,
          PipeTransmissionMode.Byte,
          PipeOptions.Asynchronous,
          64 * 1024,
          2 * 1024 * 1024,
          workerSecurity
        )) {
          var wait = workerPipe.BeginWaitForConnection(null, null);
          if (!SpawnSessionWorker(sessionId, "WinSta0\\Winlogon", "--winlogon-worker", workerPipeName, out jobHandle, out processHandle)) {
            return serializer.Serialize(new { ok = false, error = "Could not launch Winlogon helper." });
          }
          var waitIndex = WaitHandle.WaitAny(new[] { wait.AsyncWaitHandle, stopToken.WaitHandle }, 3500);
          if (waitIndex != 0) {
            return serializer.Serialize(new { ok = false, error = "Timed out waiting for Winlogon helper." });
          }
          workerPipe.EndWaitForConnection(wait);
          var workerReader = new BoundedPipeLineReader(workerPipe);
          using (var writer = new StreamWriter(workerPipe, new UTF8Encoding(false), 8192, true) { AutoFlush = true }) {
            writer.WriteLine(requestLine);
            string reply;
            string workerReadError;
            if (!workerReader.TryReadLine(MaxWorkerResponseBytes, WinlogonWorkerReadTimeoutMs, stopToken, out reply, out workerReadError)) {
              return serializer.Serialize(new {
                ok = false,
                error = string.IsNullOrEmpty(workerReadError) ? "Winlogon helper timed out." : workerReadError
              });
            }
            return string.IsNullOrWhiteSpace(reply)
              ? serializer.Serialize(new { ok = true, prompt = (object)null, active = false })
              : reply;
          }
        }
      } catch (Exception ex) {
        return serializer.Serialize(new { ok = false, error = ex.Message });
      } finally {
        // Closing the kill-on-close Job Object guarantees the Winlogon worker never outlives this call.
        if (jobHandle != IntPtr.Zero) NativeMethods.CloseHandle(jobHandle);
        if (processHandle != IntPtr.Zero) NativeMethods.CloseHandle(processHandle);
      }
    }

    private static PipeSecurity BuildLocalSystemPipeSecurity() {
      var workerSecurity = new PipeSecurity();
      workerSecurity.AddAccessRule(new PipeAccessRule(
        new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
        PipeAccessRights.FullControl,
        AccessControlType.Allow
      ));
      return workerSecurity;
    }

    private static bool SpawnSessionWorker(
      uint sessionId,
      string desktopName,
      string workerFlag,
      string workerPipeName,
      out IntPtr jobHandle,
      out IntPtr processHandle
    ) {
      jobHandle = IntPtr.Zero;
      processHandle = IntPtr.Zero;
      IntPtr currentToken = IntPtr.Zero;
      IntPtr duplicatedToken = IntPtr.Zero;
      try {
        if (!NativeMethods.OpenProcessToken(
          NativeMethods.GetCurrentProcess(),
          NativeMethods.TOKEN_DUPLICATE | NativeMethods.TOKEN_ASSIGN_PRIMARY | NativeMethods.TOKEN_QUERY | NativeMethods.TOKEN_ADJUST_SESSIONID | NativeMethods.TOKEN_ADJUST_DEFAULT,
          out currentToken
        )) {
          return false;
        }
        if (!NativeMethods.DuplicateTokenEx(
          currentToken,
          NativeMethods.MAXIMUM_ALLOWED,
          IntPtr.Zero,
          NativeMethods.SecurityIdentification,
          NativeMethods.TokenPrimary,
          out duplicatedToken
        )) {
          return false;
        }
        var sessionBytes = BitConverter.GetBytes(sessionId);
        if (!NativeMethods.SetTokenInformation(
          duplicatedToken,
          NativeMethods.TokenSessionId,
          sessionBytes,
          (uint)sessionBytes.Length
        )) {
          return false;
        }
        // Grant UIAccess on the SYSTEM token (requires SE_TCB_NAME, which LocalSystem holds)
        // so SendInput reaches protected/UIAccess dialogs like Windows Security passkeys
        // (CredentialUIBroker.exe) as well as elevated Task Manager and UAC windows.
        try {
          var uiAccessBytes = BitConverter.GetBytes(1);
          NativeMethods.SetTokenInformation(
            duplicatedToken,
            NativeMethods.TokenUIAccess,
            uiAccessBytes,
            (uint)uiAccessBytes.Length
          );
        } catch {
          // Non-fatal: System integrity alone still outranks High integrity.
        }

        jobHandle = NativeMethods.CreateJobObject(IntPtr.Zero, null);
        if (jobHandle != IntPtr.Zero) {
          var info = new NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
            BasicLimitInformation = new NativeMethods.JOBOBJECT_BASIC_LIMIT_INFORMATION {
              LimitFlags = NativeMethods.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            }
          };
          int length = Marshal.SizeOf(typeof(NativeMethods.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
          IntPtr ptr = Marshal.AllocHGlobal(length);
          try {
            Marshal.StructureToPtr(info, ptr, false);
            NativeMethods.SetInformationJobObject(
              jobHandle,
              NativeMethods.JobObjectExtendedLimitInformation,
              ptr,
              (uint)length
            );
          } finally {
            Marshal.FreeHGlobal(ptr);
          }
        }

        var exePath = Process.GetCurrentProcess().MainModule.FileName;
        var commandLine = "\"" + exePath + "\" " + workerFlag + " " + workerPipeName;
        var startup = new NativeMethods.STARTUPINFO {
          cb = Marshal.SizeOf(typeof(NativeMethods.STARTUPINFO)),
          lpDesktop = desktopName,
        };
        NativeMethods.PROCESS_INFORMATION procInfo;
        if (!NativeMethods.CreateProcessAsUser(
          duplicatedToken,
          exePath,
          commandLine,
          IntPtr.Zero,
          IntPtr.Zero,
          false,
          NativeMethods.CREATE_NO_WINDOW | NativeMethods.CREATE_SUSPENDED,
          IntPtr.Zero,
          null,
          ref startup,
          out procInfo
        )) {
          return false;
        }
        try {
          if (jobHandle != IntPtr.Zero) {
            NativeMethods.AssignProcessToJobObject(jobHandle, procInfo.hProcess);
          }
          NativeMethods.ResumeThread(procInfo.hThread);
          processHandle = procInfo.hProcess;
          return true;
        } finally {
          NativeMethods.CloseHandle(procInfo.hThread);
        }
      } finally {
        if (duplicatedToken != IntPtr.Zero) NativeMethods.CloseHandle(duplicatedToken);
        if (currentToken != IntPtr.Zero) NativeMethods.CloseHandle(currentToken);
      }
    }
  }

  internal static class RemoteInputWorker {
    private static readonly Dictionary<string, ushort> KeyCodes = new Dictionary<string, ushort>(StringComparer.Ordinal) {
      { "Backspace", 0x08 }, { "Tab", 0x09 }, { "Enter", 0x0D },
      { "ShiftLeft", 0xA0 }, { "ShiftRight", 0xA1 },
      { "ControlLeft", 0xA2 }, { "ControlRight", 0xA3 },
      { "AltLeft", 0xA4 }, { "AltRight", 0xA5 },
      { "Pause", 0x13 }, { "CapsLock", 0x14 }, { "Escape", 0x1B }, { "Space", 0x20 },
      { "PageUp", 0x21 }, { "PageDown", 0x22 }, { "End", 0x23 }, { "Home", 0x24 },
      { "ArrowLeft", 0x25 }, { "ArrowUp", 0x26 }, { "ArrowRight", 0x27 }, { "ArrowDown", 0x28 },
      { "PrintScreen", 0x2C }, { "Insert", 0x2D }, { "Delete", 0x2E },
      { "Digit0", 0x30 }, { "Digit1", 0x31 }, { "Digit2", 0x32 }, { "Digit3", 0x33 }, { "Digit4", 0x34 },
      { "Digit5", 0x35 }, { "Digit6", 0x36 }, { "Digit7", 0x37 }, { "Digit8", 0x38 }, { "Digit9", 0x39 },
      { "KeyA", 0x41 }, { "KeyB", 0x42 }, { "KeyC", 0x43 }, { "KeyD", 0x44 }, { "KeyE", 0x45 },
      { "KeyF", 0x46 }, { "KeyG", 0x47 }, { "KeyH", 0x48 }, { "KeyI", 0x49 }, { "KeyJ", 0x4A },
      { "KeyK", 0x4B }, { "KeyL", 0x4C }, { "KeyM", 0x4D }, { "KeyN", 0x4E }, { "KeyO", 0x4F },
      { "KeyP", 0x50 }, { "KeyQ", 0x51 }, { "KeyR", 0x52 }, { "KeyS", 0x53 }, { "KeyT", 0x54 },
      { "KeyU", 0x55 }, { "KeyV", 0x56 }, { "KeyW", 0x57 }, { "KeyX", 0x58 }, { "KeyY", 0x59 },
      { "KeyZ", 0x5A }, { "MetaLeft", 0x5B }, { "MetaRight", 0x5C },
      { "PrimaryLeft", 0xA2 }, { "PrimaryRight", 0xA3 },
      { "Numpad0", 0x60 }, { "Numpad1", 0x61 }, { "Numpad2", 0x62 }, { "Numpad3", 0x63 }, { "Numpad4", 0x64 },
      { "Numpad5", 0x65 }, { "Numpad6", 0x66 }, { "Numpad7", 0x67 }, { "Numpad8", 0x68 }, { "Numpad9", 0x69 },
      { "NumpadMultiply", 0x6A }, { "NumpadAdd", 0x6B }, { "NumpadSubtract", 0x6D },
      { "NumpadDecimal", 0x6E }, { "NumpadDivide", 0x6F },
      { "F1", 0x70 }, { "F2", 0x71 }, { "F3", 0x72 }, { "F4", 0x73 }, { "F5", 0x74 }, { "F6", 0x75 },
      { "F7", 0x76 }, { "F8", 0x77 }, { "F9", 0x78 }, { "F10", 0x79 }, { "F11", 0x7A }, { "F12", 0x7B },
      { "NumLock", 0x90 }, { "ScrollLock", 0x91 },
      { "Semicolon", 0xBA }, { "Equal", 0xBB }, { "Comma", 0xBC }, { "Minus", 0xBD },
      { "Period", 0xBE }, { "Slash", 0xBF }, { "Backquote", 0xC0 },
      { "BracketLeft", 0xDB }, { "Backslash", 0xDC }, { "BracketRight", 0xDD }, { "Quote", 0xDE }
    };

    private static readonly Dictionary<string, string> ModifierKinds = new Dictionary<string, string>(StringComparer.Ordinal) {
      { "ShiftLeft", "shift" }, { "ShiftRight", "shift" },
      { "ControlLeft", "control" }, { "ControlRight", "control" },
      { "AltLeft", "alt" }, { "AltRight", "alt" },
      { "MetaLeft", "meta" }, { "MetaRight", "meta" },
      { "PrimaryLeft", "control" }, { "PrimaryRight", "control" }
    };

    private static readonly Dictionary<string, string> UnshiftedChars = new Dictionary<string, string>(StringComparer.Ordinal) {
      { "KeyA", "a" }, { "KeyB", "b" }, { "KeyC", "c" }, { "KeyD", "d" }, { "KeyE", "e" },
      { "KeyF", "f" }, { "KeyG", "g" }, { "KeyH", "h" }, { "KeyI", "i" }, { "KeyJ", "j" },
      { "KeyK", "k" }, { "KeyL", "l" }, { "KeyM", "m" }, { "KeyN", "n" }, { "KeyO", "o" },
      { "KeyP", "p" }, { "KeyQ", "q" }, { "KeyR", "r" }, { "KeyS", "s" }, { "KeyT", "t" },
      { "KeyU", "u" }, { "KeyV", "v" }, { "KeyW", "w" }, { "KeyX", "x" }, { "KeyY", "y" },
      { "KeyZ", "z" },
      { "Digit0", "0" }, { "Digit1", "1" }, { "Digit2", "2" }, { "Digit3", "3" }, { "Digit4", "4" },
      { "Digit5", "5" }, { "Digit6", "6" }, { "Digit7", "7" }, { "Digit8", "8" }, { "Digit9", "9" },
      { "Minus", "-" }, { "Equal", "=" }, { "BracketLeft", "[" }, { "BracketRight", "]" },
      { "Backslash", "\\" }, { "Semicolon", ";" }, { "Quote", "'" }, { "Comma", "," },
      { "Period", "." }, { "Slash", "/" }, { "Backquote", "`" }
    };

    private static readonly Dictionary<string, ushort> PressedKeys = new Dictionary<string, ushort>(StringComparer.Ordinal);
    private static readonly Dictionary<string, uint> PressedButtons = new Dictionary<string, uint>(StringComparer.Ordinal);
    private static Dictionary<IntPtr, string> _knownCursors;
    private static int[] _savedMouseAcceleration;

    public static int Run(string pipeName) {
      var serializer = new JavaScriptSerializer { MaxJsonLength = 4 * 1024 * 1024 };
      try {
        using (var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut)) {
          client.Connect(3000);
          using (var reader = new StreamReader(client, Encoding.UTF8, false, 8192, true))
          using (var writer = new StreamWriter(client, new UTF8Encoding(false), 8192, true) { AutoFlush = true }) {
            string line;
            while ((line = reader.ReadLine()) != null) {
              if (string.IsNullOrWhiteSpace(line)) continue;
              int id = -1;
              try {
                var command = serializer.Deserialize<Dictionary<string, object>>(line);
                if (command != null && command.ContainsKey("id") && command["id"] != null) {
                  id = Convert.ToInt32(command["id"]);
                }
                var kind = command != null && command.ContainsKey("kind") ? Convert.ToString(command["kind"]) : "";
                var desktopName = NativeMethods.GetActiveInputDesktopName();
                var secureDesktopActive = !string.IsNullOrEmpty(desktopName) &&
                  !string.Equals(desktopName, "Default", StringComparison.OrdinalIgnoreCase);

                if (kind == "reset") {
                  RunOnActiveDesktop(secureDesktopActive, delegate {
                    ResetInput();
                    return true;
                  });
                  writer.WriteLine(serializer.Serialize(new { id = id, ok = true }));
                  continue;
                }

                if (kind == "cursor") {
                  var state = RunOnActiveDesktop(secureDesktopActive, delegate {
                    return new CursorState {
                      Locked = CursorLocked(),
                      Cursor = CursorShape()
                    };
                  });
                  writer.WriteLine(serializer.Serialize(new {
                    id = id,
                    ok = true,
                    locked = state.Locked,
                    cursor = state.Cursor,
                    secureDesktopActive = secureDesktopActive
                  }));
                  continue;
                }

                if (kind == "input") {
                  var inputObj = command != null && command.ContainsKey("input")
                    ? command["input"] as Dictionary<string, object>
                    : null;
                  if (inputObj != null) {
                    RunOnActiveDesktop(secureDesktopActive, delegate {
                      ApplyInput(inputObj);
                      return true;
                    });
                  }
                  writer.WriteLine(serializer.Serialize(new {
                    id = id,
                    ok = true,
                    secureDesktopActive = secureDesktopActive
                  }));
                  continue;
                }

                writer.WriteLine(serializer.Serialize(new { id = id, ok = false, error = "Unsupported command." }));
              } catch (Exception ex) {
                writer.WriteLine(serializer.Serialize(new { id = id, ok = false, error = ex.Message }));
              }
            }
          }
        }
      } catch {
        // Pipe closed or disconnected.
      } finally {
        try {
          ResetInput();
        } catch {
          // Best-effort cleanup on shutdown.
        }
      }
      return 0;
    }

    private sealed class CursorState {
      public bool Locked;
      public string Cursor;
    }

    private static T RunOnActiveDesktop<T>(bool onNonDefaultDesktop, Func<T> action) {
      if (!onNonDefaultDesktop) {
        return action();
      }
      // Execute on an ephemeral thread that attaches to the active input desktop
      // (e.g. WinSta0\Winlogon), performs the single operation, closes its handle,
      // and exits immediately so no long-lived thread ever remains bound to Winlogon.
      T result = default(T);
      Exception error = null;
      var thread = new Thread(new ThreadStart(delegate {
        IntPtr desk = NativeMethods.OpenInputDesktop(0, false, NativeMethods.DESKTOP_ALL_ACCESS);
        if (desk == IntPtr.Zero) {
          error = new InvalidOperationException("Could not open the active Windows input desktop.");
          return;
        }
        try {
          if (!NativeMethods.SetThreadDesktop(desk)) {
            error = new InvalidOperationException("Could not attach to the active Windows input desktop.");
            return;
          }
          result = action();
        } catch (Exception ex) {
          error = ex;
        } finally {
          NativeMethods.CloseDesktop(desk);
        }
      }));
      thread.IsBackground = true;
      thread.Start();
      if (!thread.Join(2000)) {
        throw new System.TimeoutException("Timed out applying input on the active Windows desktop.");
      }
      if (error != null) {
        throw error;
      }
      return result;
    }

    private static bool ButtonsSwapped() {
      return NativeMethods.GetSystemMetrics(23) != 0;
    }

    private static uint GetMouseFlag(string button, string action) {
      uint existingUpFlag;
      if (PressedButtons.TryGetValue(button, out existingUpFlag)) {
        return action == "down" ? (existingUpFlag >> 1) : existingUpFlag;
      }
      var effective = button;
      if (effective != "middle" && ButtonsSwapped()) {
        effective = effective == "right" ? "left" : "right";
      }
      if (effective == "right") return action == "down" ? 0x0008u : 0x0010u;
      if (effective == "middle") return action == "down" ? 0x0020u : 0x0040u;
      return action == "down" ? 0x0002u : 0x0004u;
    }

    private static bool HasNonShiftModifierHeld() {
      foreach (var codeName in PressedKeys.Keys) {
        string kind;
        if (ModifierKinds.TryGetValue(codeName, out kind) && kind != "shift") {
          return true;
        }
      }
      return false;
    }

    private static bool NeedsLiteralText(string action, string code, string key) {
      if (action != "down") return false;
      if (string.IsNullOrEmpty(key) || key.Length != 1) return false;
      if (HasNonShiftModifierHeld()) return false;
      string bare;
      if (!UnshiftedChars.TryGetValue(code, out bare)) return false;
      return !string.Equals(key, bare, StringComparison.Ordinal);
    }

    private static bool IsExtendedKey(ushort virtualKey) {
      switch (virtualKey) {
        case 0x21: case 0x22: case 0x23: case 0x24:
        case 0x25: case 0x26: case 0x27: case 0x28:
        case 0x2C: case 0x2D: case 0x2E:
        case 0x5B: case 0x5C: case 0x6F: case 0x90:
        case 0xA3: case 0xA5:
          return true;
        default:
          return false;
      }
    }

    private static void SetRelativePointerMode(bool relative) {
      if (relative) {
        if (_savedMouseAcceleration != null) return;
        var current = new int[3];
        if (!NativeMethods.SystemParametersInfo(NativeMethods.SPI_GETMOUSE, 0, current, 0)) return;
        _savedMouseAcceleration = current;
        NativeMethods.SystemParametersInfo(NativeMethods.SPI_SETMOUSE, 0, new int[] { 0, 0, 0 }, 0);
        return;
      }
      if (_savedMouseAcceleration == null) return;
      NativeMethods.SystemParametersInfo(NativeMethods.SPI_SETMOUSE, 0, _savedMouseAcceleration, 0);
      _savedMouseAcceleration = null;
    }

    private static void SendChecked(NativeMethods.INPUT input, string description) {
      var sent = NativeMethods.SendInput(1, new[] { input }, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
      if (sent == 1) return;
      var code = Marshal.GetLastWin32Error();
      throw new InvalidOperationException("Windows rejected elevated remote " + description + " (error " + code + ").");
    }

    private static void SendPointerAbsolute(double normalizedX, double normalizedY, uint flags, int data) {
      SetRelativePointerMode(false);
      var clampedX = Math.Max(0.0, Math.Min(1.0, normalizedX));
      var clampedY = Math.Max(0.0, Math.Min(1.0, normalizedY));
      var input = new NativeMethods.INPUT {
        type = NativeMethods.INPUT_MOUSE,
        data = new NativeMethods.InputUnion {
          mouse = new NativeMethods.MOUSEINPUT {
            dx = (int)Math.Round(clampedX * 65535.0),
            dy = (int)Math.Round(clampedY * 65535.0),
            mouseData = unchecked((uint)data),
            flags = flags | NativeMethods.MOUSEEVENTF_MOVE | NativeMethods.MOUSEEVENTF_ABSOLUTE | NativeMethods.MOUSEEVENTF_VIRTUALDESK,
            time = 0,
            extraInfo = UIntPtr.Zero
          }
        }
      };
      SendChecked(input, "pointer input");
    }

    private static void SendMoveRelative(int dx, int dy) {
      SetRelativePointerMode(true);
      if (dx == 0 && dy == 0) return;
      var input = new NativeMethods.INPUT {
        type = NativeMethods.INPUT_MOUSE,
        data = new NativeMethods.InputUnion {
          mouse = new NativeMethods.MOUSEINPUT {
            dx = dx,
            dy = dy,
            mouseData = 0,
            flags = NativeMethods.MOUSEEVENTF_MOVE,
            time = 0,
            extraInfo = UIntPtr.Zero
          }
        }
      };
      SendChecked(input, "relative pointer input");
    }

    private static void SendMouse(uint flags, int data) {
      var input = new NativeMethods.INPUT {
        type = NativeMethods.INPUT_MOUSE,
        data = new NativeMethods.InputUnion {
          mouse = new NativeMethods.MOUSEINPUT {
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

    private static void SendUnicodeText(string text) {
      if (string.IsNullOrEmpty(text)) return;
      foreach (var ch in text) {
        var down = new NativeMethods.INPUT {
          type = NativeMethods.INPUT_KEYBOARD,
          data = new NativeMethods.InputUnion {
            keyboard = new NativeMethods.KEYBDINPUT {
              virtualKey = 0,
              scanCode = ch,
              flags = NativeMethods.KEYEVENTF_UNICODE,
              time = 0,
              extraInfo = UIntPtr.Zero
            }
          }
        };
        var up = new NativeMethods.INPUT {
          type = NativeMethods.INPUT_KEYBOARD,
          data = new NativeMethods.InputUnion {
            keyboard = new NativeMethods.KEYBDINPUT {
              virtualKey = 0,
              scanCode = ch,
              flags = NativeMethods.KEYEVENTF_UNICODE | NativeMethods.KEYEVENTF_KEYUP,
              time = 0,
              extraInfo = UIntPtr.Zero
            }
          }
        };
        SendChecked(down, "text input");
        SendChecked(up, "text input");
      }
    }

    private static void SendKey(ushort virtualKey, bool down) {
      var scanCode = (ushort)NativeMethods.MapVirtualKey(virtualKey, NativeMethods.MAPVK_VK_TO_VSC);
      var flags = down ? 0u : NativeMethods.KEYEVENTF_KEYUP;
      if (scanCode != 0) {
        flags |= NativeMethods.KEYEVENTF_SCANCODE;
        if (IsExtendedKey(virtualKey)) flags |= NativeMethods.KEYEVENTF_EXTENDEDKEY;
      }
      var input = new NativeMethods.INPUT {
        type = NativeMethods.INPUT_KEYBOARD,
        data = new NativeMethods.InputUnion {
          keyboard = new NativeMethods.KEYBDINPUT {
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

    private static double ReadDouble(Dictionary<string, object> dict, string key, double fallback) {
      object value;
      if (dict.TryGetValue(key, out value) && value != null) {
        return Convert.ToDouble(value);
      }
      return fallback;
    }

    private static string ReadString(Dictionary<string, object> dict, string key) {
      object value;
      if (dict.TryGetValue(key, out value) && value != null) {
        return Convert.ToString(value);
      }
      return "";
    }

    private static void ApplyInput(Dictionary<string, object> input) {
      var type = ReadString(input, "type");
      if (type == "pointer") {
        var action = ReadString(input, "action");
        var button = ReadString(input, "button");
        if (string.IsNullOrEmpty(button)) button = "left";
        var flag = action == "move" ? 0u : GetMouseFlag(button, action);
        var hasDelta = (input.ContainsKey("dx") && input["dx"] != null) || (input.ContainsKey("dy") && input["dy"] != null);
        if (hasDelta) {
          var dx = (int)Math.Round(ReadDouble(input, "dx", 0.0));
          var dy = (int)Math.Round(ReadDouble(input, "dy", 0.0));
          SendMoveRelative(dx, dy);
          if (flag != 0u) SendMouse(flag, 0);
        } else {
          var x = ReadDouble(input, "x", 0.0);
          var y = ReadDouble(input, "y", 0.0);
          SendPointerAbsolute(x, y, flag, 0);
        }
        if (action != "move") {
          if (action == "down") PressedButtons[button] = flag << 1;
          else PressedButtons.Remove(button);
        }
        return;
      }

      if (type == "wheel") {
        var x = ReadDouble(input, "x", 0.0);
        var y = ReadDouble(input, "y", 0.0);
        SendPointerAbsolute(x, y, 0, 0);
        var vertical = (int)Math.Round(Math.Max(-2000.0, Math.Min(2000.0, -ReadDouble(input, "deltaY", 0.0))));
        var horizontal = (int)Math.Round(Math.Max(-2000.0, Math.Min(2000.0, -ReadDouble(input, "deltaX", 0.0))));
        if (vertical != 0) SendMouse(0x0800u, vertical);
        if (horizontal != 0) SendMouse(0x1000u, horizontal);
        return;
      }

      if (type == "key") {
        var code = ReadString(input, "code");
        var action = ReadString(input, "action");
        var key = ReadString(input, "key");
        ushort virtualKey;
        if (!KeyCodes.TryGetValue(code, out virtualKey)) return;
        if (NeedsLiteralText(action, code, key)) {
          SendUnicodeText(key);
          return;
        }
        var down = action == "down";
        SendKey(virtualKey, down);
        if (down) PressedKeys[code] = virtualKey;
        else PressedKeys.Remove(code);
        return;
      }

      if (type == "text") {
        SendUnicodeText(ReadString(input, "text"));
      }
    }

    private static void ResetInput() {
      foreach (var vk in new List<ushort>(PressedKeys.Values)) {
        try { SendKey(vk, false); } catch { }
      }
      foreach (var button in new List<string>(PressedButtons.Keys)) {
        try { SendMouse(GetMouseFlag(button, "up"), 0); } catch { }
      }
      PressedKeys.Clear();
      PressedButtons.Clear();
      SetRelativePointerMode(false);
    }

    private static bool CursorLocked() {
      var info = new NativeMethods.CURSORINFO();
      info.cbSize = Marshal.SizeOf(typeof(NativeMethods.CURSORINFO));
      if (!NativeMethods.GetCursorInfo(ref info)) return false;
      return (info.flags & NativeMethods.CURSOR_SHOWING) == 0;
    }

    private static void RegisterCursor(int id, string shape) {
      var handle = NativeMethods.LoadCursor(IntPtr.Zero, id);
      if (handle != IntPtr.Zero && !_knownCursors.ContainsKey(handle)) {
        _knownCursors[handle] = shape;
      }
    }

    private static string CursorShape() {
      if (_knownCursors == null) {
        _knownCursors = new Dictionary<IntPtr, string>();
        RegisterCursor(32512, "default");
        RegisterCursor(32513, "text");
        RegisterCursor(32514, "wait");
        RegisterCursor(32515, "crosshair");
        RegisterCursor(32516, "default");
        RegisterCursor(32642, "nwse-resize");
        RegisterCursor(32643, "nesw-resize");
        RegisterCursor(32644, "ew-resize");
        RegisterCursor(32645, "ns-resize");
        RegisterCursor(32646, "move");
        RegisterCursor(32648, "not-allowed");
        RegisterCursor(32649, "pointer");
        RegisterCursor(32650, "progress");
        RegisterCursor(32651, "help");
      }
      var info = new NativeMethods.CURSORINFO();
      info.cbSize = Marshal.SizeOf(typeof(NativeMethods.CURSORINFO));
      if (!NativeMethods.GetCursorInfo(ref info)) return "default";
      if ((info.flags & NativeMethods.CURSOR_SHOWING) == 0) return "none";
      string shape;
      return _knownCursors.TryGetValue(info.hCursor, out shape) ? shape : "default";
    }
  }

  internal static class WinlogonWorker {
    private const int MaxFrameBase64Length = 1450000;

    public static int Run(string pipeName) {
      var serializer = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
      try {
        using (var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut)) {
          client.Connect(2500);
          using (var reader = new StreamReader(client, Encoding.UTF8, false, 8192, true))
          using (var writer = new StreamWriter(client, new UTF8Encoding(false), 8192, true) { AutoFlush = true }) {
            var line = reader.ReadLine();
            if (string.IsNullOrWhiteSpace(line)) return 0;
            var request = serializer.Deserialize<Dictionary<string, object>>(line);
            var kind = request != null && request.ContainsKey("kind") ? Convert.ToString(request["kind"]) : "";

            // Fail closed: confirm the foreground input desktop really is Winlogon.
            if (!IsWinlogonActive()) {
              if (kind == "capture-secure-desktop") {
                writer.WriteLine(serializer.Serialize(new { ok = true, active = false }));
              } else if (kind == "poll") {
                writer.WriteLine(serializer.Serialize(new { ok = true, prompt = (object)null }));
              } else {
                writer.WriteLine(serializer.Serialize(new { ok = true, applied = false, detail = "The UAC secure desktop is no longer active." }));
              }
              return 0;
            }

            if (kind == "poll") {
              var prompt = InspectActiveUacPrompt();
              writer.WriteLine(serializer.Serialize(new { ok = true, prompt = prompt }));
              return 0;
            }
            if (kind == "respond") {
              var expectedPromptId = request.ContainsKey("promptId") ? request["promptId"] as string : null;
              var decision = request.ContainsKey("decision") ? Convert.ToString(request["decision"]) : "deny";
              var secret = request.ContainsKey("secret") && request["secret"] != null ? Convert.ToString(request["secret"]) : "";
              var result = ApplyUacResponse(expectedPromptId, decision, secret);
              writer.WriteLine(serializer.Serialize(result));
              return 0;
            }
            if (kind == "capture-secure-desktop") {
              var frame = CaptureSecureDesktopFrame(request);
              writer.WriteLine(serializer.Serialize(frame));
              return 0;
            }
            writer.WriteLine(serializer.Serialize(new { ok = false, error = "Unsupported worker command." }));
          }
        }
        return 0;
      } catch {
        return 1;
      }
    }

    private static bool IsWinlogonActive() {
      var name = NativeMethods.GetActiveInputDesktopName();
      return string.Equals(name, "Winlogon", StringComparison.OrdinalIgnoreCase);
    }

    private static object CaptureSecureDesktopFrame(Dictionary<string, object> request) {
      if (!IsWinlogonActive()) {
        return new { ok = true, active = false };
      }

      int maxWidth = 1600;
      int jpegQuality = 65;
      if (request.ContainsKey("maxWidth") && request["maxWidth"] != null) {
        maxWidth = Math.Max(640, Math.Min(1920, Convert.ToInt32(request["maxWidth"])));
      }
      if (request.ContainsKey("jpegQuality") && request["jpegQuality"] != null) {
        jpegQuality = Math.Max(20, Math.Min(90, Convert.ToInt32(request["jpegQuality"])));
      }

      int srcX = NativeMethods.GetSystemMetrics(NativeMethods.SM_XVIRTUALSCREEN);
      int srcY = NativeMethods.GetSystemMetrics(NativeMethods.SM_YVIRTUALSCREEN);
      int srcWidth = NativeMethods.GetSystemMetrics(NativeMethods.SM_CXVIRTUALSCREEN);
      int srcHeight = NativeMethods.GetSystemMetrics(NativeMethods.SM_CYVIRTUALSCREEN);

      if (request.ContainsKey("bounds") && request["bounds"] is Dictionary<string, object>) {
        var bounds = (Dictionary<string, object>)request["bounds"];
        if (
          bounds.ContainsKey("x") && bounds["x"] != null &&
          bounds.ContainsKey("y") && bounds["y"] != null &&
          bounds.ContainsKey("width") && bounds["width"] != null &&
          bounds.ContainsKey("height") && bounds["height"] != null
        ) {
          int bx = Convert.ToInt32(bounds["x"]);
          int by = Convert.ToInt32(bounds["y"]);
          int bw = Convert.ToInt32(bounds["width"]);
          int bh = Convert.ToInt32(bounds["height"]);
          if (bw >= 64 && bh >= 64 && bw <= 7680 && bh <= 4320) {
            srcX = bx;
            srcY = by;
            srcWidth = bw;
            srcHeight = bh;
          }
        }
      }

      if (srcWidth < 64 || srcHeight < 64) {
        srcX = 0;
        srcY = 0;
        srcWidth = Math.Max(640, NativeMethods.GetSystemMetrics(NativeMethods.SM_CXSCREEN));
        srcHeight = Math.Max(480, NativeMethods.GetSystemMetrics(NativeMethods.SM_CYSCREEN));
      }

      using (var captured = new Bitmap(srcWidth, srcHeight, PixelFormat.Format24bppRgb)) {
        using (var graphics = Graphics.FromImage(captured)) {
          graphics.CopyFromScreen(srcX, srcY, 0, 0, new Size(srcWidth, srcHeight), CopyPixelOperation.SourceCopy);
          DrawLiveCursor(graphics, srcX, srcY);
        }

        // Fail closed: confirm Winlogon was still active after pixel capture.
        if (!IsWinlogonActive()) {
          return new { ok = true, active = false };
        }

        int targetWidth = Math.Min(srcWidth, maxWidth);
        int targetHeight = Math.Max(1, (int)Math.Round((double)srcHeight * targetWidth / srcWidth));
        int quality = jpegQuality;
        var jpegCodec = GetJpegCodec();

        for (int attempt = 0; attempt < 5; attempt++) {
          using (var scaled = ResizeBitmap(captured, targetWidth, targetHeight))
          using (var ms = new MemoryStream()) {
            if (jpegCodec != null) {
              using (var encoderParams = new EncoderParameters(1)) {
                encoderParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                scaled.Save(ms, jpegCodec, encoderParams);
              }
            } else {
              scaled.Save(ms, ImageFormat.Jpeg);
            }
            var data = Convert.ToBase64String(ms.ToArray());
            if (data.Length > 0 && data.Length <= MaxFrameBase64Length) {
              return new {
                ok = true,
                active = true,
                width = targetWidth,
                height = targetHeight,
                mimeType = "image/jpeg",
                data = data
              };
            }
          }
          targetWidth = Math.Max(640, (int)Math.Round(targetWidth * 0.8));
          targetHeight = Math.Max(1, (int)Math.Round((double)srcHeight * targetWidth / srcWidth));
          quality = Math.Max(30, quality - 8);
        }
      }

      return new { ok = false, error = "Captured secure-desktop frame exceeded size budget." };
    }

    private static Bitmap ResizeBitmap(Bitmap source, int width, int height) {
      if (source.Width == width && source.Height == height) {
        return new Bitmap(source);
      }
      var resized = new Bitmap(width, height, PixelFormat.Format24bppRgb);
      using (var g = Graphics.FromImage(resized)) {
        g.CompositingMode = CompositingMode.SourceCopy;
        g.CompositingQuality = CompositingQuality.HighSpeed;
        g.InterpolationMode = InterpolationMode.Bilinear;
        g.PixelOffsetMode = PixelOffsetMode.HighSpeed;
        g.DrawImage(source, 0, 0, width, height);
      }
      return resized;
    }

    private static ImageCodecInfo GetJpegCodec() {
      var codecs = ImageCodecInfo.GetImageEncoders();
      for (int i = 0; i < codecs.Length; i++) {
        if (codecs[i].FormatID == ImageFormat.Jpeg.Guid) return codecs[i];
      }
      return null;
    }

    private static void DrawLiveCursor(Graphics graphics, int offsetX, int offsetY) {
      try {
        var info = new NativeMethods.CURSORINFO();
        info.cbSize = Marshal.SizeOf(typeof(NativeMethods.CURSORINFO));
        if (!NativeMethods.GetCursorInfo(ref info)) return;
        if ((info.flags & NativeMethods.CURSOR_SHOWING) == 0 || info.hCursor == IntPtr.Zero) return;
        var hIcon = NativeMethods.CopyIcon(info.hCursor);
        if (hIcon == IntPtr.Zero) return;
        try {
          NativeMethods.ICONINFO iconInfo;
          int hotX = 0;
          int hotY = 0;
          if (NativeMethods.GetIconInfo(hIcon, out iconInfo)) {
            hotX = iconInfo.xHotspot;
            hotY = iconInfo.yHotspot;
            if (iconInfo.hbmMask != IntPtr.Zero) NativeMethods.DeleteObject(iconInfo.hbmMask);
            if (iconInfo.hbmColor != IntPtr.Zero) NativeMethods.DeleteObject(iconInfo.hbmColor);
          }
          int drawX = info.screenPos.x - hotX - offsetX;
          int drawY = info.screenPos.y - hotY - offsetY;
          var hdc = graphics.GetHdc();
          try {
            NativeMethods.DrawIconEx(hdc, drawX, drawY, hIcon, 0, 0, 0, IntPtr.Zero, NativeMethods.DI_NORMAL);
          } finally {
            graphics.ReleaseHdc(hdc);
          }
        } finally {
          NativeMethods.DestroyIcon(hIcon);
        }
      } catch {
        // Drawing the cursor is best-effort; never fail frame capture for it.
      }
    }

    private static AutomationElement FindConsentWindow() {
      var hwnd = NativeMethods.GetForegroundWindow();
      if (hwnd == IntPtr.Zero) return null;
      uint pid;
      NativeMethods.GetWindowThreadProcessId(hwnd, out pid);
      if (pid == 0) return null;
      try {
        var proc = Process.GetProcessById((int)pid);
        var name = proc.ProcessName ?? "";
        if (
          !name.Equals("consent", StringComparison.OrdinalIgnoreCase) &&
          !name.Equals("CredentialUIBroker", StringComparison.OrdinalIgnoreCase)
        ) {
          return null;
        }
        return AutomationElement.FromHandle(hwnd);
      } catch {
        return null;
      }
    }

    private sealed class UacPromptIdentity {
      public string PromptId;
      public string InputMode;
      public string Title;
      public string Message;
      public string AppName;
    }

    private static string ComputeUacPromptId(int hwnd, string title, string message, string inputMode) {
      var payload = Encoding.UTF8.GetBytes(hwnd.ToString("x") + "|" + title + "|" + message + "|" + inputMode);
      using (var sha256 = SHA256.Create()) {
        var digest = sha256.ComputeHash(payload);
        var sb = new StringBuilder(16);
        for (int i = 0; i < 8; i++) {
          sb.Append(digest[i].ToString("x2"));
        }
        return "win-uac-" + hwnd.ToString("x") + "-" + sb.ToString();
      }
    }

    private static UacPromptIdentity ExtractUacPromptIdentity(AutomationElement window) {
      var texts = new List<string>();
      var hasPasswordBox = false;
      var looksLikePin = false;

      var all = window.FindAll(TreeScope.Descendants, Condition.TrueCondition);
      for (int i = 0; i < all.Count; i++) {
        var el = all[i];
        var ct = el.Current.ControlType;
        var name = (el.Current.Name ?? "").Trim();
        if (ct == ControlType.Edit) {
          if (el.Current.IsPassword || name.IndexOf("password", StringComparison.OrdinalIgnoreCase) >= 0) {
            hasPasswordBox = true;
          }
          if (name.IndexOf("PIN", StringComparison.OrdinalIgnoreCase) >= 0) {
            hasPasswordBox = true;
            looksLikePin = true;
          }
        } else if (ct == ControlType.Text && name.Length > 0 && texts.Count < 8) {
          if (name.IndexOf("PIN", StringComparison.OrdinalIgnoreCase) >= 0) looksLikePin = true;
          texts.Add(name);
        }
      }

      var inputMode = hasPasswordBox ? (looksLikePin ? "pin" : "password") : "confirm";
      var title = string.IsNullOrWhiteSpace(window.Current.Name) ? "Windows User Account Control" : window.Current.Name.Trim();
      var message = texts.Count > 0 ? string.Join(" — ", texts) : "Windows is asking for administrator approval.";
      var appName = texts.Count > 1 ? texts[1] : (texts.Count > 0 ? texts[0] : "Windows UAC");
      var hwnd = window.Current.NativeWindowHandle;

      return new UacPromptIdentity {
        PromptId = ComputeUacPromptId(hwnd, title, message, inputMode),
        InputMode = inputMode,
        Title = title,
        Message = message,
        AppName = appName,
      };
    }

    private static object InspectActiveUacPrompt() {
      var window = FindConsentWindow();
      if (window == null) return null;

      var identity = ExtractUacPromptIdentity(window);
      var imageBase64 = CaptureElementJpegBase64(window);

      return new {
        promptId = identity.PromptId,
        kind = "windows-uac",
        inputMode = identity.InputMode,
        title = identity.Title,
        message = identity.Message,
        appName = identity.AppName,
        promptImageBase64 = imageBase64,
        promptImageMimeType = imageBase64 != null ? "image/jpeg" : null,
      };
    }

    private static string CaptureElementJpegBase64(AutomationElement window) {
      try {
        // Fail closed: re-confirm Winlogon right before pixel capture.
        if (!IsWinlogonActive()) return null;
        var rect = window.Current.BoundingRectangle;
        if (rect.IsEmpty || rect.Width < 32 || rect.Height < 32 || rect.Width > 3840 || rect.Height > 2160) {
          return null;
        }
        int width = (int)Math.Round(rect.Width);
        int height = (int)Math.Round(rect.Height);
        using (var bitmap = new Bitmap(width, height, PixelFormat.Format24bppRgb))
        using (var graphics = Graphics.FromImage(bitmap)) {
          graphics.CopyFromScreen((int)Math.Round(rect.Left), (int)Math.Round(rect.Top), 0, 0, new Size(width, height), CopyPixelOperation.SourceCopy);
          // Fail closed: confirm Winlogon was still active after pixel capture.
          if (!IsWinlogonActive()) return null;
          using (var ms = new MemoryStream()) {
            bitmap.Save(ms, ImageFormat.Jpeg);
            if (ms.Length == 0 || ms.Length > 450000) return null;
            return Convert.ToBase64String(ms.ToArray());
          }
        }
      } catch {
        return null;
      }
    }

    private static object ApplyUacResponse(string expectedPromptId, string decision, string secret) {
      if (string.IsNullOrWhiteSpace(expectedPromptId)) {
        return new { ok = true, applied = false, detail = "Missing UAC prompt identifier." };
      }
      if (!IsWinlogonActive()) {
        return new { ok = true, applied = false, detail = "The UAC secure desktop closed before the response arrived." };
      }
      var window = FindConsentWindow();
      if (window == null) {
        return new { ok = true, applied = false, detail = "No active Windows UAC dialog was found." };
      }
      var activePrompt = ExtractUacPromptIdentity(window);
      if (!string.Equals(activePrompt.PromptId, expectedPromptId, StringComparison.Ordinal)) {
        return new { ok = true, applied = false, detail = "The active Windows UAC prompt changed before the response arrived." };
      }

      if (string.Equals(decision, "deny", StringComparison.OrdinalIgnoreCase)) {
        if (InvokeNamedButton(window, new[] { "No", "Cancel" })) {
          return new { ok = true, applied = true };
        }
        SendVirtualKey(0x1B); // Escape
        return new { ok = true, applied = true };
      }

      if (!IsWinlogonActive()) {
        return new { ok = true, applied = false, detail = "The UAC secure desktop closed before credentials were entered." };
      }

      if (!string.IsNullOrEmpty(secret)) {
        var edit = FindPasswordOrPinEdit(window);
        if (edit != null) {
          try {
            edit.SetFocus();
            object patternObj;
            if (edit.TryGetCurrentPattern(ValuePattern.Pattern, out patternObj)) {
              ((ValuePattern)patternObj).SetValue(secret);
            } else {
              SendUnicodeText(secret);
            }
          } catch {
            SendUnicodeText(secret);
          }
        } else {
          SendUnicodeText(secret);
        }
        Thread.Sleep(50);
      }

      if (InvokeNamedButton(window, new[] { "Yes", "OK", "Submit" })) {
        return new { ok = true, applied = true };
      }
      SendVirtualKey(0x0D); // Enter
      return new { ok = true, applied = true };
    }

    private static AutomationElement FindPasswordOrPinEdit(AutomationElement window) {
      var edits = window.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
      for (int i = 0; i < edits.Count; i++) {
        var edit = edits[i];
        if (edit.Current.IsPassword) return edit;
      }
      return edits.Count > 0 ? edits[0] : null;
    }

    private static bool InvokeNamedButton(AutomationElement window, string[] names) {
      var buttons = window.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
      for (int i = 0; i < buttons.Count; i++) {
        var button = buttons[i];
        var label = (button.Current.Name ?? "").Trim();
        foreach (var target in names) {
          if (string.Equals(label, target, StringComparison.OrdinalIgnoreCase)) {
            object invokeObj;
            if (button.TryGetCurrentPattern(InvokePattern.Pattern, out invokeObj)) {
              ((InvokePattern)invokeObj).Invoke();
              return true;
            }
          }
        }
      }
      return false;
    }

    private static void SendUnicodeText(string text) {
      foreach (var ch in text) {
        var down = new NativeMethods.INPUT {
          type = NativeMethods.INPUT_KEYBOARD,
          data = new NativeMethods.InputUnion {
            keyboard = new NativeMethods.KEYBDINPUT { virtualKey = 0, scanCode = ch, flags = NativeMethods.KEYEVENTF_UNICODE }
          }
        };
        var up = new NativeMethods.INPUT {
          type = NativeMethods.INPUT_KEYBOARD,
          data = new NativeMethods.InputUnion {
            keyboard = new NativeMethods.KEYBDINPUT { virtualKey = 0, scanCode = ch, flags = NativeMethods.KEYEVENTF_UNICODE | NativeMethods.KEYEVENTF_KEYUP }
          }
        };
        NativeMethods.SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
      }
    }

    private static void SendVirtualKey(ushort vk) {
      var down = new NativeMethods.INPUT {
        type = NativeMethods.INPUT_KEYBOARD,
        data = new NativeMethods.InputUnion { keyboard = new NativeMethods.KEYBDINPUT { virtualKey = vk, flags = 0 } }
      };
      var up = new NativeMethods.INPUT {
        type = NativeMethods.INPUT_KEYBOARD,
        data = new NativeMethods.InputUnion { keyboard = new NativeMethods.KEYBDINPUT { virtualKey = vk, flags = NativeMethods.KEYEVENTF_KEYUP } }
      };
      NativeMethods.SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
    }
  }

  internal static class NativeMethods {
    public const int UOI_NAME = 2;
    public const uint DESKTOP_READOBJECTS = 0x0001;
    public const uint DESKTOP_ALL_ACCESS = 0x01FF;
    public const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
    public const uint TOKEN_DUPLICATE = 0x0002;
    public const uint TOKEN_QUERY = 0x0008;
    public const uint TOKEN_ADJUST_DEFAULT = 0x0080;
    public const uint TOKEN_ADJUST_SESSIONID = 0x0100;
    public const uint MAXIMUM_ALLOWED = 0x02000000;
    public const int SecurityIdentification = 1;
    public const int TokenPrimary = 1;
    public const int TokenSessionId = 12;
    public const int TokenUIAccess = 26;
    public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    public const uint CREATE_SUSPENDED = 0x00000004;
    public const uint CREATE_NO_WINDOW = 0x08000000;
    public const int JobObjectExtendedLimitInformation = 9;
    public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

    public const uint INPUT_MOUSE = 0;
    public const uint INPUT_KEYBOARD = 1;
    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;
    public const uint KEYEVENTF_SCANCODE = 0x0008;
    public const uint MAPVK_VK_TO_VSC = 0;
    public const uint SPI_GETMOUSE = 0x0003;
    public const uint SPI_SETMOUSE = 0x0004;
    public const int CURSOR_SHOWING = 0x0001;
    public const uint DI_NORMAL = 0x0003;

    public const int SM_CXSCREEN = 0;
    public const int SM_CYSCREEN = 1;
    public const int SM_XVIRTUALSCREEN = 76;
    public const int SM_YVIRTUALSCREEN = 77;
    public const int SM_CXVIRTUALSCREEN = 78;
    public const int SM_CYVIRTUALSCREEN = 79;

    public static string GetActiveInputDesktopName() {
      var desktop = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
      if (desktop == IntPtr.Zero) return null;
      try {
        var buffer = new StringBuilder(128);
        uint needed;
        if (!GetUserObjectInformationW(desktop, UOI_NAME, buffer, (uint)(buffer.Capacity * 2), out needed)) {
          return null;
        }
        return buffer.ToString();
      } finally {
        CloseDesktop(desktop);
      }
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
      public int cb;
      public string lpReserved;
      public string lpDesktop;
      public string lpTitle;
      public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
      public short wShowWindow, cbReserved2;
      public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
      public IntPtr hProcess;
      public IntPtr hThread;
      public uint dwProcessId;
      public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
      public long PerProcessUserTimeLimit;
      public long PerJobUserTimeLimit;
      public uint LimitFlags;
      public UIntPtr MinimumWorkingSetSize;
      public UIntPtr MaximumWorkingSetSize;
      public uint ActiveProcessLimit;
      public UIntPtr Affinity;
      public uint PriorityClass;
      public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS {
      public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
      public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
      public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
      public IO_COUNTERS IoInfo;
      public UIntPtr ProcessMemoryLimit;
      public UIntPtr JobMemoryLimit;
      public UIntPtr PeakProcessMemoryUsed;
      public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
      public uint type;
      public InputUnion data;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion {
      [FieldOffset(0)] public MOUSEINPUT mouse;
      [FieldOffset(0)] public KEYBDINPUT keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
      public int dx, dy;
      public uint mouseData, flags, time;
      public UIntPtr extraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
      public ushort virtualKey, scanCode;
      public uint flags, time;
      public UIntPtr extraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
      public int x;
      public int y;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct CURSORINFO {
      public int cbSize;
      public int flags;
      public IntPtr hCursor;
      public POINT screenPos;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct ICONINFO {
      public bool fIcon;
      public int xHotspot;
      public int yHotspot;
      public IntPtr hbmMask;
      public IntPtr hbmColor;
    }

    [DllImport("kernel32.dll")]
    public static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint clientProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool QueryFullProcessImageNameW(
      IntPtr process,
      uint flags,
      StringBuilder exeName,
      ref uint size
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool DuplicateTokenEx(IntPtr existing, uint access, IntPtr attrs, int impLevel, int tokenType, out IntPtr duplicated);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool SetTokenInformation(IntPtr token, int infoClass, byte[] info, uint length);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcessAsUser(
      IntPtr token,
      string appName,
      string cmdLine,
      IntPtr procAttrs,
      IntPtr threadAttrs,
      bool inheritHandles,
      uint creationFlags,
      IntPtr env,
      string currentDir,
      ref STARTUPINFO startupInfo,
      out PROCESS_INFORMATION procInfo
    );

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetThreadDesktop(IntPtr desktop);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder info, uint byteCount, out uint needed);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint count, INPUT[] inputs, int size);

    [DllImport("user32.dll")]
    public static extern uint MapVirtualKey(uint code, uint mapType);

    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    public static extern bool GetCursorInfo(ref CURSORINFO info);

    [DllImport("user32.dll")]
    public static extern IntPtr LoadCursor(IntPtr instance, int cursorName);

    [DllImport("user32.dll", EntryPoint = "SystemParametersInfoA")]
    public static extern bool SystemParametersInfo(uint action, uint param, int[] data, uint winIni);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr CopyIcon(IntPtr hIcon);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool DestroyIcon(IntPtr hIcon);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO iconInfo);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool DrawIconEx(
      IntPtr hdc,
      int xLeft,
      int yTop,
      IntPtr hIcon,
      int cxWidth,
      int cyWidth,
      uint istepIfAniCur,
      IntPtr hbrFlickerFreeDraw,
      uint diFlags
    );

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern bool DeleteObject(IntPtr hObject);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetProcessDPIAware();
  }
}
