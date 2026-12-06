import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

import { makeSshEnvironmentManager } from "./tunnel/manager.ts";
import type { SshEnvironmentManagerOptions, SshEnvironmentManagerShape } from "./tunnel/types.ts";

export {
  describeReadinessCause,
  resolveLoopbackSshHttpBaseUrl,
  waitForHttpReady,
} from "./tunnel/readiness.ts";
export {
  issueRemotePairingToken,
  launchOrReuseRemoteServer,
  stopRemoteServer,
} from "./tunnel/remoteServer.ts";
export {
  buildRemoteLaunchScript,
  buildRemoteNodeEnvScript,
  buildRemotePairingScript,
  buildRemoteStopScript,
  buildRemoteT3RunnerScript,
  REMOTE_LAUNCH_SCRIPT,
  REMOTE_NODE_ENV_SCRIPT,
  REMOTE_PAIRING_SCRIPT,
  REMOTE_PICK_PORT_SCRIPT,
  REMOTE_RUNNER_SCRIPT,
  REMOTE_STOP_SCRIPT,
  REMOTE_WAIT_READY_SCRIPT,
} from "./tunnel/scripts.ts";
export {
  DEFAULT_REMOTE_PORT,
  normalizeSshErrorMessage,
  type RemoteT3RunnerOptions,
  type SshEnvironmentManagerOptions,
  type SshEnvironmentManagerShape,
} from "./tunnel/types.ts";

/**
 * @effect-expect-leaking ChildProcessSpawner | FileSystem | HttpClient | NetService | Path | SshPasswordPrompt
 */
export class SshEnvironmentManager extends Context.Service<
  SshEnvironmentManager,
  SshEnvironmentManagerShape
>()("@t3tools/ssh/tunnel/SshEnvironmentManager") {
  static readonly layer = (options: SshEnvironmentManagerOptions = {}) =>
    Layer.effect(SshEnvironmentManager, makeSshEnvironmentManager(options));
}
