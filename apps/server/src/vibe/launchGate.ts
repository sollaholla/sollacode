// @effect-diagnostics nodeBuiltinImport:off - Handshake with the native pre-exec launcher.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

export type LaunchPhase = "darwin" | "pending" | "assigned";
export type AdmitLaunch = (phase: LaunchPhase, pid: number, birth: string) => Promise<boolean>;

// A loopback port can be recycled after a server crash. A separate random
// response, never sent in a request, prevents a new listener authorizing an
// old wrapper. Both secrets are stripped before executing provider code.
export async function openLaunchGate(admit: AdmitLaunch) {
  const key = NodeCrypto.randomBytes(32).toString("hex");
  const grant = NodeCrypto.randomBytes(32).toString("hex");
  const listener = NodeNet.createServer((socket) => {
    socket.unref();
    socket.on("error", () => socket.destroy());
    socket.setTimeout(15000, () => socket.destroy());
    let message = "";
    socket.on("data", (data) => {
      if (data.length + message.length > 128) return socket.destroy();
      message += data.toString("latin1");
      if (!message.includes("\n")) return;
      socket.pause();
      const fields =
        /^([a-f0-9]{64}) (darwin|pending|assigned) ([1-9]\d{0,9}) ([1-9]\d{0,19})\n$/u.exec(
          message,
        );
      if (!fields || fields[1] !== key || Number(fields[3]) <= 1 || Number(fields[3]) > 2147483647)
        return socket.destroy();
      void admit(fields[2] as LaunchPhase, Number(fields[3]), fields[4]!).then(
        (ok) => socket.end(ok && listener.listening ? grant + "\n" : ""),
        () => socket.destroy(),
      );
    });
  });
  listener.maxConnections = 4;
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      listener.off("error", reject);
      listener.on("error", () => listener.close());
      listener.unref();
      resolve();
    });
  });
  const address = listener.address();
  if (!address || typeof address === "string") throw Error("Missing Vibe launch endpoint");
  return {
    env: { SOLLA_GATE_PORT: String(address.port), SOLLA_GATE_KEY: key, SOLLA_GATE_GRANT: grant },
    close: () => listener.close(),
  };
}
