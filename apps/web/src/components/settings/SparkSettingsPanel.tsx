import { SPARK_CLIENT_SCOPES, type SparkDevice, type SparkStatus } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { ScanLineIcon, SmartphoneIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { createServerPairingCredential, revokeServerPairingLink } from "../../environments/primary";
import { desktopNetworkAccessStateAtom } from "../../state/desktopNetworkAccess";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { QRCodeSvg } from "../ui/qr-code";
import { Spinner } from "../ui/spinner";
import { confirmSensitiveReveal } from "./RedactedSensitiveText";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { sparkPairingLink, sparkTailscaleBase } from "./sparkPairing";
import { SparkSummarySettingsSection } from "./SparkSummarySettings";

const PUSH_STATE_TEXT: Record<SparkDevice["pushState"], string> = {
  ready: "Notifications on",
  pending: "Waiting for its first notification",
  rejected: "Apple refused this phone's notifications. Open Spark on it to register again.",
  unconfigured: "Notifications unavailable",
};

/**
 * The address a phone can reach this computer at from anywhere: the desktop's
 * verified Tailscale HTTPS name, or the HTTPS address this page itself came
 * from in a remote browser. Spark refuses plain HTTP off the local network.
 */
function useSparkPairingBase(): string | null {
  const desktop = typeof window !== "undefined" ? window.desktopBridge : undefined;
  const access = useEnvironmentQuery(desktop ? desktopNetworkAccessStateAtom : null);
  if (desktop) return sparkTailscaleBase(access.data?.advertisedEndpoints ?? []);
  if (typeof window === "undefined") return null;
  const { protocol, hostname, origin } = window.location;
  return protocol === "https:" && hostname !== "localhost" ? origin : null;
}

/**
 * Settings › Spark: pair the Spark iPhone app and see or remove the phones it
 * is on. Spark texts and calls this computer's agents, so it pairs with this
 * computer, not with the browser showing this.
 */
export function SparkSettingsPanel() {
  const environment = usePrimaryEnvironment();
  const environmentId = environment?.environmentId;
  const connected = environment?.connection.phase === "connected";
  const getStatus = useAtomCommand(serverEnvironment.sparkStatus, { reportFailure: false });
  const removeDevice = useAtomCommand(serverEnvironment.sparkDeviceRemove, {
    reportFailure: false,
  });
  const [status, setStatus] = useState<SparkStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!environmentId || !connected) return;
    const result = await getStatus({ environmentId, input: {} });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    setStatus(result.value);
  }, [connected, environmentId, getStatus]);

  useEffect(() => {
    void refresh().catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : "Couldn't read Spark's settings."),
    );
  }, [refresh]);

  const run = async (key: string, action: () => Promise<SparkStatus | void>) => {
    if (busy !== null) return;
    setBusy(key);
    setError(null);
    try {
      const next = await action();
      if (next) setStatus(next);
      else await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Spark couldn't do that.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsPageContainer>
      <SettingsSection title="Spark for iPhone" icon={<SmartphoneIcon className="size-4" />}>
        <SettingsRow
          title="Connect your iPhone"
          description="Spark is the quick way to text and call your agents from your phone. Open Spark, tap Scan, and point it at the code. Your phone needs Tailscale to reach this computer away from home."
          control={<SparkPairingButton disabled={!connected} onPaired={() => void refresh()} />}
        />
        {status?.takesOverNoteToSelf ? (
          <SettingsRow
            title="Spark has taken over note-to-self"
            description="While a phone gets Spark's notifications, agents stop hearing and texting your note-to-self chat in Messages (Mac). Remove every phone below to give it back."
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title="Phones">
        {status === null ? (
          <SettingsRow title="Loading…" description="Reading the phones Spark is on." />
        ) : status.devices.length === 0 ? (
          <SettingsRow
            title="No phones yet"
            description="A phone shows up here after you connect it in Spark."
          />
        ) : (
          status.devices.map((device) => (
            <SettingsRow
              key={device.id}
              title={device.label}
              description={`${PUSH_STATE_TEXT[device.pushState]} · Seen ${formatRelativeTimeLabel(device.lastSeenAt)}`}
              control={
                <Button
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11 pointer-coarse:min-h-11"
                  disabled={busy !== null}
                  onClick={() =>
                    void run(`remove:${device.id}`, async () => {
                      if (!environmentId) return;
                      const result = await removeDevice({
                        environmentId,
                        input: { id: device.id },
                      });
                      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
                      return result.value;
                    })
                  }
                >
                  {busy === `remove:${device.id}` ? "Removing…" : "Remove"}
                </Button>
              }
            />
          ))
        )}
        {error ? <p className="px-3 text-sm text-destructive sm:px-4">{error}</p> : null}
      </SettingsSection>

      <SparkSummarySettingsSection />
    </SettingsPageContainer>
  );
}

type PairingState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | { readonly status: "ready"; readonly id: string; readonly link: string }
  | { readonly status: "error"; readonly message: string };

/** One-time pairing code, shown as a QR that opens Spark directly. */
function SparkPairingButton(props: { readonly disabled: boolean; readonly onPaired: () => void }) {
  const base = useSparkPairingBase();
  const [state, setState] = useState<PairingState>({ status: "idle" });
  const activeId = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const requestGenerationRef = useRef(0);
  const confirmGenerationRef = useRef(0);

  const release = useCallback(() => {
    requestGenerationRef.current += 1;
    const id = activeId.current;
    activeId.current = null;
    if (id !== null) void revokeServerPairingLink(id).catch(() => undefined);
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      confirmGenerationRef.current += 1;
      release();
    };
  }, [release]);

  const show = async () => {
    if (base === null) {
      setState({
        status: "error",
        message:
          "Turn on Tailscale HTTPS in Settings › Connections first, so your phone can reach this computer.",
      });
      return;
    }
    const confirmGeneration = ++confirmGenerationRef.current;
    const confirmed = await confirmSensitiveReveal(
      "Reveal a one-time Spark pairing QR code? Anyone who scans it may be able to connect Spark to Solla Code.",
    );
    if (!confirmed || !mountedRef.current || confirmGeneration !== confirmGenerationRef.current) {
      return;
    }
    release();
    const generation = requestGenerationRef.current;
    setState({ status: "creating" });
    try {
      const credential = await createServerPairingCredential({
        label: "Spark",
        scopes: [...SPARK_CLIENT_SCOPES],
      });
      if (!mountedRef.current || generation !== requestGenerationRef.current) {
        void revokeServerPairingLink(credential.id).catch(() => undefined);
        return;
      }
      activeId.current = credential.id;
      setState({
        status: "ready",
        id: credential.id,
        link: sparkPairingLink(base, credential.credential),
      });
    } catch (cause) {
      if (!mountedRef.current || generation !== requestGenerationRef.current) return;
      setState({
        status: "error",
        message: cause instanceof Error ? cause.message : "Couldn't make a pairing code.",
      });
    }
  };

  if (state.status === "ready") {
    return (
      <div className="flex flex-col items-center gap-2">
        <div className="rounded-xl border border-border/70 bg-white p-2">
          <QRCodeSvg
            value={state.link}
            size={200}
            level="Q"
            marginSize={3}
            title="Scan with Spark to connect"
          />
        </div>
        <p className="max-w-52 text-center text-xs text-muted-foreground">
          Works once, for 5 minutes. Scan it with Spark or your iPhone's camera.
        </p>
        <Button
          size="sm"
          variant="ghost"
          className="max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={() => {
            // Revoke the pairing credential if unused; already-consumed tokens ignore errors.
            release();
            setState({ status: "idle" });
            props.onPaired();
          }}
        >
          Done
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        disabled={props.disabled || state.status === "creating"}
        onClick={() => void show()}
      >
        {state.status === "creating" ? (
          <Spinner className="size-4" />
        ) : (
          <ScanLineIcon aria-hidden className="size-4" />
        )}
        Show pairing code
      </Button>
      {state.status === "error" ? (
        <p className="max-w-64 text-right text-xs text-destructive">{state.message}</p>
      ) : null}
    </div>
  );
}
