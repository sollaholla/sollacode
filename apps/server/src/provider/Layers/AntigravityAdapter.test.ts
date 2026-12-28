// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ApprovalRequestId,
  MessageId,
  ProviderInstanceId,
  ProviderRuntimeEvent,
  RuntimeTaskId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import { isProviderAuthenticationFailure } from "@t3tools/shared/agentMode";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import { it } from "@effect/vitest";
import {
  ANTIGRAVITY_AUTH_CONTINUATION_PROMPT,
  ANTIGRAVITY_NETWORK_ERROR_MESSAGE,
  antigravityAuthExhaustedMessage,
} from "../antigravityAcp.ts";
import { PROVIDER_OVERLOAD_RETRY_REASON_PREFIX } from "../providerOverloadRetry.ts";
import { publishSharedThreadObservation } from "../sharedConversationRegistry.ts";
import { makeAntigravityAdapter } from "./AntigravityAdapter.ts";
import { makeSharedConversation } from "./sharedConversation.ts";

const threadId = ThreadId.make("agy-test-thread");
const instanceId = ProviderInstanceId.make("agy-test-instance");
const decode = Schema.decodeUnknownSync(ProviderRuntimeEvent);
const decodeArgs = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeChildPids = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ a: Schema.Number, b: Schema.Number })),
);
const decodePromptBlocks = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.optional(Schema.String),
        data: Schema.optional(Schema.String),
        mimeType: Schema.optional(Schema.String),
      }),
    ),
  ),
);

async function fixture(mode = "success") {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-test-"));
  const binaryPath = NodePath.join(dir, "agy");
  await NodeFSP.writeFile(
    binaryPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const cp = require('node:child_process');
const dir = ${JSON.stringify(dir)};
const mode = ${JSON.stringify(mode)};
fs.appendFileSync(path.join(dir, 'args.jsonl'), JSON.stringify(process.argv.slice(2)) + '\\n');
const spawnNumber = fs.readFileSync(path.join(dir, 'args.jsonl'), 'utf8').trim().split('\\n').length;
const logRpc = (entry) => fs.appendFileSync(path.join(dir, 'rpc.jsonl'), JSON.stringify({ ...entry, launch: spawnNumber }) + '\\n');
const countExits = () => {
  try { return fs.readFileSync(path.join(dir, 'exits.log'), 'utf8').trim().split('\\n').length; } catch { return 0; }
};
fs.appendFileSync(path.join(dir, 'launches.jsonl'), JSON.stringify({
  skipsPermissions: process.argv.includes('--dangerously-skip-permissions'),
  cwd: process.cwd(),
  exitsBefore: countExits(),
}) + '\\n');
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const update = (sessionId, upd) => send({ method: 'session/update', params: { sessionId, update: upd } });
const spawnedChildren = [];
const cleanupChildren = () => {
  for (const child of spawnedChildren) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
};
process.on('exit', cleanupChildren);

const state = {
  sessionId: 'native-conversation',
  model: 'gemini-4-neon',
  thoughtLevel: 'high',
  mode: 'default',
  turns: 0,
  resumed: false,
  activePromptId: null,
  activeTimer: null,
  pendingPermissionCallback: null,
};

// Mode 'scripted': each line of script.jsonl is { text } or { end: <prompt number> }. Lines
// written together leave in one write, and the end of a prompt waits for that prompt.
const scriptedPrompts = [];
let scriptedLines = 0;
function playScript() {
  let script = '';
  try { script = fs.readFileSync(path.join(dir, 'script.jsonl'), 'utf8'); } catch { return; }
  const lines = script.split('\\n').slice(0, -1);
  let out = '';
  while (scriptedLines < lines.length) {
    const step = JSON.parse(lines[scriptedLines]);
    if (step.end > scriptedPrompts.length) break;
    scriptedLines += 1;
    out += JSON.stringify({
      jsonrpc: '2.0',
      ...(step.end
        ? { id: scriptedPrompts[step.end - 1], result: { stopReason: 'end_turn' } }
        : {
            method: 'session/update',
            params: {
              sessionId: state.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: step.text },
              },
            },
          }),
    }) + '\\n';
  }
  if (out) process.stdout.write(out);
}

function configOptions() {
  return [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: state.model,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-flash', name: 'Gemini Flash' },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      ],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      currentValue: state.thoughtLevel,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    },
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: state.mode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ];
}

function sessionPayload() {
  return {
    sessionId: state.sessionId,
    models: {
      currentModelId: state.model + '-' + state.thoughtLevel,
      availableModels: [
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
        { modelId: 'gemini-flash-low', name: 'Gemini Flash (Low)' },
        { modelId: 'gemini-flash-high', name: 'Gemini Flash (High)' },
      ],
    },
    modes: {
      currentModeId: state.mode,
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'accept-edits', name: 'Accept edits' },
        { id: 'auto', name: 'Auto' },
        { id: 'plan', name: 'Plan' },
      ],
    },
    configOptions: configOptions(),
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => {
  fs.appendFileSync(path.join(dir, 'exits.log'), 'eof\\n');
  process.exit(0);
});

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method) {
    logRpc({ method: msg.method, params: msg.params });
  }

  // Response to our server-initiated session/request_permission
  if (!msg.method && msg.id !== undefined && state.pendingPermissionCallback) {
    const cb = state.pendingPermissionCallback;
    state.pendingPermissionCallback = null;
    cb(msg.result);
    return;
  }

  if (msg.method === 'initialize') {
    if (mode === 'silent') { process.exit(0); }
    if (mode === 'malformed') { process.stdout.write('broken JSON\\n'); process.exit(0); }
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { resume: {}, close: {} },
        },
        agentInfo: { name: 'Fake AGY ACP', version: '1.5.13' },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    if (mode === 'auth-401-stop-restart-race' && spawnNumber === 1) {
      fs.writeFileSync(path.join(dir, 'spawn-1-handshake'), String(process.pid));
      // Hold handshake open indefinitely until stopSession kills this child.
      return;
    }
    if (mode === 'auth-401-handshake-stderr-slow-sigterm' && spawnNumber === 1) {
      process.on('SIGTERM', () => {
        fs.writeFileSync(path.join(dir, 'sigterm-received'), String(process.pid));
        setTimeout(() => process.exit(1), 150);
      });
      process.stderr.write(
        'ERROR: logging before google.Init: I0909 run.go:371] Run: attempt 1 failed (UNAUTHENTICATED (code 401): Request had invalid authentication credentials.)\\n',
      );
      return;
    }
    send({ id: msg.id, result: sessionPayload() });
    return;
  }

  if (msg.method === 'session/resume') {
    if (mode === 'auth-401-interrupt-race' && spawnNumber === 2) {
      fs.writeFileSync(path.join(dir, 'spawn-2-resume-started'), String(process.pid));
      // Hold respawn handshake open until interruptTurn kills it or test releases it.
      return;
    }
    state.resumed = true;
    state.sessionId = msg.params.sessionId;
    send({ id: msg.id, result: sessionPayload() });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    if (mode === 'auth-401-config-retry' && spawnNumber === 1) {
      send({
        id: msg.id,
        error: { code: -32000, message: 'UNAUTHENTICATED (code 401): Invalid OAuth access token.' },
      });
      return;
    }
    if (mode === 'auth-401-reactive-steer-config-error' && spawnNumber === 1 && state.turns >= 1) {
      send({
        id: msg.id,
        error: { code: -32000, message: 'UNAUTHENTICATED (code 401): Invalid OAuth access token.' },
      });
      return;
    }
    if (mode === 'auth-reactive-steer-non401-config-error' && spawnNumber === 1 && state.turns >= 1) {
      send({
        id: msg.id,
        error: { code: -32602, message: 'Invalid config option value.' },
      });
      return;
    }
    if (mode === 'auth-reactive-steer-proc-exit-after-config' && spawnNumber === 1 && state.turns >= 1) {
      send({ id: msg.id, result: { configOptions: configOptions() } });
      process.stderr.write('unexpected ACP child crash\\n');
      process.exit(1);
    }
    if (mode === 'auth-401-steer-config-mid-turn-stderr' && spawnNumber === 1 && state.turns >= 1) {
      // Simulate stderr 401 tripping while both Prompt 1 and a steer's
      // session/set_config_option are concurrently in flight (Blocking #2 + #3).
      process.on('SIGTERM', () => {
        setTimeout(() => process.exit(1), 80);
      });
      process.stderr.write(
        'ERROR: logging before google.Init: I0909 run.go:371] Run: attempt 1 failed (UNAUTHENTICATED (code 401): Request had invalid authentication credentials.)\\n',
      );
      return;
    }
    const { configId, value } = msg.params;
    if (configId === 'model') state.model = value;
    if (configId === 'thought_level') state.thoughtLevel = value;
    if (configId === 'mode') state.mode = value;
    send({ id: msg.id, result: { configOptions: configOptions() } });
    update(state.sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptions() });
    return;
  }

  if (msg.method === 'session/set_model') {
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (mode === 'hang' && !state.resumed) {
      // Ignore cancel and SIGTERM on first process to simulate an unresponsive child.
      return;
    }
    if (state.activeTimer) {
      clearInterval(state.activeTimer);
      state.activeTimer = null;
    }
    if (state.activePromptId !== null) {
      const id = state.activePromptId;
      state.activePromptId = null;
      send({ id, result: { stopReason: 'cancelled', usage: { inputTokens: 100, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 100 } } });
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    state.turns += 1;
    fs.writeFileSync(path.join(dir, 'prompt.json'), JSON.stringify(msg.params.prompt));
    const textPart = (msg.params.prompt || []).find((b) => b.type === 'text');
    fs.writeFileSync(path.join(dir, 'prompt.txt'), textPart ? textPart.text : '');

    if (mode === 'error') {
      send({ id: msg.id, error: { code: -32000, message: 'denied' } });
      return;
    }

    if (mode === 'quota') {
      process.stderr.write('error: unrelated optional browser download failed\\n');
      process.stderr.write('ERROR: logging before google.Init: I0909 run.go:371] Run: attempt 1 failed (RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).), retrying in 4s\\n');
      setInterval(() => {}, 1000);
      return;
    }

    if (mode === 'glog-crash') {
      process.stderr.write('I1214 22:50:40.639472      25 auth_handlers.go:64] Sending initialize response: {"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"tier":true,"turnUsage":true}}},"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.31"},"authMethods":[{"id":"oauth-personal"}]}\\n');
      process.stderr.write('I1214 22:50:40.730983      26 auth.go:322] applyAuthResult: email=work@example.com, authMethod=consumer, quotaProject=\\n');
      process.exit(1);
    }

    if (mode === 'auth-401-mid-turn-recover') {
      if (spawnNumber === 1) {
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_edit_1',
          name: 'edit_file',
          args: { Path: '/workspace/app.ts' },
          status: 'in_progress',
          kind: 'edit',
          title: 'Edit app.ts',
        });
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_edit_1',
          name: 'edit_file',
          status: 'completed',
          kind: 'edit',
          title: 'Edit app.ts',
          rawOutput: { output: 'Edited app.ts' },
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '⚠ ' },
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.',
          },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'RECOVERED_AFTER_EDIT' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-reset-on-success') {
      const failWith401 = () => {
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.',
          },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      };
      if (spawnNumber === 1 || spawnNumber === 2) {
        failWith401();
        return;
      }
      if (spawnNumber === 3 && state.turns === 1) {
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'TURN1_OK' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      if ((spawnNumber === 3 && state.turns === 2) || spawnNumber === 4) {
        failWith401();
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'TURN2_OK' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-exhausted') {
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.',
        },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-rpc-error') {
      if (spawnNumber === 1) {
        send({
          id: msg.id,
          error: {
            code: -32000,
            message: 'UNAUTHENTICATED (code 401): Invalid OAuth access token.',
          },
        });
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'RPC_RECOVERED' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-stderr') {
      if (spawnNumber === 1) {
        process.stderr.write(
          'ERROR: logging before google.Init: I0909 run.go:371] Run: attempt 1 failed (UNAUTHENTICATED (code 401): Request had invalid authentication credentials.)\\n',
        );
        setInterval(() => {}, 1000);
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'STDERR_RECOVERED' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-warning-passthrough') {
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '⚠ ' },
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Careful: this migration rewrites the cache.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-reactive-wakeup') {
      if (spawnNumber === 1) {
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_bg_auth_1',
          name: 'run_command',
          args: { CommandLine: 'npm test', toolSummary: 'Run test suite' },
          status: 'in_progress',
          kind: 'execute',
          title: 'Run test suite',
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Waiting on background run.' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        const flag = path.join(dir, 'finish-reactive-401');
        const timer = setInterval(() => {
          if (!fs.existsSync(flag)) return;
          clearInterval(timer);
          update(state.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_bg_auth_1',
            name: 'run_command',
            status: 'completed',
            kind: 'execute',
            title: 'Run test suite',
            rawOutput: { output: 'DONE', exitCode: 0 },
          });
          setTimeout(() => {
            update(state.sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.',
              },
            });
            // Trailing usage_update within the settle window must NOT stretch
            // recovery to the 3-minute tools-only fallback.
            setTimeout(() => {
              update(state.sessionId, { sessionUpdate: 'usage_update', used: 2400, size: 1048576 });
            }, 30);
          }, 25);
        }, 25);
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'REACTIVE_401_RECOVERED' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    const usageWarnings = {
      'out-of-credits': ['\\n⚠ Your AI credits', ' balance is too low to continue.\\n'],
      'quota-reached': ['\\n⚠ Individual quota', ' reached. Please upgrade your subscription to increase your limits.', ' Resets in 64h58m45s.\\n'],
      'third-party-quota': ['\\n⚠ Third-', 'party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits.', ' Resets in 4h8m5s.\\n'],
    };
    if (mode === 'network-issue' || mode === 'network-issue-recovered') {
      const chunks = ['Work before the notice. ', '\\n⚠ There was a network', ' issue connecting to the server, please try again.', '\\n'];
      if (mode === 'network-issue-recovered') chunks.push('Carried on after the notice.');
      for (const text of chunks) {
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        });
      }
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (
      mode === 'api-404-not-found' ||
      mode === 'api-404-recovered' ||
      mode === 'api-404-same-chunk-recovered' ||
      mode === 'api-400-invalid-argument' ||
      mode === 'api-non-matching-warning-prefix'
    ) {
      const chunksByMode = {
        'api-404-not-found': [
          'Work before the 404. ',
          '\\n⚠ NOT_FOUND',
          ' (code 404):',
          ' Requested entity was not found.',
          '\\n',
        ],
        'api-404-recovered': [
          'Work before the 404. ',
          '\\n⚠ NOT_FOUND (code 404):',
          ' Requested entity was not found.\\n',
          'Carried on after the 404.',
        ],
        'api-404-same-chunk-recovered': [
          'Before. ',
          '\\n⚠ NOT_FOUND (code 404): Requested entity was not found.\\nRecovered in same chunk.',
        ],
        'api-400-invalid-argument': [
          'Work before the 400. ',
          '\\n⚠ INVALID_ARGUMENT (code 400):',
          ' Request contains an invalid argument.\\n',
        ],
        'api-non-matching-warning-prefix': [
          'Before. ',
          '⚠ Warning',
          ': tests failed. ',
          '⚠ NOT_FOUND',
        ],
      };
      for (const text of chunksByMode[mode]) {
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        });
      }
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'reactive-api-404' || mode === 'reactive-api-400') {
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_bg_api_1',
        name: 'run_command',
        status: 'in_progress',
        kind: 'execute',
        title: 'Run background check',
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Waiting on check.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      const flag = path.join(dir, 'finish-reactive-api');
      const timer = setInterval(() => {
        if (!fs.existsSync(flag)) return;
        clearInterval(timer);
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_bg_api_1',
          name: 'run_command',
          status: 'completed',
          kind: 'execute',
          title: 'Run background check',
          rawOutput: { output: 'DONE', exitCode: 0 },
        });
        setTimeout(() => {
          update(state.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                mode === 'reactive-api-404'
                  ? '\\n⚠ NOT_FOUND (code 404): Requested entity was not found.\\n'
                  : '\\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\\n',
            },
          });
          setTimeout(() => {
            update(state.sessionId, { sessionUpdate: 'usage_update', used: 2400, size: 1048576 });
          }, 30);
        }, 25);
      }, 25);
      return;
    }

    if (Object.hasOwn(usageWarnings, mode)) {
      const warning = usageWarnings[mode];
      for (const text of ['Work before the warning. ', ...warning]) {
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        });
      }
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-split-after-open-text') {
      if (spawnNumber === 1) {
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Part 1. ' },
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '⚠ UNAUTH' },
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'ENTICATED (code 401): Request had invalid authentication credentials.',
          },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Part 2.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-config-retry') {
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'CONFIG_RECOVERED' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-steered-turn') {
      if (spawnNumber === 1) {
        if (state.turns === 1) {
          state.activePromptId = msg.id;
          update(state.sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_steer_401',
            name: 'run_command',
            args: { CommandLine: 'npm test' },
            status: 'in_progress',
            kind: 'execute',
            title: 'Run tests',
          });
          return;
        }
        // Second prompt (steer) arrives: supersede prompt 1, then hit 401 on steer!
        if (state.activePromptId !== null) {
          const prevId = state.activePromptId;
          state.activePromptId = null;
          send({ id: prevId, result: { stopReason: 'end_turn' } });
        }
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.',
          },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'STEER_RECOVERED' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-interrupt-race') {
      if (spawnNumber === 1) {
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.',
          },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'TURN2_CLEAN' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-stop-restart-race') {
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'RESTARTED_SESSION_OK' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-zero-progress-steer-replay') {
      if (spawnNumber === 1) {
        if (state.turns === 1) {
          state.activePromptId = msg.id;
          fs.writeFileSync(path.join(dir, 'prompt-1-received'), '1');
          return;
        }
        if (state.activePromptId !== null) {
          const prevId = state.activePromptId;
          state.activePromptId = null;
          send({ id: prevId, result: { stopReason: 'end_turn' } });
        }
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: '⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.',
          },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'REPLAYED_STEER_OK' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-reactive-process-exit') {
      if (spawnNumber === 1) {
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_bg_exit_401',
          name: 'run_command',
          args: { CommandLine: 'npm test', toolSummary: 'Run test suite' },
          status: 'in_progress',
          kind: 'execute',
          title: 'Run test suite',
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Waiting on exit check.' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        const flag = path.join(dir, 'finish-reactive-exit-401');
        const timer = setInterval(() => {
          if (!fs.existsSync(flag)) return;
          clearInterval(timer);
          update(state.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_bg_exit_401',
            name: 'run_command',
            status: 'completed',
            kind: 'execute',
            title: 'Run test suite',
            rawOutput: { output: 'DONE', exitCode: 0 },
          });
          setTimeout(() => {
            process.stderr.write('UNAUTHENTICATED (code 401): Request had invalid authentication credentials.\\n');
            process.exit(1);
          }, 40);
        }, 25);
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'REACTIVE_EXIT_401_RECOVERED' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'auth-401-reactive-steer-config-error') {
      if (spawnNumber === 1) {
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_bg_steer_cfg_401',
          name: 'run_command',
          args: { CommandLine: 'npm test', toolSummary: 'Run test suite' },
          status: 'in_progress',
          kind: 'execute',
          title: 'Run test suite',
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Waiting before steer.' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        const flag = path.join(dir, 'finish-reactive-steer-cfg-401');
        const timer = setInterval(() => {
          if (!fs.existsSync(flag)) return;
          clearInterval(timer);
          update(state.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_bg_steer_cfg_401',
            name: 'run_command',
            status: 'completed',
            kind: 'execute',
            title: 'Run test suite',
            rawOutput: { output: 'DONE', exitCode: 0 },
          });
        }, 25);
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'REACTIVE_STEER_CONFIG_401_RECOVERED' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (
      mode === 'auth-reactive-steer-non401-config-error' ||
      mode === 'auth-reactive-steer-proc-exit-after-config'
    ) {
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_bg_steer_edge',
        name: 'run_command',
        args: { CommandLine: 'npm test', toolSummary: 'Run test suite' },
        status: 'in_progress',
        kind: 'execute',
        title: 'Run test suite',
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Waiting before steer edge.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      const flag = path.join(dir, 'finish-reactive-steer-edge');
      const timer = setInterval(() => {
        if (!fs.existsSync(flag)) return;
        clearInterval(timer);
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_bg_steer_edge',
          name: 'run_command',
          status: 'completed',
          kind: 'execute',
          title: 'Run test suite',
          rawOutput: { output: 'DONE', exitCode: 0 },
        });
        if (mode === 'auth-reactive-steer-non401-config-error') {
          const parentLogs = path.join(
            process.env.HOME,
            '.gemini',
            'antigravity-cli',
            'brain',
            'native-conversation',
            '.system_generated',
            'logs',
          );
          fs.mkdirSync(parentLogs, { recursive: true });
          const nowIso = new Date().toISOString();
          fs.appendFileSync(
            path.join(parentLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 20,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: nowIso,
              content: 'Final reactive line.',
            }) + '\\n',
          );
          setTimeout(() => {
            update(state.sessionId, {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'REACTIVE_STILL_SETTLES' },
            });
          }, 20);
        }
      }, 25);
      return;
    }

    if (mode === 'auth-401-steer-config-mid-turn-stderr') {
      if (spawnNumber === 1) {
        state.activePromptId = msg.id;
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_mid_stderr_401',
          name: 'run_command',
          args: { CommandLine: 'npm test' },
          status: 'in_progress',
          kind: 'execute',
          title: 'Run tests',
        });
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'MID_STEER_STDERR_401_SINGLE_RECOVERY' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'hang' && !state.resumed) {
      process.on('SIGTERM', () => {});
      state.activePromptId = msg.id;
      setInterval(() => {}, 1000);
      return;
    }

    if (mode === 'cancel-warm') {
      if (state.turns === 1) {
        state.activePromptId = msg.id;
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_long_1',
          name: 'run_command',
          args: { CommandLine: 'sleep 10' },
          status: 'in_progress',
          kind: 'execute',
          title: 'sleep 10',
        });
        return;
      }
      update(state.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WARM_AFTER_CANCEL' } });
      send({ id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 510 } } });
      return;
    }

    if (mode === 'scripted') {
      // The test decides what is written and when each prompt ends: see scriptAgy.
      scriptedPrompts.push(msg.id);
      if (scriptedPrompts.length === 1) setInterval(playScript, 5);
      return;
    }

    if (mode === 'steer') {
      if (state.turns === 1) {
        // Hold prompt 1 open with a running tool until prompt 2 arrives to steer it.
        state.activePromptId = msg.id;
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_steer_1',
          name: 'run_command',
          args: { CommandLine: 'sleep 2 && echo FIRST' },
          status: 'in_progress',
          kind: 'execute',
          title: 'sleep 2 && echo FIRST',
        });
        return;
      }
      // Mimic real agy acp: prompt 1 resolves immediately upon steering, then
      // the tool completes and prompt 2 produces the steered reply.
      const firstId = state.activePromptId;
      state.activePromptId = null;
      if (firstId !== null) {
        send({
          id: firstId,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 1000, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 1020 },
          },
        });
      }
      setTimeout(() => {
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_steer_1',
          name: 'run_command',
          args: { CommandLine: 'sleep 2 && echo FIRST' },
          status: 'completed',
          kind: 'execute',
          title: 'sleep 2 && echo FIRST',
          rawOutput: { output: 'Command exited with code 0.\\n\\nCommand output:\\nFIRST\\n', exit_code: 0 },
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'STEERED_OK' },
        });
        update(state.sessionId, { sessionUpdate: 'usage_update', used: 2200, size: 1048576 });
        send({
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 1200, outputTokens: 30, cachedReadTokens: 800, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 2030 },
          },
        });
      }, 30);
      return;
    }

    if (mode === 'approval') {
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_perm_1',
        name: 'run_command',
        args: { CommandLine: 'echo APPROVED' },
        status: 'pending',
        kind: 'execute',
        title: 'echo APPROVED',
      });
      state.pendingPermissionCallback = (result) => {
        const allowed = result?.outcome?.outcome === 'selected' && result?.outcome?.optionId === 'allow';
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_perm_1',
          name: 'run_command',
          args: { CommandLine: 'echo APPROVED' },
          status: allowed ? 'completed' : 'failed',
          kind: 'execute',
          title: 'echo APPROVED',
          rawOutput: { output: allowed ? 'Command exited with code 0.\\n\\nCommand output:\\nAPPROVED\\n' : 'Permission denied', exit_code: allowed ? 0 : 1 },
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: allowed ? 'APPROVED_DONE' : 'DENIED_DONE' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      };
      send({
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: state.sessionId,
          toolCall: {
            toolCallId: 'call_perm_1',
            name: 'run_command',
            args: { CommandLine: 'echo APPROVED' },
            status: 'pending',
            kind: 'execute',
            title: 'echo APPROVED',
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    if (mode === 'access-change-mid-turn') {
      const command = (id, status) => ({
        toolCallId: id,
        name: 'run_command',
        args: { CommandLine: 'make serve', toolSummary: 'Serve the site' },
        status,
        kind: 'execute',
        title: 'make serve',
      });
      if (spawnNumber === 1 && state.turns === 1) {
        // Prompt 1 stays open, with a command that is still running when the turn ends.
        state.activePromptId = msg.id;
        update(state.sessionId, { sessionUpdate: 'tool_call', ...command('call_serve', 'in_progress') });
        return;
      }
      if (state.activePromptId !== null) {
        send({ id: state.activePromptId, result: { stopReason: 'end_turn' } });
        state.activePromptId = null;
      }
      update(state.sessionId, { sessionUpdate: 'tool_call', ...command('call_ask', 'pending') });
      state.pendingPermissionCallback = () => {
        update(state.sessionId, { sessionUpdate: 'tool_call_update', ...command('call_ask', 'completed') });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ASKED_AND_DONE' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      };
      send({
        id: 'perm-' + state.turns,
        method: 'session/request_permission',
        params: {
          sessionId: state.sessionId,
          toolCall: command('call_ask', 'pending'),
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    if (mode === 'elicitation') {
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_ask_1',
        name: 'ask_question',
        args: { questions: [{ question: 'Color', options: ['Red', 'Blue'], is_multi_select: false }] },
        status: 'pending',
        kind: 'other',
        title: 'Run ask_question',
      });
      state.pendingPermissionCallback = (result) => {
        fs.writeFileSync(path.join(dir, 'elicitation-result.json'), JSON.stringify(result));
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_ask_1',
          name: 'ask_question',
          status: 'completed',
          kind: 'other',
          title: 'Run ask_question',
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ELICITATION_ANSWERED' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      };
      send({
        id: 'elicit-1',
        method: 'elicitation/create',
        params: {
          sessionId: state.sessionId,
          toolCallId: 'call_ask_1',
          mode: 'form',
          message: 'The agent has 2 questions.',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: 'Pick a color',
                oneOf: [
                  { const: '1', title: 'Red' },
                  { const: '2', title: 'Blue' },
                ],
              },
              q1_other: {
                type: 'string',
                title: 'Other',
                description: 'Optional free-form answer to: Pick a color',
              },
              q2: {
                type: 'array',
                title: 'Pick tags',
                items: {
                  anyOf: [
                    { const: '1', title: 'Alpha' },
                    { const: '2', title: 'Beta' },
                  ],
                },
              },
              q2_other: {
                type: 'string',
                title: 'Other',
              },
            },
          },
        },
      });
      return;
    }

    if (mode === 'command') {
      const tasks = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'tasks');
      fs.mkdirSync(tasks, { recursive: true });
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_cmd_3',
        name: 'run_command',
        args: { CommandLine: 'make build' },
        status: 'in_progress',
        kind: 'execute',
        title: 'make build',
      });
      fs.writeFileSync(path.join(tasks, 'task-3.log'), '\\u001b[32mcompiling\\u001b[0m\\n 40%\\r 80%\\r\\nlinking\\n');
      const release = path.join(dir, 'release');
      state.activeTimer = setInterval(() => {
        if (!fs.existsSync(release)) return;
        clearInterval(state.activeTimer);
        state.activeTimer = null;
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_cmd_3',
          name: 'run_command',
          args: { CommandLine: 'make build' },
          status: 'completed',
          kind: 'execute',
          title: 'make build',
          rawOutput: { output: 'Command exited with code 0.\\n\\nCommand output:\\ncompiling\\nlinking\\ndone\\n', exit_code: 0 },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }, 25);
      return;
    }

    if (mode === 'stream-thoughts') {
      update(state.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'First ' } });
      update(state.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'streamed thought' } });
      update(state.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK\\n' } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'thoughts') {
      // Simulate agy acp omitting agent_thought_chunk while still writing transcript_full.jsonl.
      const logs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      fs.mkdirSync(logs, { recursive: true });
      const file = path.join(logs, 'transcript_full.jsonl');
      const turn = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\\n').filter(Boolean).length / 2 : 0;
      const step = turn * 2 + 1;
      fs.appendFileSync(file, JSON.stringify({ step_index: step - 1, type: 'USER_INPUT', status: 'DONE', content: 'mentions "PLANNER_RESPONSE" and "thinking"' }) + '\\n');
      fs.appendFileSync(file, JSON.stringify({ step_index: step, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-01-02T10:00:0' + turn + 'Z', thinking: 'thought ' + turn }) + '\\n');
      update(state.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK\\n' } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'plan') {
      const plan = 'Here is the plan.\\n<proposed_plan>\\n# Ship it\\n\\n- Step one\\n</proposed_plan>\\n';
      update(state.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: plan } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'permission-denied') {
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_denied_1',
        name: 'run_command',
        args: { CommandLine: 'git status' },
        status: 'failed',
        kind: 'execute',
        title: 'git status',
        rawOutput: { error: { type: 'permission_denied', message: 'permission check failed for unsandboxed "git status"' } },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'bg-command-wakeup') {
      const tasksDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'tasks');
      fs.mkdirSync(tasksDir, { recursive: true });
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_bg_1',
        name: 'run_command',
        args: { CommandLine: 'make test', toolSummary: 'Run test suite' },
        status: 'in_progress',
        kind: 'execute',
        title: 'make test',
      });
      fs.writeFileSync(path.join(tasksDir, 'task-2.log'), 'running tests...\\n');
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Waiting for background tests.' },
      });
      send({
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 800, outputTokens: 12, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 812 },
        },
      });
      const finishFlag = path.join(dir, 'finish-bg');
      const timer = setInterval(() => {
        if (!fs.existsSync(finishFlag)) return;
        clearInterval(timer);
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_bg_1',
          name: 'run_command',
          args: { CommandLine: 'make test', toolSummary: 'Run test suite' },
          status: 'completed',
          kind: 'execute',
          title: 'make test',
          rawOutput: { output: 'Command exited with code 0.\\n\\nCommand output:\\nALL GREEN\\n', exit_code: 0 },
        });
        setTimeout(() => {
          update(state.sessionId, {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Tests passed cleanly' },
          });
          update(state.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'BG_WAKEUP_DONE' },
          });
          update(state.sessionId, { sessionUpdate: 'usage_update', used: 3100, size: 1048576 });
        }, 25);
      }, 25);
      return;
    }

        if (mode === "bg-reactive-multi-step") {
          update(state.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "call_bg_multi_1",
            name: "run_command",
            args: { CommandLine: "make build", toolSummary: "Build project" },
            status: "in_progress",
            kind: "execute",
            title: "make build",
          });
          update(state.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Waiting on build." },
          });
          send({ id: msg.id, result: { stopReason: "end_turn" } });

          const finishFlag = path.join(dir, "finish-multi");
          const timer = setInterval(() => {
            if (!fs.existsSync(finishFlag)) return;
            clearInterval(timer);
            update(state.sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_bg_multi_1",
              name: "run_command",
              args: { CommandLine: "make build", toolSummary: "Build project" },
              status: "completed",
              kind: "execute",
              title: "make build",
              rawOutput: { output: "Command exited with code 0.\\n\\nBUILD_OK\\n", exit_code: 0 },
            });
            // Reactive wakeup emits commentary text, then a tool call, then a 1.6s thinking pause
            // (longer than the old 400ms/1200ms text settle timers!), then a second tool call,
            // then the final answer. All of it must stay in ONE single synthetic turn.
            setTimeout(() => {
              update(state.sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Checking logs." },
              });
              update(state.sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "call_reactive_1",
                name: "run_command",
                args: { CommandLine: "echo step1", toolSummary: "Step 1" },
                status: "in_progress",
                kind: "execute",
                title: "echo step1",
              });
              update(state.sessionId, {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_reactive_1",
                name: "run_command",
                args: { CommandLine: "echo step1", toolSummary: "Step 1" },
                status: "completed",
                kind: "execute",
                title: "echo step1",
                rawOutput: { output: "Command exited with code 0.\\n\\nstep1\\n", exit_code: 0 },
              });
              // Simulate usage_update arriving during silent thinking before step 2
              setTimeout(() => {
                update(state.sessionId, { sessionUpdate: "usage_update", used: 4200, size: 1048576 });
              }, 300);
              setTimeout(() => {
                update(state.sessionId, {
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: "Step 1 succeeded, verifying step 2." },
                });
                update(state.sessionId, {
                  sessionUpdate: "tool_call",
                  toolCallId: "call_reactive_2",
                  name: "run_command",
                  args: { CommandLine: "echo step2", toolSummary: "Step 2" },
                  status: "in_progress",
                  kind: "execute",
                  title: "echo step2",
                });
                update(state.sessionId, {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_reactive_2",
                  name: "run_command",
                  args: { CommandLine: "echo step2", toolSummary: "Step 2" },
                  status: "completed",
                  kind: "execute",
                  title: "echo step2",
                  rawOutput: { output: "Command exited with code 0.\\n\\nstep2\\n", exit_code: 0 },
                });
                setTimeout(() => {
                  update(state.sessionId, {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "MULTI_STEP_DONE" },
                  });
                  update(state.sessionId, { sessionUpdate: "usage_update", used: 4800, size: 1048576 });
                }, 50);
              }, 1600);
            }, 30);
          }, 25);
          return;
        }

        if (mode === "bg-reactive-silent-planner-end") {
          const parentLogs = path.join(
            process.env.HOME,
            ".gemini",
            "antigravity-cli",
            "brain",
            "native-conversation",
            ".system_generated",
            "logs",
          );
          fs.mkdirSync(parentLogs, { recursive: true });
          update(state.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "call_bg_silent_1",
            name: "run_command",
            args: { CommandLine: "make check", toolSummary: "Check project" },
            status: "in_progress",
            kind: "execute",
            title: "make check",
          });
          update(state.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Waiting on check." },
          });
          send({ id: msg.id, result: { stopReason: "end_turn" } });

          const finishFlag = path.join(dir, "finish-silent");
          const timer = setInterval(() => {
            if (!fs.existsSync(finishFlag)) return;
            clearInterval(timer);
            update(state.sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_bg_silent_1",
              name: "run_command",
              args: { CommandLine: "make check", toolSummary: "Check project" },
              status: "completed",
              kind: "execute",
              title: "make check",
              rawOutput: { output: "Command exited with code 0.\\n\\nCHECK_OK\\n", exit_code: 0 },
            });
            setTimeout(() => {
              update(state.sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "call_silent_tool",
                name: "run_command",
                args: { CommandLine: "echo cleanup", toolSummary: "Cleanup" },
                status: "in_progress",
                kind: "execute",
                title: "echo cleanup",
              });
              update(state.sessionId, {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_silent_tool",
                name: "run_command",
                args: { CommandLine: "echo cleanup", toolSummary: "Cleanup" },
                status: "completed",
                kind: "execute",
                title: "echo cleanup",
                rawOutput: { output: "Command exited with code 0.\\n\\ncleanup\\n", exit_code: 0 },
              });
              const nowIso = new Date().toISOString();
              fs.appendFileSync(
                path.join(parentLogs, "transcript_full.jsonl"),
                JSON.stringify({
                  step_index: 10,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  created_at: nowIso,
                  input_tokens: 2_000,
                  cache_read_tokens: 48_000,
                  output_tokens: 400,
                  thinking_tokens: 120,
                  tool_calls: [{ name: "run_command", args: { CommandLine: "echo cleanup" } }],
                }) +
                  "\\n" +
                  JSON.stringify({
                    step_index: 11,
                    type: "GENERIC",
                    status: "DONE",
                    created_at: nowIso,
                    content: "Command exited with code 0.\\n\\ncleanup",
                  }) +
                  "\\n" +
                  JSON.stringify({
                    step_index: 12,
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    created_at: nowIso,
                    input_tokens: 1_500,
                    cache_read_tokens: 48_500,
                    output_tokens: 250,
                    thinking_tokens: 80,
                    content: "",
                  }) +
                  "\\n",
              );
            }, 30);
          }, 25);
          return;
        }

        if (mode === "bg-reactive-planner-end-edge-cases") {
          const parentLogs = path.join(
            process.env.HOME,
            ".gemini",
            "antigravity-cli",
            "brain",
            "native-conversation",
            ".system_generated",
            "logs",
          );
          fs.mkdirSync(parentLogs, { recursive: true });
          const transcriptFile = path.join(parentLogs, "transcript_full.jsonl");
          update(state.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "call_bg_edge_1",
            name: "run_command",
            args: { CommandLine: "make edge", toolSummary: "Edge check" },
            status: "in_progress",
            kind: "execute",
            title: "make edge",
          });
          update(state.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Waiting on edge check." },
          });
          send({ id: msg.id, result: { stopReason: "end_turn" } });

          const finishFlag = path.join(dir, "finish-edge");
          const timer = setInterval(() => {
            if (!fs.existsSync(finishFlag)) return;
            clearInterval(timer);
            const staleIso = new Date(Date.now() - 45_000).toISOString();
            fs.appendFileSync(
              transcriptFile,
              JSON.stringify({
                step_index: 3,
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: staleIso,
                content: "Waiting on edge check.",
              }) +
                "\\n" +
                JSON.stringify({
                  step_index: 4,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  created_at: new Date().toISOString(),
                  content: "<SYSTEM_MESSAGE>\\nBackground check finished\\n</SYSTEM_MESSAGE>",
                }) +
                "\\n",
            );
            update(state.sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_bg_edge_1",
              name: "run_command",
              args: { CommandLine: "make edge", toolSummary: "Edge check" },
              status: "completed",
              kind: "execute",
              title: "make edge",
              rawOutput: { output: "Command exited with code 0.\\n\\nEDGE_OK\\n", exit_code: 0 },
            });
            setTimeout(() => {
              update(state.sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "call_par_1",
                name: "run_command",
                args: { CommandLine: "echo par1", toolSummary: "Par 1" },
                status: "in_progress",
                kind: "execute",
                title: "echo par1",
              });
              update(state.sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "call_par_2",
                name: "run_command",
                args: { CommandLine: "echo par2", toolSummary: "Par 2" },
                status: "in_progress",
                kind: "execute",
                title: "echo par2",
              });
              update(state.sessionId, {
                sessionUpdate: "tool_call_update",
                toolCallId: "call_par_1",
                name: "run_command",
                args: { CommandLine: "echo par1", toolSummary: "Par 1" },
                status: "completed",
                kind: "execute",
                title: "echo par1",
                rawOutput: { output: "Command exited with code 0.\\n\\npar1\\n", exit_code: 0 },
              });
              fs.appendFileSync(
                transcriptFile,
                JSON.stringify({
                  step_index: 10,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  created_at: staleIso,
                  tool_calls: [{ name: "run_command" }, { name: "run_command" }],
                }) +
                  "\\n" +
                  JSON.stringify({
                    step_index: 11,
                    type: "GENERIC",
                    status: "DONE",
                    created_at: staleIso,
                    content: "",
                  }) +
                  "\\n" +
                  JSON.stringify({
                    step_index: 12,
                    type: "GENERIC",
                    status: "ERROR",
                    created_at: staleIso,
                  }) +
                  "\\n" +
                  JSON.stringify({
                    step_index: 13,
                    type: "PLANNER_RESPONSE",
                    status: "DONE",
                    created_at: staleIso,
                    content: "",
                  }) +
                  "\\n",
              );
              setTimeout(() => {
                update(state.sessionId, {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_par_2",
                  name: "run_command",
                  args: { CommandLine: "echo par2", toolSummary: "Par 2" },
                  status: "completed",
                  kind: "execute",
                  title: "echo par2",
                  rawOutput: { output: "Command exited with code 0.\\n\\npar2\\n", exit_code: 0 },
                });
                setTimeout(() => {
                  update(state.sessionId, {
                    sessionUpdate: "usage_update",
                    used: 5100,
                    size: 1048576,
                  });
                }, 40);
              }, 1200);
            }, 30);
          }, 25);
          return;
        }

        if (mode === "bg-reactive-prior-tool-completes-mid-turn") {
          update(state.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "call_bg_a",
            name: "run_command",
            args: { CommandLine: "make taskA", toolSummary: "Task A" },
            status: "in_progress",
            kind: "execute",
            title: "make taskA",
          });
          update(state.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "call_bg_b",
            name: "run_command",
            args: { CommandLine: "make taskB", toolSummary: "Task B" },
            status: "in_progress",
            kind: "execute",
            title: "make taskB",
          });
          update(state.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Started both tasks." },
          });
          send({ id: msg.id, result: { stopReason: "end_turn" } });

          const finishFlag = path.join(dir, "finish-both");
          const timer = setInterval(() => {
            if (!fs.existsSync(finishFlag)) return;
            clearInterval(timer);
            update(state.sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_bg_a",
              name: "run_command",
              args: { CommandLine: "make taskA", toolSummary: "Task A" },
              status: "completed",
              kind: "execute",
              title: "make taskA",
              rawOutput: { output: "Command exited with code 0.\\n\\nTASK_A_OK\\n", exit_code: 0 },
            });
            setTimeout(() => {
              update(state.sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Task A finished cleanly." },
              });
              update(state.sessionId, { sessionUpdate: "usage_update", used: 3300, size: 1048576 });
              setTimeout(() => {
                update(state.sessionId, {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call_bg_b",
                  name: "run_command",
                  args: { CommandLine: "make taskB", toolSummary: "Task B" },
                  status: "completed",
                  kind: "execute",
                  title: "make taskB",
                  rawOutput: { output: "Command exited with code 0.\\n\\nTASK_B_OK\\n", exit_code: 0 },
                });
              }, 100);
            }, 30);
          }, 25);
          return;
        }

        if (mode === "bg-reactive-prepolled-and-immediate-bg") {
          const parentLogs = path.join(
            process.env.HOME,
            ".gemini",
            "antigravity-cli",
            "brain",
            "native-conversation",
            ".system_generated",
            "logs",
          );
          fs.mkdirSync(parentLogs, { recursive: true });
          const transcriptFile = path.join(parentLogs, "transcript_full.jsonl");
          update(state.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "call_bg_pre_1",
            name: "run_command",
            args: { CommandLine: "make pre", toolSummary: "Pre check" },
            status: "in_progress",
            kind: "execute",
            title: "make pre",
          });
          update(state.sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Waiting on pre check." },
          });
          // Both Turn 1's PLANNER_RESPONSE (step 3) and the next wakeup's SYSTEM_MESSAGE (step 4)
          // are already on disk BEFORE Turn 1 settles (tests Blocker #1).
          const iso = new Date().toISOString();
          fs.appendFileSync(
            transcriptFile,
            JSON.stringify({
              step_index: 3,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: iso,
              content: "Waiting on pre check.",
            }) +
              "\\n" +
              JSON.stringify({
                step_index: 4,
                type: "SYSTEM_MESSAGE",
                status: "DONE",
                created_at: iso,
                content: "<SYSTEM_MESSAGE>\\nPre check finished\\n</SYSTEM_MESSAGE>",
              }) +
              "\\n",
          );
          send({ id: msg.id, result: { stopReason: "end_turn" } });

          const finishFlag = path.join(dir, "finish-pre");
          const timer = setInterval(() => {
            if (!fs.existsSync(finishFlag)) return;
            clearInterval(timer);
            // Write Turn 2's entire transcript (tool + task_backgrounded + final PLANNER_RESPONSE)
            // BEFORE ACP stdout delivers the immediate-backgrounded schedule tool call, so the
            // idle poller advances cursor to EOF before openReactiveTurn runs (tests Blocker #2).
            fs.appendFileSync(
              transcriptFile,
              JSON.stringify({
                step_index: 5,
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: iso,
                tool_calls: [{ name: "schedule", args: { DurationSeconds: 60, Prompt: "Recheck" } }],
              }) +
                "\\n" +
                JSON.stringify({
                  step_index: 6,
                  type: "GENERIC",
                  status: "RUNNING",
                  created_at: iso,
                  content:
                    "Tool is running as a background task with task id: conv-1/task-6\\nTask Description: Timer: Recheck\\n",
                }) +
                "\\n" +
                JSON.stringify({
                  step_index: 7,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  created_at: iso,
                  content: "",
                }) +
                "\\n",
            );
            setTimeout(() => {
              update(state.sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "call_reactive_sched_1",
                name: "schedule",
                args: { DurationSeconds: 60, Prompt: "Recheck" },
                status: "in_progress",
                kind: "other",
                title: "schedule",
              });
            }, 1200);
          }, 25);
          return;
        }

    if (mode === 'bg-schedule-stop') {
      if (state.turns === 1) {
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_sched_1',
          name: 'schedule',
          args: { DurationSeconds: 60, Prompt: 'Check build status' },
          status: 'in_progress',
          kind: 'other',
          title: 'schedule',
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Timer armed.' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'WARM_AFTER_TASK_STOP' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'bg-subagent') {
      const subId = '802faf6b-89a0-4885-bee2-7bcbd8521776';
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      const subLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', subId, '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      fs.mkdirSync(subLogs, { recursive: true });
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sub_1',
        name: 'invoke_subagent',
        args: { Role: 'Codebase Researcher', TypeName: 'research' },
        status: 'in_progress',
        kind: 'other',
        title: 'invoke_subagent',
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_sub_1',
        name: 'invoke_subagent',
        args: { Role: 'Codebase Researcher', TypeName: 'research' },
        status: 'completed',
        kind: 'other',
        title: 'invoke_subagent',
        rawOutput: { output: 'Subagent started' },
      });
      fs.appendFileSync(
        path.join(parentLogs, 'transcript_full.jsonl'),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-11-20T23:37:38Z',
          content: 'Created the following subagent:\\n{\\n  "conversationId": "' + subId + '"\\n}',
        }) + '\\n',
      );
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Subagent launched.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });

      let stepped = false;
      let waited = false;
      let peerSent = false;
      let replied = false;
      const stepFlag = path.join(dir, 'subagent-step');
      const waitFlag = path.join(dir, 'subagent-wait');
      const peerFlag = path.join(dir, 'subagent-peer');
      const replyDoneFlag = path.join(dir, 'subagent-reply-done');
      const doneFlag = path.join(dir, 'subagent-done');
      const timer = setInterval(() => {
        if (!stepped && fs.existsSync(stepFlag)) {
          stepped = true;
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 1,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 4000,
              cache_read_tokens: 500,
              output_tokens: 100,
              tool_calls: [{ name: 'read_file', args: { Path: '/Users/me/app/index.ts' } }],
            }) + '\\n',
          );
        }
        if (!waited && fs.existsSync(waitFlag)) {
          waited = true;
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 2,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 500,
              cache_read_tokens: 1000,
              output_tokens: 20,
              content: 'Waiting for background command.',
            }) + '\\n',
          );
        }
        if (!peerSent && fs.existsSync(peerFlag)) {
          peerSent = true;
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 3,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 200,
              cache_read_tokens: 800,
              output_tokens: 15,
              tool_calls: [{ name: 'send_message', args: { Recipient: 'peer-subagent-1', Message: 'Checking with peer' } }],
            }) + '\\n' +
            JSON.stringify({
              step_index: 4,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 150,
              cache_read_tokens: 850,
              output_tokens: 10,
              content: 'Waiting for peer reply.',
            }) + '\\n',
          );
        }
        if (!replied && fs.existsSync(replyDoneFlag)) {
          replied = true;
          clearInterval(timer);
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 5,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 400,
              cache_read_tokens: 1200,
              output_tokens: 30,
              tool_calls: [{ name: 'send_message', args: { Recipient: 'native-conversation', Message: 'SUB_OK' } }],
            }) + '\\n' +
            JSON.stringify({
              step_index: 6,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 300,
              cache_read_tokens: 1500,
              output_tokens: 25,
              content: 'I have replied to the caller agent with \`SUB_OK\`.',
            }) + '\\n',
          );
        }
        if (fs.existsSync(doneFlag)) {
          clearInterval(timer);
          fs.appendFileSync(
            path.join(parentLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 5,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: '2026-11-20T23:37:45Z',
              content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:37:45Z sender=' + subId + ' priority=MESSAGE_PRIORITY_HIGH content=FOUND_IT\\n</SYSTEM_MESSAGE>',
            }) + '\\n',
          );
        }
      }, 25);
      return;
    }

    if (mode === 'bg-subagent-revival') {
      const subId = '802faf6b-89a0-4885-bee2-7bcbd8521776';
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      const subLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', subId, '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      fs.mkdirSync(subLogs, { recursive: true });
      if (state.turns === 1) {
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_sub_rev_1',
          name: 'invoke_subagent',
          args: { Role: 'Codebase Researcher', TypeName: 'research' },
          status: 'in_progress',
          kind: 'other',
          title: 'invoke_subagent',
        });
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_sub_rev_1',
          name: 'invoke_subagent',
          args: { Role: 'Codebase Researcher', TypeName: 'research' },
          status: 'completed',
          kind: 'other',
          title: 'invoke_subagent',
          rawOutput: { output: '{"conversationId":"' + subId + '"}' },
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Round 1 started.' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        const r1DoneFlag = path.join(dir, 'subagent-r1-done');
        const r1Timer = setInterval(() => {
          if (fs.existsSync(r1DoneFlag)) {
            clearInterval(r1Timer);
            // Fast Round 1: unread step_index 0 SYSTEM_MESSAGE + send_message appear at the
            // same moment as the parent SYSTEM_MESSAGE so Step 1 drains them before Step 3 runs.
            fs.appendFileSync(
              path.join(subLogs, 'transcript_full.jsonl'),
              JSON.stringify({
                step_index: 0,
                type: 'SYSTEM_MESSAGE',
                status: 'DONE',
                content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:37:38Z sender=native-conversation priority=MESSAGE_PRIORITY_HIGH content=Round 1 task\\n</SYSTEM_MESSAGE>',
              }) + '\\n' +
              JSON.stringify({
                step_index: 1,
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                input_tokens: 1000,
                cache_read_tokens: 200,
                output_tokens: 50,
                tool_calls: [{ name: 'send_message', args: { Recipient: 'native-conversation', Message: 'ROUND_1_OK' } }],
              }) + '\\n',
            );
            fs.appendFileSync(
              path.join(parentLogs, 'transcript_full.jsonl'),
              JSON.stringify({
                step_index: 2,
                type: 'SYSTEM_MESSAGE',
                status: 'DONE',
                created_at: '2026-11-20T23:37:45Z',
                content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:37:45Z sender=' + subId + ' priority=MESSAGE_PRIORITY_HIGH content=ROUND_1_OK\\n</SYSTEM_MESSAGE>',
              }) + '\\n',
            );
          }
        }, 25);
        return;
      }

      // Turn 2: revive the subagent via send_message, while Round 1's closing PLANNER_RESPONSE
      // and a stray task SYSTEM_MESSAGE land before Round 2's real parent SYSTEM_MESSAGE.
      fs.appendFileSync(
        path.join(subLogs, 'transcript_full.jsonl'),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 100,
          cache_read_tokens: 50,
          output_tokens: 10,
          content: 'Round 1 closing line.',
        }) + '\\n' +
        JSON.stringify({
          step_index: 3,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:37:46Z sender=' + subId + '/task-1 priority=MESSAGE_PRIORITY_HIGH content=Old task\\n</SYSTEM_MESSAGE>',
        }) + '\\n',
      );
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_send_rev_2',
        name: 'send_message',
        args: { Recipient: subId, Message: 'Follow-up round 2' },
        status: 'in_progress',
        kind: 'other',
        title: 'send_message',
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_send_rev_2',
        name: 'send_message',
        args: { Recipient: subId, Message: 'Follow-up round 2' },
        status: 'completed',
        kind: 'other',
        title: 'send_message',
        rawOutput: { output: 'Sent' },
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Revived subagent.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });

      let round2Started = false;
      let round2Done = false;
      const r2StartFlag = path.join(dir, 'subagent-r2-start');
      const r2DoneFlag = path.join(dir, 'subagent-r2-done');
      const timer = setInterval(() => {
        if (!round2Started && fs.existsSync(r2StartFlag)) {
          round2Started = true;
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 4,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:38:00Z sender=native-conversation priority=MESSAGE_PRIORITY_HIGH content=Follow-up round 2\\n</SYSTEM_MESSAGE>',
            }) + '\\n' +
            JSON.stringify({
              step_index: 5,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 600,
              cache_read_tokens: 400,
              output_tokens: 20,
              tool_calls: [{ name: 'read_file', args: { Path: '/Users/me/app/round2.ts' } }],
            }) + '\\n',
          );
        }
        if (!round2Done && fs.existsSync(r2DoneFlag)) {
          round2Done = true;
          clearInterval(timer);
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 6,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 300,
              cache_read_tokens: 700,
              output_tokens: 25,
              tool_calls: [{ name: 'send_message', args: { Recipient: 'native-conversation', Message: 'ROUND_2_OK' } }],
            }) + '\\n' +
            JSON.stringify({
              step_index: 7,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 200,
              cache_read_tokens: 800,
              output_tokens: 15,
              content: 'Round 2 complete.',
            }) + '\\n',
          );
        }
      }, 25);
      return;
    }

    if (mode === 'bg-subagent-revival-after-restart') {
      const subId = 'a1b2c3d4-e5f6-4789-8abc-def012345678';
      const unknownUuid = '11111111-1111-1111-1111-111111111111';
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      const subLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', subId, '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      fs.mkdirSync(subLogs, { recursive: true });

      // Simulate Round 1 completed in an earlier process before restart:
      // the subagent transcript already exists on disk, while this new ACP
      // process has never seen invoke_subagent for subId.
      fs.writeFileSync(
        path.join(subLogs, 'transcript_full.jsonl'),
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:00:00Z sender=native-conversation priority=MESSAGE_PRIORITY_HIGH content=Round 1 review\\n</SYSTEM_MESSAGE>',
        }) + '\\n' +
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 900,
          cache_read_tokens: 100,
          output_tokens: 50,
          tool_calls: [{ name: 'send_message', args: { Recipient: 'native-conversation', Message: 'ROUND_1_VERDICT' } }],
        }) + '\\n' +
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 100,
          cache_read_tokens: 50,
          output_tokens: 20,
          content: 'Round 1 complete.',
        }) + '\\n',
      );

      // Unknown UUID (no local subagent transcript) must not create a phantom task.
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_send_unknown',
        name: 'send_message',
        args: { Recipient: unknownUuid, Message: 'Ping unknown' },
        status: 'in_progress',
        kind: 'other',
        title: 'send_message',
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_send_unknown',
        name: 'send_message',
        args: { Recipient: unknownUuid, Message: 'Ping unknown' },
        status: 'completed',
        kind: 'other',
        title: 'send_message',
        rawOutput: { output: 'Sent' },
      });

      // Revive the pre-existing subagent via send_message on the fresh process.
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_send_resumed_sub',
        name: 'send_message',
        args: { Recipient: subId, Message: 'Review Round 2 changes' },
        status: 'in_progress',
        kind: 'other',
        title: 'send_message',
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_send_resumed_sub',
        name: 'send_message',
        args: { Recipient: subId, Message: 'Review Round 2 changes' },
        status: 'completed',
        kind: 'other',
        title: 'send_message',
        rawOutput: { output: 'Sent' },
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Waiting for Round 2 review.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });

      let r2ProgressWritten = false;
      let r2DoneWritten = false;
      let r2ParentWakeupWritten = false;
      const r2ProgressFlag = path.join(dir, 'resumed-r2-progress');
      const r2DoneFlag = path.join(dir, 'resumed-r2-done');
      const r2ParentWakeupFlag = path.join(dir, 'resumed-r2-parent-wakeup');
      const timer = setInterval(() => {
        if (!r2ProgressWritten && fs.existsSync(r2ProgressFlag)) {
          r2ProgressWritten = true;
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 3,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:10:00Z sender=native-conversation priority=MESSAGE_PRIORITY_HIGH content=Review Round 2 changes\\n</SYSTEM_MESSAGE>',
            }) + '\\n' +
            JSON.stringify({
              step_index: 4,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 400,
              cache_read_tokens: 100,
              output_tokens: 25,
              tool_calls: [{ name: 'read_file', args: { Path: '/Users/me/app/check.ts' } }],
            }) + '\\n',
          );
        }
        if (!r2DoneWritten && fs.existsSync(r2DoneFlag)) {
          r2DoneWritten = true;
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 5,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 300,
              cache_read_tokens: 200,
              output_tokens: 40,
              tool_calls: [{ name: 'send_message', args: { Recipient: 'native-conversation', Message: 'ROUND_2_VERDICT' } }],
            }) + '\\n' +
            JSON.stringify({
              step_index: 6,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 150,
              cache_read_tokens: 50,
              output_tokens: 10,
              content: 'Round 2 review complete.',
            }) + '\\n',
          );
        }
        if (!r2ParentWakeupWritten && fs.existsSync(r2ParentWakeupFlag)) {
          r2ParentWakeupWritten = true;
          clearInterval(timer);
          update(state.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'RESUMED_SUBAGENT_WAKEUP_OK' },
          });
          fs.appendFileSync(
            path.join(parentLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 10,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:10:05Z sender=' + subId + ' priority=MESSAGE_PRIORITY_HIGH content=ROUND_2_VERDICT\\n</SYSTEM_MESSAGE>',
            }) + '\\n' +
            JSON.stringify({
              step_index: 11,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              content: 'RESUMED_SUBAGENT_WAKEUP_OK',
            }) + '\\n',
          );
        }
      }, 25);
      return;
    }

    if (mode === 'bg-subagent-revival-direct-completed') {
      const parentUuid = 'f0e1d2c3-b4a5-4678-9abc-0123456789ab';
      const subId = 'b2c3d4e5-f6a7-4890-9bcd-ef0123456789';
      const failedSubId = 'c3d4e5f6-a7b8-4901-8cde-f01234567890';
      state.sessionId = parentUuid;
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', parentUuid, '.system_generated', 'logs');
      const upperParentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', parentUuid.toUpperCase(), '.system_generated', 'logs');
      const subLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', subId, '.system_generated', 'logs');
      const failedSubLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', failedSubId, '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      fs.mkdirSync(upperParentLogs, { recursive: true });
      fs.mkdirSync(subLogs, { recursive: true });
      fs.mkdirSync(failedSubLogs, { recursive: true });

      // Seed both lowercase and uppercase parent transcripts so case-insensitive
      // self-message rejection is exercised on case-sensitive Linux CI as well as macOS.
      fs.writeFileSync(path.join(parentLogs, 'transcript_full.jsonl'), '');
      fs.writeFileSync(path.join(upperParentLogs, 'transcript_full.jsonl'), '');
      // Distinct existing subagent transcript targeted only by failed send_message calls.
      fs.writeFileSync(path.join(failedSubLogs, 'transcript_full.jsonl'), '');

      // Simulate Round 1 completed AND Round 2's wakeup SYSTEM_MESSAGE already
      // flushed to disk BEFORE send_message arrives straight as completed.
      fs.writeFileSync(
        path.join(subLogs, 'transcript_full.jsonl'),
        JSON.stringify({
          step_index: 0,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:00:00Z sender=' + parentUuid + ' priority=MESSAGE_PRIORITY_HIGH content=Round 1\\n</SYSTEM_MESSAGE>',
        }) + '\\n' +
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 800,
          output_tokens: 40,
          tool_calls: [{ name: 'send_message', args: { Recipient: parentUuid, Message: 'R1_OK' } }],
        }) + '\\n' +
        JSON.stringify({
          step_index: 2,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:05:00Z sender=' + parentUuid + ' priority=MESSAGE_PRIORITY_HIGH content=Round 2 fast wakeup\\n</SYSTEM_MESSAGE>',
        }) + '\\n',
      );

      // Self-messages (both uppercase and lowercase parent UUID) must be ignored.
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_send_self_upper',
        name: 'send_message',
        args: { Recipient: parentUuid.toUpperCase(), Message: 'Self ping upper' },
        status: 'completed',
        kind: 'other',
        title: 'send_message',
        rawOutput: { output: 'Sent' },
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_send_self_lower',
        name: 'send_message',
        args: { Recipient: parentUuid, Message: 'Self ping lower' },
        status: 'completed',
        kind: 'other',
        title: 'send_message',
        rawOutput: { output: 'Sent' },
      });

      // Failed send_message calls against a distinct existing subagent (both raw
      // status='failed' and status='completed' with normalized rawOutput error)
      // must NOT start any task.
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_send_failed',
        name: 'send_message',
        args: { Recipient: failedSubId, Message: 'Will fail' },
        status: 'in_progress',
        kind: 'other',
        title: 'send_message',
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_send_failed',
        name: 'send_message',
        args: { Recipient: failedSubId, Message: 'Will fail' },
        status: 'failed',
        kind: 'other',
        title: 'send_message',
        rawOutput: { output: 'Delivery failed' },
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_send_normalized_error',
        name: 'send_message',
        args: { Recipient: failedSubId, Message: 'Normalized error' },
        status: 'completed',
        kind: 'other',
        title: 'send_message',
        rawOutput: { error: 'Recipient unavailable' },
      });

      // Direct completed send_message (no prior in_progress) after Round 2 SYSTEM_MESSAGE
      // already hit disk: must NOT wedge awaitingWakeup.
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_send_direct_done',
        name: 'send_message',
        args: { Recipient: subId, Message: 'Round 2 fast wakeup' },
        status: 'completed',
        kind: 'other',
        title: 'send_message',
        rawOutput: { output: 'Sent' },
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Direct revival sent.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });

      let stepWritten = false;
      let finishWritten = false;
      const stepFlag = path.join(dir, 'direct-r2-step');
      const finishFlag = path.join(dir, 'direct-r2-finish');
      const timer = setInterval(() => {
        if (!stepWritten && fs.existsSync(stepFlag)) {
          stepWritten = true;
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 3,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 300,
              output_tokens: 20,
              tool_calls: [{ name: 'read_file', args: { Path: '/Users/me/app/fast.ts' } }],
            }) + '\\n',
          );
        }
        if (!finishWritten && fs.existsSync(finishFlag)) {
          finishWritten = true;
          clearInterval(timer);
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 4,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 250,
              output_tokens: 30,
              tool_calls: [{ name: 'send_message', args: { Recipient: parentUuid, Message: 'DIRECT_R2_OK' } }],
            }) + '\\n' +
            JSON.stringify({
              step_index: 5,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 100,
              output_tokens: 10,
              content: 'Direct Round 2 complete.',
            }) + '\\n',
          );
        }
      }, 25);
      return;
    }

    if (mode === 'bg-subagent-title-across-respawn') {
      const subId = 'd4e5f6a7-b8c9-4012-9def-0123456789ab';
      const subLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', subId, '.system_generated', 'logs');
      fs.mkdirSync(subLogs, { recursive: true });
      if (spawnNumber === 1) {
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_titled_sub_1',
          name: 'invoke_subagent',
          args: { Role: 'Architecture Reviewer', TypeName: 'research' },
          status: 'in_progress',
          kind: 'other',
          title: 'invoke_subagent',
        });
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_titled_sub_1',
          name: 'invoke_subagent',
          args: { Role: 'Architecture Reviewer', TypeName: 'research' },
          status: 'completed',
          kind: 'other',
          title: 'invoke_subagent',
          rawOutput: { output: '{"conversationId":"' + subId + '"}' },
        });
        fs.writeFileSync(
          path.join(subLogs, 'transcript_full.jsonl'),
          JSON.stringify({
            step_index: 0,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:00:00Z sender=native-conversation priority=MESSAGE_PRIORITY_HIGH content=Initial review\\n</SYSTEM_MESSAGE>',
          }) + '\\n',
        );
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Spawned Architecture Reviewer.' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        const exitFlag = path.join(dir, 'exit-titled-spawn-1');
        const exitTimer = setInterval(() => {
          if (fs.existsSync(exitFlag)) {
            clearInterval(exitTimer);
            process.exit(0);
          }
        }, 20);
        return;
      }

      // Spawn 2 (after process 1 exited cleanly and ACP respawned with empty proc.backgroundTasks):
      // send_message revives subId and must reuse its remembered title from context.knownSubagentTitles.
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_titled_sub_revive',
        name: 'send_message',
        args: { Recipient: subId, Message: 'Follow-up check' },
        status: 'in_progress',
        kind: 'other',
        title: 'send_message',
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_titled_sub_revive',
        name: 'send_message',
        args: { Recipient: subId, Message: 'Follow-up check' },
        status: 'completed',
        kind: 'other',
        title: 'send_message',
        rawOutput: { output: 'Sent' },
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Revived Architecture Reviewer.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'bg-command-targeted-kill') {
      const cmdA = 'sleep 30 && echo solla-target-a';
      const cmdB = 'sleep 30 && echo solla-target-b';
      const childA = cp.spawn('/bin/sh', ['-c', cmdA], { detached: true, stdio: 'ignore' });
      const childB = cp.spawn('/bin/sh', ['-c', cmdB], { detached: true, stdio: 'ignore' });
      spawnedChildren.push(childA, childB);
      childA.on('exit', () => {
        // Real agy acp emits a terminal failed update immediately when a killed command exits.
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_kill_a',
          name: 'run_command',
          args: { CommandLine: cmdA, IsDaemon: true, toolSummary: 'Task A' },
          status: 'failed',
          kind: 'execute',
          title: cmdA,
          rawOutput: { output: 'Command terminated by signal SIGTERM.', exit_code: 143 },
        });
      });
      fs.writeFileSync(path.join(dir, 'child-pids.json'), JSON.stringify({ a: childA.pid, b: childB.pid }));
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_kill_a',
        name: 'run_command',
        args: { CommandLine: cmdA, IsDaemon: true, toolSummary: 'Task A' },
        status: 'in_progress',
        kind: 'execute',
        title: cmdA,
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_kill_b',
        name: 'run_command',
        args: { CommandLine: cmdB, IsDaemon: true, toolSummary: 'Task B' },
        status: 'in_progress',
        kind: 'execute',
        title: cmdB,
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Both background commands running.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'bg-subagent-silent-wakeup') {
      const subId = '913faf6b-89a0-4885-bee2-7bcbd8521777';
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      const subLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', subId, '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      fs.mkdirSync(subLogs, { recursive: true });
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sub_wake_1',
        name: 'invoke_subagent',
        args: { Role: 'Codebase Auditor', TypeName: 'research' },
        status: 'in_progress',
        kind: 'other',
        title: 'invoke_subagent',
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_sub_wake_1',
        name: 'invoke_subagent',
        args: { Role: 'Codebase Auditor', TypeName: 'research' },
        status: 'completed',
        kind: 'other',
        title: 'invoke_subagent',
        rawOutput: { output: '{"conversationId":"' + subId + '"}' },
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Waiting on auditor.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });

      let woke = false;
      let replied = false;
      const wakeFlag = path.join(dir, 'subagent-msg');
      const replyFlag = path.join(dir, 'emit-delayed-reply');
      const timer = setInterval(() => {
        if (!woke && fs.existsSync(wakeFlag)) {
          woke = true;
          fs.appendFileSync(
            path.join(parentLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 5,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: new Date().toISOString(),
              content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:37:45Z sender=' + subId + ' priority=MESSAGE_PRIORITY_HIGH content=AUDIT_PASS\\n</SYSTEM_MESSAGE>',
            }) + '\\n',
          );
        }
        if (!replied && fs.existsSync(replyFlag)) {
          replied = true;
          clearInterval(timer);
          update(state.sessionId, {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_after_silent_think',
            name: 'run_command',
            args: { CommandLine: 'git status', toolSummary: 'Check git status' },
            status: 'in_progress',
            kind: 'execute',
            title: 'git status',
          });
          update(state.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_after_silent_think',
            name: 'run_command',
            args: { CommandLine: 'git status', toolSummary: 'Check git status' },
            status: 'completed',
            kind: 'execute',
            title: 'git status',
            rawOutput: { output: 'Command exited with code 0.\\n\\nclean\\n', exit_code: 0 },
          });
          update(state.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'SUBAGENT_WAKEUP_OK' },
          });
          update(state.sessionId, { sessionUpdate: 'usage_update', used: 6200, size: 1048576 });
        }
      }, 25);
      return;
    }

    if (mode === 'bg-subagent-transcript-first-wakeup') {
      const subId = 'a24faf6b-89a0-4885-bee2-7bcbd8521778';
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      const subLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', subId, '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      fs.mkdirSync(subLogs, { recursive: true });
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sub_tf_1',
        name: 'invoke_subagent',
        args: { Role: 'Verification Judge', TypeName: 'research' },
        status: 'in_progress',
        kind: 'other',
        title: 'invoke_subagent',
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_sub_tf_1',
        name: 'invoke_subagent',
        args: { Role: 'Verification Judge', TypeName: 'research' },
        status: 'completed',
        kind: 'other',
        title: 'invoke_subagent',
        rawOutput: { output: '{"conversationId":"' + subId + '"}' },
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Waiting on judge.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });

      let subDone = false;
      let parentDone = false;
      const subDoneFlag = path.join(dir, 'subagent-reply');
      const parentDoneFlag = path.join(dir, 'parent-wakeup-and-reply');
      const timer = setInterval(() => {
        if (!subDone && fs.existsSync(subDoneFlag)) {
          subDone = true;
          fs.appendFileSync(
            path.join(subLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 1,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 900,
              cache_read_tokens: 100,
              output_tokens: 40,
              tool_calls: [{ name: 'send_message', args: { Recipient: 'native-conversation', Message: 'PASS' } }],
            }) + '\\n' +
            JSON.stringify({
              step_index: 2,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              input_tokens: 300,
              cache_read_tokens: 700,
              output_tokens: 20,
              content: 'Sent PASS to caller.',
            }) + '\\n',
          );
        }
        if (!parentDone && fs.existsSync(parentDoneFlag)) {
          parentDone = true;
          clearInterval(timer);
          fs.appendFileSync(
            path.join(parentLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 6,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: new Date().toISOString(),
              content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:38:00Z sender=' + subId + ' priority=MESSAGE_PRIORITY_HIGH content=PASS\\n</SYSTEM_MESSAGE>',
            }) + '\\n',
          );
          update(state.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'TRANSCRIPT_FIRST_OK' },
          });
          update(state.sessionId, { sessionUpdate: 'usage_update', used: 5400, size: 1048576 });
        }
      }, 25);
      return;
    }

    if (mode === 'bg-wakeup-prior-planner-end-and-usage-isolation') {
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      const transcriptFile = path.join(parentLogs, 'transcript_full.jsonl');
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_bg_iso_1',
        name: 'run_command',
        args: { CommandLine: 'make iso', toolSummary: 'Isolation check' },
        status: 'in_progress',
        kind: 'execute',
        title: 'make iso',
      });
      // Prior turn had a SYSTEM_MESSAGE (step 2) before Turn 1's PLANNER_RESPONSE (step 3) was flushed.
      fs.appendFileSync(
        transcriptFile,
        JSON.stringify({
          step_index: 1,
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: new Date().toISOString(),
          content: 'Tool is running as a background task with task id: conv-iso/task-1\\nTask Description: make iso\\n',
        }) + '\\n' +
        JSON.stringify({
          step_index: 2,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '<SYSTEM_MESSAGE>\\nPrior in-turn notice\\n</SYSTEM_MESSAGE>',
        }) + '\\n',
      );
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Waiting on iso.' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });

      let taskDone = false;
      let staleWritten = false;
      let realWakeWritten = false;
      let lateTaskFinishedWritten = false;
      const doneFlag = path.join(dir, 'iso-task-done');
      const staleFlag = path.join(dir, 'iso-write-stale');
      const wakeFlag = path.join(dir, 'iso-write-real');
      const lateFlag = path.join(dir, 'iso-write-late-finished');
      const timer = setInterval(() => {
        if (!taskDone && fs.existsSync(doneFlag)) {
          taskDone = true;
          update(state.sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_bg_iso_1',
            name: 'run_command',
            args: { CommandLine: 'make iso', toolSummary: 'Isolation check' },
            status: 'completed',
            kind: 'execute',
            title: 'make iso',
            rawOutput: { output: 'Command exited with code 0.\\n\\nISO_OK\\n', exit_code: 0 },
          });
        }
        if (!staleWritten && fs.existsSync(staleFlag)) {
          staleWritten = true;
          fs.appendFileSync(
            transcriptFile,
            JSON.stringify({
              step_index: 3,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: new Date().toISOString(),
              input_tokens: 9_999,
              cache_read_tokens: 0,
              output_tokens: 99,
              content: 'Waiting on iso.',
            }) + '\\n',
          );
        }
        if (!realWakeWritten && fs.existsSync(wakeFlag)) {
          realWakeWritten = true;
          fs.appendFileSync(
            transcriptFile,
            JSON.stringify({
              step_index: 4,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: new Date().toISOString(),
              content: '<SYSTEM_MESSAGE>\\n[Message] sender=conv-iso/task-1 content=Task id "conv-iso/task-1" finished with result: Command exited with code 0.\\n</SYSTEM_MESSAGE>',
            }) + '\\n' +
            JSON.stringify({
              step_index: 5,
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: new Date().toISOString(),
              input_tokens: 500,
              cache_read_tokens: 100,
              output_tokens: 50,
              thinking_tokens: 10,
              content: 'WAKEUP_ISOLATED_OK',
            }) + '\\n',
          );
          update(state.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'WAKEUP_ISOLATED_OK' },
          });
          update(state.sessionId, { sessionUpdate: 'usage_update', used: 660, size: 1048576 });
        }
        if (!lateTaskFinishedWritten && fs.existsSync(lateFlag)) {
          lateTaskFinishedWritten = true;
          clearInterval(timer);
          fs.appendFileSync(
            transcriptFile,
            JSON.stringify({
              step_index: 6,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: new Date().toISOString(),
              content: '<SYSTEM_MESSAGE>\\n[Message] sender=conv-iso/task-1 content=Task id "conv-iso/task-1" finished with result: Command exited with code 0.\\n</SYSTEM_MESSAGE>',
            }) + '\\n',
          );
        }
      }, 25);
      return;
    }

    if (mode === 'bg-wakeup-steer-or-interrupt') {
      const subId = 'b35faf6b-89a0-4885-bee2-7bcbd8521779';
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      if (state.turns === 1) {
        update(state.sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_sub_steer_1',
          name: 'invoke_subagent',
          args: { Role: 'Steer Helper', TypeName: 'research' },
          status: 'in_progress',
          kind: 'other',
          title: 'invoke_subagent',
        });
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_sub_steer_1',
          name: 'invoke_subagent',
          args: { Role: 'Steer Helper', TypeName: 'research' },
          status: 'completed',
          kind: 'other',
          title: 'invoke_subagent',
          rawOutput: { output: '{"conversationId":"' + subId + '"}' },
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Waiting on helper.' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        const wakeFlag = path.join(dir, 'trigger-wakeup');
        const timer = setInterval(() => {
          if (!fs.existsSync(wakeFlag)) return;
          clearInterval(timer);
          fs.appendFileSync(
            path.join(parentLogs, 'transcript_full.jsonl'),
            JSON.stringify({
              step_index: 5,
              type: 'SYSTEM_MESSAGE',
              status: 'DONE',
              created_at: new Date().toISOString(),
              content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:38:00Z sender=' + subId + ' priority=MESSAGE_PRIORITY_HIGH content=READY\\n</SYSTEM_MESSAGE>',
            }) + '\\n',
          );
        }, 25);
        return;
      }
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'STEERED_INTO_WAKEUP' },
      });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (mode === 'bg-settle-boundary-wakeup') {
      const subId = 'c46faf6b-89a0-4885-bee2-7bcbd8521780';
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      const transcriptFile = path.join(parentLogs, 'transcript_full.jsonl');
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sub_boundary_1',
        name: 'invoke_subagent',
        args: { Role: 'Boundary Auditor', TypeName: 'research' },
        status: 'in_progress',
        kind: 'other',
        title: 'invoke_subagent',
      });
      update(state.sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call_sub_boundary_1',
        name: 'invoke_subagent',
        args: { Role: 'Boundary Auditor', TypeName: 'research' },
        status: 'completed',
        kind: 'other',
        title: 'invoke_subagent',
        rawOutput: { output: '{"conversationId":"' + subId + '"}' },
      });
      update(state.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Waiting on boundary auditor.' },
      });
      // Both Turn 1's PLANNER_RESPONSE (step 3) and the subagent's completion SYSTEM_MESSAGE (step 4)
      // land on disk right before settleTurnIfDrained runs its final transcript poll.
      fs.appendFileSync(
        transcriptFile,
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: 'Waiting on boundary auditor.',
        }) + '\\n' +
        JSON.stringify({
          step_index: 4,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:39:00Z sender=' + subId + ' priority=MESSAGE_PRIORITY_HIGH content=BOUNDARY_PASS\\n</SYSTEM_MESSAGE>',
        }) + '\\n',
      );
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
      const replyFlag = path.join(dir, 'boundary-reply');
      const timer = setInterval(() => {
        if (!fs.existsSync(replyFlag)) return;
        clearInterval(timer);
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'BOUNDARY_WAKEUP_OK' },
        });
        update(state.sessionId, { sessionUpdate: 'usage_update', used: 4200, size: 1048576 });
      }, 25);
      return;
    }

    if (mode === 'bg-subagent-msg-before-tool-update') {
      const subId = 'd91b7c42-4e21-4a77-8a11-9a8d2c6f1023';
      const parentLogs = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'native-conversation', '.system_generated', 'logs');
      fs.mkdirSync(parentLogs, { recursive: true });
      const transcriptFile = path.join(parentLogs, 'transcript_full.jsonl');
      update(state.sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_sub_order_1',
        name: 'invoke_subagent',
        args: { Role: 'Order Auditor', TypeName: 'research' },
        status: 'in_progress',
        kind: 'other',
        title: 'invoke_subagent',
      });
      // Write the subagent completion to the parent transcript BEFORE delivering the
      // ACP tool_call_update that reveals subId, giving the background poller time
      // to read the transcript first.
      fs.appendFileSync(
        transcriptFile,
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: 'Waiting on order auditor.',
        }) + '\\n' +
        JSON.stringify({
          step_index: 4,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: new Date().toISOString(),
          content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-21T04:40:00Z sender=' + subId + ' priority=MESSAGE_PRIORITY_HIGH content=ORDER_PASS\\n</SYSTEM_MESSAGE>',
        }) + '\\n',
      );
      setTimeout(() => {
        update(state.sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_sub_order_1',
          name: 'invoke_subagent',
          args: { Role: 'Order Auditor', TypeName: 'research' },
          status: 'completed',
          kind: 'other',
          title: 'invoke_subagent',
          rawOutput: { output: '{"conversationId":"' + subId + '"}' },
        });
        update(state.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Waiting on order auditor.' },
        });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
        const replyFlag = path.join(dir, 'order-reply');
        const timer = setInterval(() => {
          if (!fs.existsSync(replyFlag)) return;
          clearInterval(timer);
          update(state.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ORDER_WAKEUP_OK' },
          });
          update(state.sessionId, { sessionUpdate: 'usage_update', used: 4200, size: 1048576 });
        }, 25);
      }, 150);
      return;
    }

    update(state.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } });
    update(state.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n' } });
    const usage =
      state.turns === 1
        ? { inputTokens: 13713, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 13714 }
        : { inputTokens: 2127, outputTokens: 2, cachedReadTokens: 11585, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 13714 };
    update(state.sessionId, { sessionUpdate: 'usage_update', used: 13714, size: 1048576 });
    send({ id: msg.id, result: { stopReason: 'end_turn', usage } });
    if (mode === 'die-after-first' && !state.resumed) {
      // Exit right after completing the first turn to simulate an idle crash.
      process.exit(0);
    }
  }
});
`,
    { mode: 0o755 },
  );
  return { dir, binaryPath, cleanup: () => NodeFSP.rm(dir, { recursive: true, force: true }) };
}

function waitForMarkerFile(dir: string, fileName: string): Effect.Effect<string> {
  const filePath = NodePath.join(dir, fileName);
  return Effect.callback<string>((resume) => {
    let settled = false;
    let watcher: NodeFS.FSWatcher | undefined;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      watcher?.close();
      resume(Effect.succeed(value));
    };
    const check = () => {
      void NodeFSP.readFile(filePath, "utf8")
        .then((content) => finish(content))
        .catch(() => undefined);
    };
    try {
      watcher = NodeFS.watch(dir, (_eventType, changedName) => {
        if (!changedName || String(changedName) === fileName) {
          check();
        }
      });
    } catch {
      // Fallback: initial check still runs immediately.
    }
    check();
    return Effect.sync(() => {
      settled = true;
      watcher?.close();
    });
  }).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed("") }));
}

function waitForPidExit(pid: number): Effect.Effect<boolean> {
  return Effect.callback<boolean>((resume) => {
    let cancelled = false;
    const check = () => {
      if (cancelled) return;
      try {
        process.kill(pid, 0);
      } catch {
        resume(Effect.succeed(true));
        return;
      }
      setImmediate(check);
    };
    check();
    return Effect.sync(() => {
      cancelled = true;
    });
  }).pipe(Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.succeed(false) }));
}

function program(
  binaryPath: string,
  cwd: string,
  attachmentsDir?: string,
  options?: {
    readonly authRetryDelayMs?: (attempt: number) => number;
    readonly maxAuthRetryAttempts?: number;
    readonly liveOutputPollIntervalMs?: number;
    readonly reactiveSettleAfterPlannerEndMs?: number;
    readonly onPollComplete?: () => void;
  },
) {
  return makeAntigravityAdapter({
    instanceId,
    binaryPath,
    cwd,
    // AGY's own files live under the home directory; keep the fake's in the fixture.
    environment: { ...process.env, HOME: cwd, USERPROFILE: cwd },
    ...(attachmentsDir !== undefined ? { attachmentsDir } : {}),
    ...(options?.authRetryDelayMs !== undefined
      ? { authRetryDelayMs: options.authRetryDelayMs }
      : {}),
    ...(options?.maxAuthRetryAttempts !== undefined
      ? { maxAuthRetryAttempts: options.maxAuthRetryAttempts }
      : {}),
    ...(options?.liveOutputPollIntervalMs !== undefined
      ? { liveOutputPollIntervalMs: options.liveOutputPollIntervalMs }
      : {}),
    ...(options?.reactiveSettleAfterPlannerEndMs !== undefined
      ? { reactiveSettleAfterPlannerEndMs: options.reactiveSettleAfterPlannerEndMs }
      : {}),
    ...(options?.onPollComplete !== undefined ? { onPollComplete: options.onPollComplete } : {}),
  });
}

const setup = Effect.fn("AntigravityTest.setup")(function* (
  mode = "success",
  attachmentsDir?: string,
  options?: {
    readonly authRetryDelayMs?: (attempt: number) => number;
    readonly maxAuthRetryAttempts?: number;
    readonly liveOutputPollIntervalMs?: number;
    readonly reactiveSettleAfterPlannerEndMs?: number;
    readonly onPollComplete?: () => void;
  },
) {
  const f = yield* Effect.acquireRelease(
    Effect.promise(() => fixture(mode)),
    (f) => Effect.promise(f.cleanup),
  );
  const adapter = yield* program(f.binaryPath, f.dir, attachmentsDir ?? f.dir, options);
  return { ...f, adapter };
});

const observe = Effect.fn("AntigravityTest.observe")(function* (
  adapter: Effect.Success<ReturnType<typeof program>>,
) {
  const events: ProviderRuntimeEvent[] = [];
  const first = yield* Deferred.make<void>();
  const second = yield* Deferred.make<void>();
  const third = yield* Deferred.make<void>();
  const secondTurnStarted = yield* Deferred.make<TurnId | undefined>();
  const delivered = yield* Deferred.make<void>();
  const toolStarted = yield* Deferred.make<void>();
  const taskStarted = yield* Deferred.make<RuntimeTaskId>();
  const taskProgress = yield* Deferred.make<void>();
  const taskProgressSecond = yield* Deferred.make<void>();
  const taskProgressThird = yield* Deferred.make<void>();
  const taskCompleted = yield* Deferred.make<RuntimeTaskId>();
  const taskCompletedSecond = yield* Deferred.make<RuntimeTaskId>();
  const permissionOpened = yield* Deferred.make<ApprovalRequestId>();
  const userInputRequested = yield* Deferred.make<ApprovalRequestId>();
  const retrying = yield* Deferred.make<void>();
  let starts = 0;
  let completions = 0;
  let taskProgressCount = 0;
  let taskCompletedCount = 0;
  yield* adapter.streamEvents.pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        const decoded = decode(event);
        events.push(decoded);
        if (decoded.type === "turn.started") {
          starts += 1;
          if (starts === 2) yield* Deferred.succeed(secondTurnStarted, decoded.turnId);
        }
        if (decoded.type === "message.delivered") yield* Deferred.succeed(delivered, undefined);
        if (decoded.type === "item.updated" && decoded.payload.itemType === "command_execution") {
          yield* Deferred.succeed(toolStarted, undefined);
        }
        if (decoded.type === "task.started") {
          yield* Deferred.succeed(taskStarted, decoded.payload.taskId);
        }
        if (decoded.type === "task.progress") {
          taskProgressCount += 1;
          if (taskProgressCount === 1) yield* Deferred.succeed(taskProgress, undefined);
          else if (taskProgressCount === 2) yield* Deferred.succeed(taskProgressSecond, undefined);
          else if (taskProgressCount === 3) yield* Deferred.succeed(taskProgressThird, undefined);
        }
        if (decoded.type === "task.completed") {
          taskCompletedCount += 1;
          if (taskCompletedCount === 1) {
            yield* Deferred.succeed(taskCompleted, decoded.payload.taskId);
          } else if (taskCompletedCount === 2) {
            yield* Deferred.succeed(taskCompletedSecond, decoded.payload.taskId);
          }
        }
        if (decoded.type === "request.opened" && decoded.requestId) {
          yield* Deferred.succeed(permissionOpened, ApprovalRequestId.make(decoded.requestId));
        }
        if (decoded.type === "user-input.requested" && decoded.requestId) {
          yield* Deferred.succeed(userInputRequested, ApprovalRequestId.make(decoded.requestId));
        }
        if (
          decoded.type === "session.state.changed" &&
          decoded.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX)
        ) {
          yield* Deferred.succeed(retrying, undefined);
        }
        if (decoded.type === "turn.completed") {
          completions += 1;
          if (completions === 1) yield* Deferred.succeed(first, undefined);
          else if (completions === 2) yield* Deferred.succeed(second, undefined);
          else if (completions === 3) yield* Deferred.succeed(third, undefined);
        }
      }),
    ),
    Effect.forkScoped,
  );
  return {
    events,
    first,
    second,
    third,
    secondTurnStarted,
    delivered,
    toolStarted,
    taskStarted,
    taskProgress,
    taskProgressSecond,
    taskProgressThird,
    taskCompleted,
    taskCompletedSecond,
    permissionOpened,
    userInputRequested,
    retrying,
  };
});

async function readJsonLines<T>(dir: string, name: string): Promise<Array<T>> {
  const raw = await NodeFSP.readFile(NodePath.join(dir, name), "utf8");
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

const readRpcLog = (dir: string) =>
  readJsonLines<{ method: string; params?: unknown; launch: number }>(dir, "rpc.jsonl");

/** Every `agy` process the adapter started, oldest first. */
const readLaunches = (dir: string) =>
  readJsonLines<{ skipsPermissions: boolean; cwd: string; exitsBefore: number }>(
    dir,
    "launches.jsonl",
  );

/** Everything an adapter says, with a way to wait for one particular event. */
const follow = Effect.fn("AntigravityTest.follow")(function* (adapter: {
  readonly streamEvents: Stream.Stream<ProviderRuntimeEvent>;
}) {
  const events: ProviderRuntimeEvent[] = [];
  const waiting = new Set<{
    readonly seen: (event: ProviderRuntimeEvent) => boolean;
    readonly done: Deferred.Deferred<void>;
  }>();
  yield* adapter.streamEvents.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        events.push(event);
        for (const wait of waiting) {
          if (wait.seen(event)) Deferred.doneUnsafe(wait.done, Effect.void);
        }
      }),
    ),
    Effect.forkScoped,
  );
  return {
    events,
    until: (seen: (event: ProviderRuntimeEvent) => boolean) =>
      Effect.gen(function* () {
        const wait = { seen, done: yield* Deferred.make<void>() };
        waiting.add(wait);
        if (!events.some(seen)) yield* Deferred.await(wait.done);
        waiting.delete(wait);
      }),
  };
});

describe("Antigravity live command output", () => {
  it.live("shows a running command's output on its own row until the command ends", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("command");
      const events: ProviderRuntimeEvent[] = [];
      const live = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      yield* adapter.streamEvents.pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const decoded = decode(event);
            events.push(decoded);
            if (
              decoded.type === "item.updated" &&
              (decoded.payload.data as { live?: unknown } | undefined)?.live === true
            ) {
              yield* Deferred.succeed(live, undefined);
            }
            if (decoded.type === "turn.completed") yield* Deferred.succeed(done, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, input: "build it", messageId: MessageId.make("m") });
      yield* Deferred.await(live);
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "release"), ""));
      yield* Deferred.await(done);

      const rows = events.filter(
        (event) => event.type === "item.updated" || event.type === "item.completed",
      );
      const [started, ...rest] = rows;
      const liveRows = rest.filter((event) => event.type === "item.updated");
      const completedIndex = rows.findIndex((event) => event.type === "item.completed");
      expect(started?.payload).toMatchObject({
        itemType: "command_execution",
        title: "Run command",
        status: "inProgress",
        data: { command: "make build" },
      });
      expect(liveRows.length).toBeGreaterThan(0);
      for (const row of liveRows) {
        expect(row.eventId).toBe(started?.eventId);
        expect(row.createdAt).toBe(started?.createdAt);
        expect(row.payload).toMatchObject({
          status: "inProgress",
          detail: "linking",
          data: { command: "make build", live: true, output: "compiling\n 80%\nlinking" },
        });
      }
      expect(completedIndex).toBe(rows.length - 1);
      expect(rows[completedIndex]?.payload).toMatchObject({
        status: "completed",
        detail: "compiling\nlinking\ndone",
      });
      expect(rows[completedIndex]?.eventId).not.toBe(started?.eventId);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Antigravity thinking", () => {
  it.live(
    "publishes native ACP agent_thought_chunk updates as folded reasoning rows before text",
    () =>
      Effect.gen(function* () {
        const { adapter } = yield* setup("stream-thoughts");
        const { events, first } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({ threadId, input: "think", messageId: MessageId.make("t1") });
        yield* Deferred.await(first);

        const thoughts = events.filter(
          (event) => event.type === "item.updated" && event.payload.itemType === "reasoning",
        );
        expect(thoughts.map((event) => event.payload)).toEqual([
          {
            itemType: "reasoning",
            status: "inProgress",
            detail: "First streamed thought",
            folded: true,
          },
        ]);
        const thoughtIndex = events.findIndex(
          (event) => event.type === "item.updated" && event.payload.itemType === "reasoning",
        );
        const deltaIndex = events.findIndex((event) => event.type === "content.delta");
        expect(thoughtIndex).toBeLessThan(deltaIndex);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "falls back to transcript thoughts once per step when ACP omits agent_thought_chunk",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("thoughts");
        const { events, first, second } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({ threadId, input: "one", messageId: MessageId.make("one") });
        yield* Deferred.await(first);
        yield* adapter.sendTurn({ threadId, input: "two", messageId: MessageId.make("two") });
        yield* Deferred.await(second);

        const thoughts = events.filter(
          (event) => event.type === "item.updated" && event.payload.itemType === "reasoning",
        );
        expect(thoughts.map((event) => event.payload)).toEqual([
          { itemType: "reasoning", status: "inProgress", detail: "thought 0", folded: true },
          { itemType: "reasoning", status: "inProgress", detail: "thought 1", folded: true },
        ]);
        expect(thoughts.map((event) => event.createdAt)).toEqual([
          "2026-01-02T10:00:00.000Z",
          "2026-01-02T10:00:01.000Z",
        ]);
        const order = events.flatMap((event) =>
          event.type === "turn.completed"
            ? ["completed"]
            : event.type === "item.updated" && event.payload.itemType === "reasoning"
              ? ["thought"]
              : [],
        );
        expect(order).toEqual(["thought", "completed", "thought", "completed"]);
        const log = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(log.trim().split("\n")).toHaveLength(1);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Antigravity ACP adapter lifecycle", () => {
  it.live("declares native live steering, in-session model switching, and taskStop", () =>
    Effect.gen(function* () {
      const { adapter } = yield* setup();
      expect(adapter.capabilities.liveSteering).toBe("native");
      expect(adapter.capabilities.sessionModelSwitch).toBe("in-session");
      expect(adapter.capabilities.taskStop).toBe(true);
      expect(adapter.capabilities.messageDeliveryReceipts).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "steers a running turn natively on the same process without restarting or settling early",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("steer");
        const { events, first, toolStarted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const startedTurn = yield* adapter.sendTurn({
          threadId,
          input: "run first command",
          messageId: MessageId.make("m-1"),
        });
        yield* Deferred.await(toolStarted);

        const steered = yield* adapter.sendTurn({
          threadId,
          input: "actually reply STEERED_OK",
          messageId: MessageId.make("m-2"),
          liveSteerTarget: {
            providerInstanceId: instanceId,
            activeTurnId: startedTurn.turnId,
          },
        });
        expect(steered.turnId).toBe(startedTurn.turnId);
        yield* Deferred.await(first);

        // Single ACP process across both prompts, zero restarts.
        const spawns = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(spawns.trim().split("\n")).toHaveLength(1);

        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
        expect(events.filter((e) => e.type === "message.delivered")).toHaveLength(2);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("STEERED_OK");
        const completed = events.filter((e) => e.type === "turn.completed");
        expect(completed).toHaveLength(1);
        expect(completed[0]?.payload).toMatchObject({
          state: "completed",
          turnUsage: {
            inputTokens: 2_200,
            cachedInputTokens: 800,
            outputTokens: 50,
          },
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  describe("follow-ups in a shared conversation", () => {
    const chatA = ThreadId.make("chat-a");
    const chatB = ThreadId.make("chat-b");

    /** Two chats in one shared conversation over a fake agy that says what the test scripts. */
    const sharedChats = Effect.fn("AntigravityTest.sharedChats")(function* () {
      const { adapter, dir } = yield* setup("scripted");
      const shared = yield* makeSharedConversation(adapter, instanceId, dir, Effect.succeed(true));
      const agy = yield* follow(adapter);
      const chats = yield* follow(shared);
      for (const chat of [chatA, chatB]) {
        yield* shared.startSession({ threadId: chat, cwd: dir, runtimeMode: "full-access" });
      }
      const a = yield* shared.sendTurn({ threadId: chatA, input: "List the open tasks" });
      const requests = { [chatA]: a.turnId };
      const frame = (chat: ThreadId, type: string, text: string) =>
        `{"chatId":"${chat}","requestId":"${requests[chat]}","type":"${type}","text":"${text}"}`;
      return {
        shared,
        requests,
        frame,
        /** Has agy write text, or end one of its prompts, in this order. */
        scriptAgy: (...steps: ReadonlyArray<{ text: string } | { end: number }>) =>
          Effect.promise(() =>
            NodeFSP.appendFile(
              NodePath.join(dir, "script.jsonl"),
              steps.map((step) => `${JSON.stringify(step)}\n`).join(""),
            ),
          ),
        /** Waits until Solla has read this much of what agy wrote. */
        heard: (text: string) =>
          agy.until((event) => event.type === "content.delta" && event.payload.delta === text),
        followUp: () =>
          shared.sendTurn({
            threadId: chatA,
            input: "Only the ones due today",
            liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: a.turnId },
          }),
        shown: (chat: ThreadId) =>
          chats.events.flatMap((event) =>
            event.threadId === chat && event.type === "content.delta" ? [event.payload.delta] : [],
          ),
        untilShown: (chat: ThreadId, text: string) =>
          chats.until(
            (event) =>
              event.threadId === chat &&
              event.type === "content.delta" &&
              event.payload.delta === text,
          ),
        untilFinished: (chat: ThreadId) =>
          chats.until((event) => event.threadId === chat && event.type === "turn.completed"),
        finished: (chat: ThreadId) =>
          chats.events.some((event) => event.threadId === chat && event.type === "turn.completed"),
        agyFinished: agy.until((event) => event.type === "turn.completed"),
        prompts: Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "rpc.jsonl"), "utf8"),
        ).pipe(Effect.map((log) => log.split('"method":"session/prompt"').length - 1)),
      };
    });

    it.live("an answer without a tool call closes the request, once", () =>
      Effect.gen(function* () {
        const h = yield* sharedChats();
        yield* h.scriptAgy({ text: h.frame(chatA, "update", "Reading the list") });
        yield* h.untilShown(chatA, "Reading the list");
        yield* h.followUp();
        yield* h.scriptAgy(
          { end: 1 },
          { text: h.frame(chatA, "final", "Two are due today") },
          { end: 2 },
        );
        yield* h.untilFinished(chatA);

        expect(h.shown(chatA)).toEqual(["Reading the list", "Two are due today"]);
        expect(yield* h.prompts).toBe(2);
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("an answer the first prompt still writes is not the follow-up's", () =>
      Effect.gen(function* () {
        const h = yield* sharedChats();
        yield* h.scriptAgy({ text: h.frame(chatA, "update", "Reading the list") });
        yield* h.untilShown(chatA, "Reading the list");
        yield* h.followUp();
        yield* h.scriptAgy({ text: h.frame(chatA, "final", "Nine are open") });
        yield* h.untilShown(chatA, "Nine are open");
        expect(h.finished(chatA)).toBe(false);

        yield* h.scriptAgy({ end: 1 }, { text: h.frame(chatA, "final", "Two are due today") });
        yield* h.untilFinished(chatA);
        expect(h.shown(chatA)).toEqual(["Reading the list", "Nine are open", "Two are due today"]);
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.live("an answer closes the request in a turn agy started by itself", () =>
      Effect.gen(function* () {
        const h = yield* sharedChats();
        // A running build keeps the request open, so Solla sends nothing when the prompt ends.
        publishSharedThreadObservation(chatA, {
          kind: "process.started",
          processId: "build",
          label: "Build",
        });
        yield* h.scriptAgy({ text: h.frame(chatA, "waiting", "The build is running") }, { end: 1 });
        yield* h.agyFinished;
        const wokeUp = h.frame(chatA, "working", "The build is done");
        yield* h.scriptAgy({ text: wokeUp });
        yield* h.heard(wokeUp);
        yield* h.followUp();
        yield* h.scriptAgy({ text: h.frame(chatA, "final", "Two are due today") });
        yield* h.untilFinished(chatA);

        expect(h.shown(chatA)).toEqual(["The build is running", "Two are due today"]);
        expect(yield* h.prompts).toBe(2);
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    for (const [when, steps] of [
      ["before", (rest: string) => [{ text: rest }, { end: 1 }]],
      ["after", (rest: string) => [{ end: 1 }, { text: rest }]],
    ] as const) {
      it.live(
        `another chat's half-written answer survives, finished ${when} the first prompt`,
        () =>
          Effect.gen(function* () {
            const h = yield* sharedChats();
            const b = yield* h.shared.sendTurn({ threadId: chatB, input: "Name the release" });
            h.requests[chatB] = b.turnId;
            const answer = h.frame(chatB, "final", "It is called Harbor");
            yield* h.scriptAgy({ text: answer.slice(0, -12) });
            yield* h.heard(answer.slice(0, -12));
            yield* h.followUp();
            yield* h.scriptAgy(...steps(answer.slice(-12)));
            yield* h.untilFinished(chatB);

            expect(h.shown(chatB)).toEqual(["It is called Harbor"]);
            expect(yield* h.prompts).toBe(3);
          }).pipe(Effect.provide(NodeServices.layer)),
      );
    }
  });

  it.live("fails closed when liveSteerTarget no longer matches the active turn", () =>
    Effect.gen(function* () {
      const { adapter } = yield* setup();
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      const result = yield* adapter
        .sendTurn({
          threadId,
          input: "late steer",
          messageId: MessageId.make("m-late"),
          liveSteerTarget: {
            providerInstanceId: instanceId,
            activeTurnId: TurnId.make("stale-turn"),
          },
        })
        .pipe(Effect.result);
      expect(result._tag).toBe("Failure");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "cancels a running turn via session/cancel and keeps the process warm for the next turn",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("cancel-warm");
        const { events, first, second, toolStarted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const turn = yield* adapter.sendTurn({
          threadId,
          input: "wait forever",
          messageId: MessageId.make("c-1"),
        });
        yield* Deferred.await(toolStarted);
        yield* adapter.interruptTurn(threadId, turn.turnId);
        yield* Deferred.await(first);

        yield* adapter.sendTurn({
          threadId,
          input: "next turn",
          messageId: MessageId.make("c-2"),
        });
        yield* Deferred.await(second);

        // One process across cancel + follow-up; session/cancel used instead of kill/respawn.
        const spawns = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(spawns.trim().split("\n")).toHaveLength(1);
        const rpcs = yield* Effect.promise(() => readRpcLog(dir));
        expect(rpcs.some((r) => r.method === "session/cancel")).toBe(true);
        expect(rpcs.some((r) => r.method === "session/resume")).toBe(false);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["interrupted", "completed"]);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("WARM_AFTER_CANCEL");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "reuses one persistent ACP process across turns, model/effort switches, and mode switches",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup();
        const { events, first, second, third } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const accepted = yield* adapter.sendTurn({
          threadId,
          input: "one",
          messageId: MessageId.make("one"),
          modelSelection: {
            instanceId,
            model: "gemini-flash",
            options: [{ id: "effort", value: "low" }],
          },
        });
        expect(accepted.resumeCursor).toEqual({ conversationId: "native-conversation" });
        yield* Deferred.await(first);

        // Switch effort in-session — no process restart!
        yield* adapter.sendTurn({
          threadId,
          input: "two",
          messageId: MessageId.make("two"),
          modelSelection: {
            instanceId,
            model: "gemini-flash",
            options: [{ id: "effort", value: "high" }],
          },
        });
        yield* Deferred.await(second);

        // Switch interaction mode to plan in-session — still no process restart!
        yield* adapter.sendTurn({
          threadId,
          input: "three",
          messageId: MessageId.make("three"),
          interactionMode: "plan",
        });
        yield* Deferred.await(third);

        const spawns = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(spawns.trim().split("\n")).toHaveLength(1);
        const args = yield* decodeArgs(spawns.trim());
        expect(args).toContain("acp");
        expect(args).toContain("--stdio");
        expect(args).toContain("--dangerously-skip-permissions");

        const rpcs = yield* Effect.promise(() => readRpcLog(dir));
        const configCalls = rpcs
          .filter((r) => r.method === "session/set_config_option")
          .map((r) => r.params);
        expect(configCalls).toContainEqual({
          sessionId: "native-conversation",
          configId: "model",
          value: "gemini-flash",
        });
        expect(configCalls).toContainEqual({
          sessionId: "native-conversation",
          configId: "thought_level",
          value: "low",
        });
        expect(configCalls).toContainEqual({
          sessionId: "native-conversation",
          configId: "thought_level",
          value: "high",
        });
        expect(configCalls).toContainEqual({
          sessionId: "native-conversation",
          configId: "mode",
          value: "plan",
        });

        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("OK\nOK\nOK\n");
        expect(events.filter((e) => e.type === "message.delivered")).toHaveLength(3);
        const completed = events.filter((e) => e.type === "turn.completed");
        expect(completed.map((e) => e.payload.state)).toEqual([
          "completed",
          "completed",
          "completed",
        ]);
        expect(completed[0]?.payload.turnUsage).toMatchObject({
          inputTokens: 13_713,
          cachedInputTokens: 0,
          outputTokens: 1,
        });
        expect(completed[1]?.payload.turnUsage).toMatchObject({
          inputTokens: 2_127,
          cachedInputTokens: 11_585,
          outputTokens: 2,
        });

        // Stopping the idle session sends session/close and closes stdin cleanly.
        yield* adapter.stopSession(threadId);
        const rpcsAfterStop = yield* Effect.promise(() => readRpcLog(dir));
        expect(rpcsAfterStop.some((r) => r.method === "session/close")).toBe(true);
        const exits = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "exits.log"), "utf8"),
        );
        expect(exits.trim()).toBe("eof");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("transparently respawns via session/resume if an idle persistent process dies", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("die-after-first");
      const { events, first, second } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, input: "one", messageId: MessageId.make("one") });
      yield* Deferred.await(first);
      yield* adapter.sendTurn({ threadId, input: "two", messageId: MessageId.make("two") });
      yield* Deferred.await(second);

      expect(events.filter((e) => e.type === "runtime.error")).toEqual([]);
      expect(events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state)).toEqual(
        ["completed", "completed"],
      );
      const spawns = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
      );
      expect(spawns.trim().split("\n")).toHaveLength(2);
      const rpcs = yield* Effect.promise(() => readRpcLog(dir));
      expect(
        rpcs.some(
          (r) =>
            r.method === "session/resume" &&
            (r.params as { sessionId?: string } | undefined)?.sessionId === "native-conversation",
        ),
      ).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "routes session/request_permission through respondToRequest in approval-required mode",
    () =>
      Effect.gen(function* () {
        const { adapter } = yield* setup("approval");
        const { events, first, permissionOpened } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "approval-required" });
        yield* adapter.sendTurn({ threadId, input: "run it", messageId: MessageId.make("p-1") });
        const requestId = yield* Deferred.await(permissionOpened);
        yield* adapter.respondToRequest(threadId, requestId, "accept");
        yield* Deferred.await(first);

        expect(events.some((e) => e.type === "request.opened")).toBe(true);
        expect(events.some((e) => e.type === "request.resolved")).toBe(true);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("APPROVED_DONE");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "advertises form elicitation and routes native ask_question elicitation/create through respondToUserInput",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("elicitation");
        const { events, first, userInputRequested } = yield* observe(adapter);
        // Full-access mode must still surface ask_question to the user.
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({ threadId, input: "ask me", messageId: MessageId.make("e-1") });
        const requestId = yield* Deferred.await(userInputRequested);

        const requested = events.find((e) => e.type === "user-input.requested");
        expect(requested?.type).toBe("user-input.requested");
        if (requested?.type === "user-input.requested") {
          expect(requested.payload.questions).toEqual([
            {
              id: "q1",
              header: "Question",
              question: "Pick a color",
              options: [
                { label: "Red", description: "Red" },
                { label: "Blue", description: "Blue" },
              ],
              multiSelect: false,
            },
            {
              id: "q2",
              header: "Question",
              question: "Pick tags",
              options: [
                { label: "Alpha", description: "Alpha" },
                { label: "Beta", description: "Beta" },
              ],
              multiSelect: true,
            },
          ]);
        }

        yield* adapter.respondToUserInput(threadId, requestId, {
          q1: "Blue",
          q2: ["Alpha", "Beta"],
        });
        yield* Deferred.await(first);

        expect(events.some((e) => e.type === "user-input.resolved")).toBe(true);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("ELICITATION_ANSWERED");

        const rpcs = yield* Effect.promise(() => readRpcLog(dir));
        const initRpc = rpcs.find((r) => r.method === "initialize");
        expect(initRpc?.params).toMatchObject({
          clientCapabilities: {
            elicitation: {
              form: {},
            },
          },
        });

        const replyRaw = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "elicitation-result.json"), "utf8"),
        );
        expect(yield* Schema.decodeUnknownEffect(Schema.UnknownFromJsonString)(replyRaw)).toEqual({
          action: "accept",
          content: {
            q1: "2",
            q2: ["1", "2"],
          },
        });

        const staleResult = yield* adapter
          .respondToUserInput(threadId, ApprovalRequestId.make("stale-req"), { q1: "Red" })
          .pipe(Effect.exit);
        expect(Exit.isFailure(staleResult)).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("passes native ACP image blocks for image attachments, including image-only turns", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup();
      const { first, second } = yield* observe(adapter);
      const imageA = NodePath.join(dir, "att-1.png");
      const imageB = NodePath.join(dir, "att-2.png");
      yield* Effect.promise(() =>
        Promise.all([
          NodeFSP.writeFile(imageA, Buffer.from([0x89, 0x50, 0x4e, 0x47])),
          NodeFSP.writeFile(imageB, Buffer.from([0x89, 0x50, 0x4e, 0x47])),
        ]),
      );
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "Fix this screenshot",
        attachments: [
          {
            type: "image",
            id: "att-1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
        ],
      });
      yield* Deferred.await(first);
      const firstBlocksRaw = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "prompt.json"), "utf8"),
      );
      const firstBlocks = yield* decodePromptBlocks(firstBlocksRaw);
      expect(firstBlocks[0]?.text).toContain("Fix this screenshot");
      expect(firstBlocks[1]).toEqual({
        type: "image",
        data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"),
        mimeType: "image/png",
      });

      yield* adapter.sendTurn({
        threadId,
        input: "",
        attachments: [
          {
            type: "image",
            id: "att-1",
            name: "shot1.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
          {
            type: "image",
            id: "att-2",
            name: "shot2.png",
            mimeType: "image/png",
            sizeBytes: 4,
          },
        ],
      });
      yield* Deferred.await(second);
      const secondBlocksRaw = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "prompt.json"), "utf8"),
      );
      const secondBlocks = yield* decodePromptBlocks(secondBlocksRaw);
      expect(secondBlocks.filter((b) => b.type === "image")).toHaveLength(2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("hands a Plan-mode plan over as a plan the person can implement", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("plan");
      const { events, first } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, input: "plan it", interactionMode: "plan" });
      yield* Deferred.await(first);
      const prompt = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "prompt.txt"), "utf8"),
      );
      expect(prompt).toContain("<proposed_plan>");
      expect(prompt).toContain("After about a minute without a visible update");
      expect(prompt).toContain("use an addressed update for that request only");
      const plans = events.flatMap((e) =>
        e.type === "turn.proposed.completed" ? [[e.itemId, e.payload.planMarkdown]] : [],
      );
      expect(plans).toEqual([["proposed-plan-0", "# Ship it\n\n- Step one"]]);
      expect(events.findIndex((e) => e.type === "turn.proposed.completed")).toBeLessThan(
        events.findIndex((e) => e.type === "turn.completed"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(["silent", "malformed", "error"])("settles %s output as failure", (mode) =>
    Effect.gen(function* () {
      const { adapter } = yield* setup(mode);
      const { events, first } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "approval-required" });
      yield* adapter.sendTurn({ threadId, input: "test" }).pipe(Effect.result);
      yield* Deferred.await(first);
      expect(events.find((e) => e.type === "turn.completed")?.payload).toMatchObject({
        state: "failed",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("ends hidden quota retries with a visible failure and releases the turn", () =>
    Effect.gen(function* () {
      const { adapter } = yield* setup("quota");
      const { events, first } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({ threadId, input: "test" });
      yield* Deferred.await(first);
      expect(events.find((e) => e.type === "turn.completed")?.payload).toMatchObject({
        state: "failed",
        errorMessage: expect.stringContaining("RESOURCE_EXHAUSTED (429)"),
      });
      expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
      expect(
        events.filter((e) => e.type === "runtime.error").map((e) => e.payload.message),
      ).toEqual([expect.stringContaining("RESOURCE_EXHAUSTED (429)")]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "drops native glog lines from stderr so process exits do not leak ACP handshake or quotaProject text into lastError",
    () =>
      Effect.gen(function* () {
        const { adapter } = yield* setup("glog-crash");
        const { events, first } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({ threadId, input: "test" }).pipe(Effect.result);
        yield* Deferred.await(first);
        const completed = events.find((e) => e.type === "turn.completed");
        expect(completed?.payload).toMatchObject({ state: "failed" });
        const errorMessage =
          completed?.type === "turn.completed" && completed.payload.state === "failed"
            ? (completed.payload.errorMessage ?? "")
            : "";
        expect(errorMessage).not.toContain("Antigravity ACP Server");
        expect(errorMessage).not.toContain("quotaProject");
        expect(errorMessage).not.toContain("work@example.com");
        expect(errorMessage).toContain("Antigravity exited 1");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "forces an unresponsive owned child to exit when session/cancel times out and emits one interruption",
    () =>
      Effect.gen(function* () {
        const { adapter } = yield* setup("hang");
        const { events, first, delivered } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const turn = yield* adapter.sendTurn({
          threadId,
          input: "wait",
          messageId: MessageId.make("wait"),
        });
        yield* Deferred.await(delivered);
        yield* adapter.interruptTurn(threadId, turn.turnId);
        yield* Deferred.await(first);
        yield* adapter.interruptTurn(threadId, turn.turnId);
        expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["interrupted"]);
      }).pipe(Effect.provide(NodeServices.layer)),
    15_000,
  );

  it.live(
    "releases the active slot and accepts a follow-up even when interruptTurn times out before child exit",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("hang");
        const { events, first, second, delivered } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const turn = yield* adapter.sendTurn({
          threadId,
          input: "wait",
          messageId: MessageId.make("wait"),
        });
        yield* Deferred.await(delivered);
        yield* adapter.interruptTurn(threadId, turn.turnId).pipe(Effect.timeoutOption("50 millis"));
        yield* Deferred.await(first);
        expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
        yield* adapter.sendTurn({
          threadId,
          input: "follow up",
          messageId: MessageId.make("follow-up"),
        });
        yield* Deferred.await(second);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["interrupted", "completed"]);
        const spawns = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(spawns.trim().split("\n")).toHaveLength(2);
        const rpcs = yield* Effect.promise(() => readRpcLog(dir));
        expect(rpcs.some((r) => r.method === "session/resume")).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
    15_000,
  );

  it.live(
    "sets ACP mode to auto without --dangerously-skip-permissions when runtimeMode is auto",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup();
        const { first } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "auto" });
        yield* adapter.sendTurn({
          threadId,
          input: "check status",
          messageId: MessageId.make("m1"),
        });
        yield* Deferred.await(first);

        const raw = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        const args = yield* decodeArgs(raw.trim().split("\n")[0] ?? "[]");
        expect(args.includes("--dangerously-skip-permissions")).toBe(false);
        const rpcs = yield* Effect.promise(() => readRpcLog(dir));
        expect(
          rpcs.some(
            (r) =>
              r.method === "session/set_config_option" &&
              (r.params as { configId?: string; value?: string } | undefined)?.configId ===
                "mode" &&
              (r.params as { configId?: string; value?: string } | undefined)?.value === "auto",
          ),
        ).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "surfaces a visible failure instead of silent completion when permissions block a command",
    () =>
      Effect.gen(function* () {
        const { adapter } = yield* setup("permission-denied");
        const { events, first } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "auto" });
        yield* adapter.sendTurn({ threadId, input: "resume", messageId: MessageId.make("m1") });
        yield* Deferred.await(first);

        expect(events.find((e) => e.type === "turn.completed")?.payload).toMatchObject({
          state: "failed",
          errorMessage: expect.stringContaining("permission check failed"),
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reports a missing executable and releases the active slot", () =>
    Effect.gen(function* () {
      const adapter = yield* program("/missing/solla/agy", NodeOS.tmpdir());
      const { events, first } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "approval-required" });
      const sent = yield* adapter.sendTurn({ threadId, input: "test" }).pipe(Effect.result);
      expect(sent._tag).toBe("Failure");
      yield* Deferred.await(first);
      expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
      expect(events.find((e) => e.type === "turn.completed")?.payload).toMatchObject({
        state: "failed",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Antigravity access mode and folder changes on an open chat", () => {
  const STOPPED_BY_CHANGE = "Stopped because this chat's access mode or folder changed.";
  const bothDirections = [
    { from: "approval-required", to: "full-access" },
    { from: "full-access", to: "approval-required" },
  ] as const;

  const setupChat = Effect.fn("AntigravityTest.setupChat")(function* (
    mode: string,
    options?: Parameters<typeof setup>[2],
  ) {
    const { adapter, dir } = yield* setup(mode, undefined, options);
    const chat = yield* follow(adapter);
    return {
      adapter,
      dir,
      events: chat.events,
      until: chat.until,
      send: (input: string) => adapter.sendTurn({ threadId, input }),
      finished: (turnId: TurnId) =>
        chat.until((event) => event.type === "turn.completed" && event.turnId === turnId),
      /** Waits for the turn to ask the person, then allows it. */
      allowWhenAsked: (turnId: TurnId) =>
        Effect.gen(function* () {
          const asks = (event: ProviderRuntimeEvent) =>
            event.type === "request.opened" && event.turnId === turnId;
          yield* chat.until(asks);
          const requestId = chat.events.find(asks)?.requestId;
          yield* adapter.respondToRequest(
            threadId,
            ApprovalRequestId.make(requestId ?? "missing"),
            "accept",
          );
        }),
      asked: (turnId: TurnId) =>
        chat.events.some((event) => event.type === "request.opened" && event.turnId === turnId),
      startedTurns: () =>
        chat.events.flatMap((event) => (event.type === "turn.started" ? [event.turnId] : [])),
      recorded: adapter.listSessions().pipe(Effect.map((sessions) => sessions[0])),
      launches: Effect.promise(() => readLaunches(dir)),
      rpcs: Effect.promise(() => readRpcLog(dir)),
    };
  });

  it.live("raising to Full access relaunches for the next turn and resumes the conversation", () =>
    Effect.gen(function* () {
      const chat = yield* setupChat("success");
      const opened = yield* chat.adapter.startSession({ threadId, runtimeMode: "auto" });
      yield* chat.finished((yield* chat.send("one")).turnId);

      const raised = yield* chat.adapter.startSession({ threadId, runtimeMode: "full-access" });
      expect(raised.runtimeMode).toBe("full-access");
      // Still the same session, not a replacement.
      expect(raised.createdAt).toBe(opened.createdAt);
      yield* chat.finished((yield* chat.send("two")).turnId);

      expect(yield* chat.launches).toMatchObject([
        { skipsPermissions: false, exitsBefore: 0 },
        // The first process was gone before the second one started.
        { skipsPermissions: true, exitsBefore: 1 },
      ]);
      const second = (yield* chat.rpcs).filter((rpc) => rpc.launch === 2);
      expect(second.find((rpc) => rpc.method === "session/resume")?.params).toMatchObject({
        sessionId: "native-conversation",
      });
      expect(second.some((rpc) => rpc.method === "session/new")).toBe(false);
      expect((yield* chat.recorded)?.runtimeMode).toBe("full-access");
      expect(chat.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(["auto", "approval-required"] as const)(
    "lowering from Full access to %s asks the person again from the next turn",
    (lowered) =>
      Effect.gen(function* () {
        const chat = yield* setupChat("approval");
        yield* chat.adapter.startSession({ threadId, runtimeMode: "full-access" });
        const first = yield* chat.send("one");
        yield* chat.finished(first.turnId);
        expect(chat.asked(first.turnId)).toBe(false);

        yield* chat.adapter.startSession({ threadId, runtimeMode: lowered });
        const second = yield* chat.send("two");
        yield* chat.allowWhenAsked(second.turnId);
        yield* chat.finished(second.turnId);

        expect(yield* chat.launches).toMatchObject([
          { skipsPermissions: true },
          { skipsPermissions: false, exitsBefore: 1 },
        ]);
        expect(
          (yield* chat.rpcs).find((rpc) => rpc.launch === 2 && rpc.method === "session/resume")
            ?.params,
        ).toMatchObject({ sessionId: "native-conversation" });
        expect((yield* chat.recorded)?.runtimeMode).toBe(lowered);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(bothDirections)(
    "a change from $from to $to during a turn a follow-up joined waits for the next turn",
    ({ from, to }) =>
      Effect.gen(function* () {
        const chat = yield* setupChat("access-change-mid-turn");
        yield* chat.adapter.startSession({ threadId, runtimeMode: from });
        const running = yield* chat.send("serve the site");
        yield* chat.until(
          (event) =>
            event.type === "item.updated" && event.payload.itemType === "command_execution",
        );

        const changed = yield* chat.adapter.startSession({ threadId, runtimeMode: to });
        expect(changed).toMatchObject({ runtimeMode: to, status: "running" });
        const joined = yield* chat.adapter.sendTurn({
          threadId,
          input: "and check it",
          liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: running.turnId },
        });
        expect(joined.turnId).toBe(running.turnId);
        // The running turn keeps the access it started with, follow-up included.
        if (from === "approval-required") yield* chat.allowWhenAsked(running.turnId);
        yield* chat.finished(running.turnId);
        expect(chat.asked(running.turnId)).toBe(from === "approval-required");
        expect(yield* chat.launches).toHaveLength(1);
        expect(
          (yield* chat.rpcs)
            .filter((rpc) => rpc.method === "session/set_config_option")
            .map((rpc) => rpc.params)
            .filter((params) => (params as { configId?: string }).configId === "mode"),
        ).toEqual(from === "full-access" ? [expect.objectContaining({ value: "auto" })] : []);

        // The command it left running had the old access, so it ends with the turn.
        yield* chat.until((event) => event.type === "task.completed");
        expect(chat.events.find((event) => event.type === "task.completed")?.payload).toMatchObject(
          { status: "stopped", summary: STOPPED_BY_CHANGE },
        );

        const next = yield* chat.send("again");
        if (to === "approval-required") yield* chat.allowWhenAsked(next.turnId);
        yield* chat.finished(next.turnId);
        expect(chat.asked(next.turnId)).toBe(to === "approval-required");
        expect(yield* chat.launches).toMatchObject([
          { skipsPermissions: from === "full-access" },
          { skipsPermissions: to === "full-access", exitsBefore: 1 },
        ]);
        // No turn started by itself in between.
        expect(chat.startedTurns()).toEqual([running.turnId, next.turnId]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each(bothDirections)(
    "a change from $from to $to while a background command runs ends the command and says why",
    ({ from, to }) =>
      Effect.gen(function* () {
        const chat = yield* setupChat("bg-command-wakeup");
        yield* chat.adapter.startSession({ threadId, runtimeMode: from });
        const first = yield* chat.send("test in the background");
        yield* chat.finished(first.turnId);
        expect((yield* chat.recorded)?.activeBackgroundTaskCount).toBe(1);

        yield* chat.adapter.startSession({ threadId, runtimeMode: to });
        yield* chat.until((event) => event.type === "task.completed");
        expect(chat.events.find((event) => event.type === "task.completed")?.payload).toMatchObject(
          { status: "stopped", summary: STOPPED_BY_CHANGE },
        );
        expect(yield* chat.recorded).toMatchObject({
          runtimeMode: to,
          activeBackgroundTaskCount: 0,
        });
        // The process is gone, so nothing is left to start a turn with the old access.
        expect(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(chat.dir, "exits.log"), "utf8"),
          ),
        ).toBe("eof\n");

        const second = yield* chat.send("go on");
        yield* chat.finished(second.turnId);
        expect(chat.startedTurns()).toEqual([first.turnId, second.turnId]);
        expect(yield* chat.launches).toMatchObject([
          { skipsPermissions: from === "full-access" },
          { skipsPermissions: to === "full-access" },
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("a change during a turn agy started by itself applies once that turn has finished", () =>
    Effect.gen(function* () {
      const chat = yield* setupChat("bg-command-wakeup");
      yield* chat.adapter.startSession({ threadId, runtimeMode: "full-access" });
      const first = yield* chat.send("test in the background");
      yield* chat.finished(first.turnId);
      const isWakeup = (event: ProviderRuntimeEvent) =>
        event.type === "turn.started" && event.turnId !== first.turnId;
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(chat.dir, "finish-bg"), ""));
      yield* chat.until(isWakeup);
      const wakeup = chat.events.find(isWakeup)?.turnId ?? TurnId.make("missing");

      yield* chat.adapter.startSession({ threadId, runtimeMode: "approval-required" });
      yield* chat.finished(wakeup);
      const completed = chat.events.find(
        (event) => event.type === "turn.completed" && event.turnId === wakeup,
      );
      expect(completed?.payload).toMatchObject({ state: "completed" });

      yield* chat.finished((yield* chat.send("go on")).turnId);
      expect(yield* chat.launches).toMatchObject([
        { skipsPermissions: true },
        { skipsPermissions: false, exitsBefore: 1 },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("a sign-in retry inside a running turn keeps the access that turn started with", () =>
    Effect.gen(function* () {
      const chat = yield* setupChat("auth-401-reactive-wakeup", {
        maxAuthRetryAttempts: 2,
        authRetryDelayMs: () => 10,
      });
      yield* chat.adapter.startSession({ threadId, runtimeMode: "approval-required" });
      const first = yield* chat.send("test in the background");
      yield* chat.finished(first.turnId);
      const isWakeup = (event: ProviderRuntimeEvent) =>
        event.type === "turn.started" && event.turnId !== first.turnId;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(chat.dir, "finish-reactive-401"), ""),
      );
      yield* chat.until(isWakeup);
      const wakeup = chat.events.find(isWakeup)?.turnId ?? TurnId.make("missing");

      yield* chat.adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* chat.finished(wakeup);
      expect(yield* chat.launches).toMatchObject([
        { skipsPermissions: false },
        { skipsPermissions: false },
      ]);

      yield* chat.finished((yield* chat.send("go on")).turnId);
      expect((yield* chat.launches).map((launch) => launch.skipsPermissions)).toEqual([
        false,
        false,
        true,
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the process when nothing changed, or changed back before the turn ended", () =>
    Effect.gen(function* () {
      const chat = yield* setupChat("scripted");
      const script = (...steps: ReadonlyArray<{ text: string } | { end: number }>) =>
        Effect.promise(() =>
          NodeFSP.appendFile(
            NodePath.join(chat.dir, "script.jsonl"),
            steps.map((step) => `${JSON.stringify(step)}\n`).join(""),
          ),
        );
      yield* chat.adapter.startSession({ threadId, runtimeMode: "auto" });
      const first = yield* chat.send("one");
      yield* chat.adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* chat.adapter.startSession({ threadId, runtimeMode: "auto" });
      yield* script({ text: "First." }, { end: 1 });
      yield* chat.finished(first.turnId);

      const before = yield* chat.recorded;
      yield* chat.adapter.startSession({ threadId, runtimeMode: "auto" });
      yield* chat.adapter.startSession({ threadId, runtimeMode: "auto", cwd: chat.dir });
      expect(yield* chat.recorded).toEqual(before);
      const second = yield* chat.send("two");
      yield* script({ text: "Second." }, { end: 2 });
      yield* chat.finished(second.turnId);

      expect(yield* chat.launches).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("a changed folder relaunches there and resumes the conversation", () =>
    Effect.gen(function* () {
      const chat = yield* setupChat("success");
      const folder = NodePath.join(chat.dir, "other-folder");
      yield* Effect.promise(() => NodeFSP.mkdir(folder));
      yield* chat.adapter.startSession({ threadId, runtimeMode: "auto" });
      yield* chat.finished((yield* chat.send("one")).turnId);

      const moved = yield* chat.adapter.startSession({
        threadId,
        runtimeMode: "auto",
        cwd: folder,
      });
      expect(moved.cwd).toBe(folder);
      yield* chat.finished((yield* chat.send("two")).turnId);

      const launches = yield* chat.launches;
      expect(launches).toHaveLength(2);
      expect(launches[1]?.cwd).toBe(yield* Effect.promise(() => NodeFSP.realpath(folder)));
      expect(
        (yield* chat.rpcs).find((rpc) => rpc.launch === 2 && rpc.method === "session/resume")
          ?.params,
      ).toMatchObject({ sessionId: "native-conversation", cwd: folder });
      expect(
        yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(chat.dir, "prompt.txt"), "utf8"),
        ),
      ).toContain(`working directory is "${folder}"`);

      // A request that names no folder leaves it alone.
      yield* chat.adapter.startSession({ threadId, runtimeMode: "auto" });
      expect((yield* chat.recorded)?.cwd).toBe(folder);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("Antigravity background tasks and reactive wakeups", () => {
  it.live(
    "tracks a background command across turn boundaries, completes it post-turn, and surfaces the reactive wakeup as a synthetic turn",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-command-wakeup");
        const { events, first, second, taskStarted, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "run tests in background",
          messageId: MessageId.make("bg-1"),
        });
        yield* Deferred.await(first);

        const startedTaskId = yield* Deferred.await(taskStarted);
        expect(startedTaskId).toBe(RuntimeTaskId.make("agy-task:call_bg_1"));
        expect(events.findIndex((e) => e.type === "task.started")).toBeLessThan(
          events.findIndex((e) => e.type === "turn.completed"),
        );
        expect(events.find((e) => e.type === "task.started")?.payload).toMatchObject({
          taskId: RuntimeTaskId.make("agy-task:call_bg_1"),
          taskType: "local_bash",
          description: "Run test suite",
        });
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(1);

        // Now let the background command finish after Turn 1 already ended.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "finish-bg"), ""));
        const completedTaskId = yield* Deferred.await(taskCompleted);
        expect(completedTaskId).toBe(RuntimeTaskId.make("agy-task:call_bg_1"));
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(0);

        // AGY's reactive wakeup should open and settle a synthetic Turn 2.
        yield* Deferred.await(second);
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "completed"]);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("Waiting for background tests.BG_WAKEUP_DONE");
        expect(
          events.some(
            (e) =>
              e.type === "item.completed" &&
              e.payload.itemType === "command_execution" &&
              e.payload.detail === "ALL GREEN",
          ),
        ).toBe(true);
        expect(
          events.some(
            (e) =>
              e.type === "item.updated" &&
              e.payload.itemType === "reasoning" &&
              e.payload.detail === "Tests passed cleanly",
          ),
        ).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "keeps a multi-step reactive wakeup in one synthetic turn across commentary, tool calls, and thinking pauses",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-reactive-multi-step");
        const { events, first, second, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "build in background",
          messageId: MessageId.make("multi-1"),
        });
        yield* Deferred.await(first);

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "finish-multi"), ""));
        yield* Deferred.await(taskCompleted);

        // Must stay in ONE single synthetic turn across both tool calls + 1.6s pause + final reply.
        yield* Deferred.await(second);
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
        const reactiveTurnId = events.filter((e) => e.type === "turn.started")[1]?.turnId;
        const completedTools = events.filter(
          (e) =>
            e.type === "item.completed" &&
            e.payload.itemType === "command_execution" &&
            e.turnId === reactiveTurnId,
        );
        expect(completedTools).toHaveLength(2);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toContain("MULTI_STEP_DONE");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "settles a tool-only reactive wakeup promptly when transcript_full.jsonl records a final PLANNER_RESPONSE with no tool calls",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-reactive-silent-planner-end");
        const { events, first, second, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "check in background",
          messageId: MessageId.make("silent-1"),
        });
        yield* Deferred.await(first);

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "finish-silent"), ""));
        yield* Deferred.await(taskCompleted);

        yield* Deferred.await(second);
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        const completions = events.filter((e) => e.type === "turn.completed");
        expect(completions.map((e) => e.payload.state)).toEqual(["completed", "completed"]);
        expect(completions[1]?.payload.turnUsage).toEqual({
          inputTokens: 3_500,
          cachedInputTokens: 96_500,
          cacheWriteTokens: 0,
          outputTokens: 650,
          reasoningTokens: 200,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "latches transcript planner_end across parallel tool calls, old created_at timestamps, and trailing usage_update",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-reactive-planner-end-edge-cases");
        const { events, first, second, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "run edge check",
          messageId: MessageId.make("edge-1"),
        });
        yield* Deferred.await(first);

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "finish-edge"), ""));
        yield* Deferred.await(taskCompleted);

        yield* Deferred.await(second);
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
        const reactiveTurnId = events.filter((e) => e.type === "turn.started")[1]?.turnId;
        const completedTools = events.filter(
          (e) =>
            e.type === "item.completed" &&
            e.payload.itemType === "command_execution" &&
            e.turnId === reactiveTurnId,
        );
        expect(completedTools).toHaveLength(2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "completes a prior-turn backgrounded tool during an active reactive turn without stalling settle",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-reactive-prior-tool-completes-mid-turn");
        const { events, first, second } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "run two tasks",
          messageId: MessageId.make("prior-1"),
        });
        yield* Deferred.await(first);
        const turn1Id = events.find((e) => e.type === "turn.started")?.turnId;

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "finish-both"), ""));
        yield* Deferred.await(second);

        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
        const completedBgB = events.find(
          (e) =>
            e.type === "item.completed" &&
            e.payload.itemType === "command_execution" &&
            e.payload.detail === "TASK_B_OK",
        );
        expect(completedBgB?.turnId).toBe(turn1Id);
        expect(
          events
            .filter((e) => e.type === "task.completed")
            .map((e) => e.payload.taskId)
            .toSorted(),
        ).toEqual([
          RuntimeTaskId.make("agy-task:call_bg_a"),
          RuntimeTaskId.make("agy-task:call_bg_b"),
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "settles a reactive wakeup with a pre-polled planner_end and immediate-backgrounded schedule tool",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-reactive-prepolled-and-immediate-bg");
        const { events, first, second } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "run pre check",
          messageId: MessageId.make("pre-1"),
        });
        yield* Deferred.await(first);

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "finish-pre"), ""));
        yield* Deferred.await(second);

        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "completed"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "tracks schedule monitors and cancels them via stopTask while keeping the ACP process warm",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-schedule-stop");
        const { events, first, second, taskStarted, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "arm a 60s timer",
          messageId: MessageId.make("sched-1"),
        });
        yield* Deferred.await(first);

        const startedTaskId = yield* Deferred.await(taskStarted);
        expect(events.find((e) => e.type === "task.started")?.payload).toMatchObject({
          taskId: startedTaskId,
          taskType: "local_monitor",
          description: "Timer (60s): Check build status",
        });
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(1);

        yield* adapter.stopTask!(threadId, startedTaskId);
        yield* Deferred.await(taskCompleted);
        expect(events.find((e) => e.type === "task.completed")?.payload).toMatchObject({
          taskId: startedTaskId,
          status: "stopped",
        });
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(0);
        expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);

        // Process stayed warm for Turn 2 (1 spawn total).
        yield* adapter.sendTurn({
          threadId,
          input: "still warm?",
          messageId: MessageId.make("sched-2"),
        });
        yield* Deferred.await(second);
        const spawns = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(spawns.trim().split("\n")).toHaveLength(1);
        const rpcs = yield* Effect.promise(() => readRpcLog(dir));
        expect(rpcs.some((r) => r.method === "session/cancel")).toBe(true);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toContain("WARM_AFTER_TASK_STOP");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("tracks subagent lifecycle and live tool/token progress from transcripts", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("bg-subagent");
      const { events, first, taskStarted, taskProgress, taskCompleted } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "delegate research",
        messageId: MessageId.make("sub-1"),
      });
      yield* Deferred.await(first);

      const startedTaskId = yield* Deferred.await(taskStarted);
      expect(startedTaskId).toBe(
        RuntimeTaskId.make("agy-subagent:802faf6b-89a0-4885-bee2-7bcbd8521776"),
      );
      expect(events.find((e) => e.type === "task.started")?.payload).toMatchObject({
        taskId: startedTaskId,
        taskType: "local_agent",
        description: "Codebase Researcher",
      });
      expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(1);

      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-step"), ""));
      yield* Deferred.await(taskProgress);
      expect(events.find((e) => e.type === "task.progress")?.payload).toMatchObject({
        taskId: startedTaskId,
        lastToolName: "read_file",
        usage: {
          tool_uses: 1,
          total_tokens: 4600,
        },
      });

      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-done"), ""));
      yield* Deferred.await(taskCompleted);
      expect(events.find((e) => e.type === "task.completed")?.payload).toMatchObject({
        taskId: startedTaskId,
        status: "completed",
        summary: "FOUND_IT",
        usage: {
          tool_uses: 1,
          total_tokens: 4600,
        },
      });
      expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "completes a subagent from its own transcript only after send_message to parent and final PLANNER_RESPONSE",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-subagent");
        const {
          events,
          first,
          taskStarted,
          taskProgress,
          taskProgressSecond,
          taskProgressThird,
          taskCompleted,
        } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "delegate research",
          messageId: MessageId.make("sub-transcript-finish"),
        });
        yield* Deferred.await(first);

        const startedTaskId = yield* Deferred.await(taskStarted);
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-step"), ""));
        yield* Deferred.await(taskProgress);

        // Waiting on a background command (no send_message yet) emits progress, not completion.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-wait"), ""));
        yield* Deferred.await(taskProgressSecond);
        expect(
          events.some(
            (event) =>
              event.type === "task.progress" &&
              event.payload.summary === "Waiting for background command.",
          ),
        ).toBe(true);
        expect(events.some((event) => event.type === "task.completed")).toBe(false);

        // Messaging a peer subagent (not the parent conversation) must also not complete the task.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-peer"), ""));
        yield* Deferred.await(taskProgressThird);
        expect(
          events.some(
            (event) =>
              event.type === "task.progress" && event.payload.summary === "Waiting for peer reply.",
          ),
        ).toBe(true);
        expect(events.some((event) => event.type === "task.completed")).toBe(false);
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(1);

        // After send_message to parent + final PLANNER_RESPONSE, the task completes without a parent SYSTEM_MESSAGE.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "subagent-reply-done"), ""),
        );
        yield* Deferred.await(taskCompleted);
        expect(events.find((e) => e.type === "task.completed")?.payload).toMatchObject({
          taskId: startedTaskId,
          status: "completed",
          summary: "I have replied to the caller agent with `SUB_OK`.",
          usage: {
            tool_uses: 3,
            total_tokens: 11600,
          },
        });
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "drains Round 1 subagent transcript on completion and ignores stale lines during send_message revival",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-subagent-revival");
        const {
          events,
          first,
          second,
          taskStarted,
          taskProgress,
          taskCompleted,
          taskCompletedSecond,
        } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });

        // Round 1 completes quickly via parent SYSTEM_MESSAGE; unread Round 1 transcript lines are drained.
        yield* adapter.sendTurn({
          threadId,
          input: "delegate round 1",
          messageId: MessageId.make("sub-rev-1"),
        });
        yield* Deferred.await(first);
        yield* Deferred.await(taskStarted);
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-r1-done"), ""));
        yield* Deferred.await(taskCompleted);
        const firstCompleted = events.find((e) => e.type === "task.completed");
        expect(firstCompleted?.payload).toMatchObject({
          status: "completed",
          summary: "ROUND_1_OK",
          usage: {
            tool_uses: 1,
            total_tokens: 1250,
          },
        });
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(0);

        // Turn 2 revives the subagent while Round 1's closing line and a stray task SYSTEM_MESSAGE arrive.
        yield* adapter.sendTurn({
          threadId,
          input: "revive subagent",
          messageId: MessageId.make("sub-rev-2"),
        });
        yield* Deferred.await(second);
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(1);

        // Round 2 receives its real parent SYSTEM_MESSAGE and runs a tool -> emits progress, stays running.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-r2-start"), ""));
        yield* Deferred.await(taskProgress);
        expect(events.filter((e) => e.type === "task.completed")).toHaveLength(1);
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(1);

        // Round 2 replies to parent + final PLANNER_RESPONSE -> completes Round 2 cleanly.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-r2-done"), ""));
        yield* Deferred.await(taskCompletedSecond);
        const secondCompleted = events.filter((e) => e.type === "task.completed")[1];
        expect(secondCompleted?.payload).toMatchObject({
          status: "completed",
          summary: "Round 2 complete.",
          usage: {
            tool_uses: 3,
            total_tokens: 4470,
          },
        });
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "tracks a subagent revived via send_message after a process restart without replaying Round 1",
    () =>
      Effect.gen(function* () {
        const subId = "a1b2c3d4-e5f6-4789-8abc-def012345678";
        const { adapter, dir } = yield* setup("bg-subagent-revival-after-restart");
        const { events, first, second, taskStarted, taskProgress, taskCompleted } =
          yield* observe(adapter);
        yield* adapter.startSession({
          threadId,
          runtimeMode: "full-access",
          resumeCursor: { conversationId: "native-conversation" },
        });

        yield* adapter.sendTurn({
          threadId,
          input: "send round 2 to existing reviewer",
          messageId: MessageId.make("sub-resumed-1"),
        });
        yield* Deferred.await(first);

        const startedTaskId = yield* Deferred.await(taskStarted);
        expect(startedTaskId).toBe(RuntimeTaskId.make(`agy-subagent:${subId}`));
        // Unknown UUID with no local transcript must be ignored.
        expect(events.filter((e) => e.type === "task.started")).toHaveLength(1);
        expect(events.filter((e) => e.type === "task.completed")).toHaveLength(0);
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(1);

        // Round 2 progress counts ONLY Round 2 tool/token activity (Round 1 is skipped).
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "resumed-r2-progress"), ""),
        );
        yield* Deferred.await(taskProgress);
        const progressEvent = events.find((e) => e.type === "task.progress");
        expect(progressEvent?.payload).toMatchObject({
          taskId: startedTaskId,
          usage: {
            tool_uses: 1,
            total_tokens: 525,
          },
        });

        // Round 2 finishes -> completes the revived subagent and wakes a reactive Turn 2.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "resumed-r2-done"), ""));
        yield* Deferred.await(taskCompleted);
        expect(events.find((e) => e.type === "task.completed")?.payload).toMatchObject({
          taskId: startedTaskId,
          status: "completed",
          summary: "Round 2 review complete.",
          usage: {
            tool_uses: 2,
            total_tokens: 1275,
          },
        });
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(0);

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "resumed-r2-parent-wakeup"), ""),
        );
        yield* Deferred.await(second);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "completed"]);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("Waiting for Round 2 review.RESUMED_SUBAGENT_WAKEUP_OK");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "tracks a revived subagent when send_message arrives straight as completed after Round 2 SYSTEM_MESSAGE is already flushed, and ignores self-messages and failed sends",
    () =>
      Effect.gen(function* () {
        const parentUuid = "f0e1d2c3-b4a5-4678-9abc-0123456789ab";
        const subId = "b2c3d4e5-f6a7-4890-9bcd-ef0123456789";
        const { adapter, dir } = yield* setup("bg-subagent-revival-direct-completed");
        const { events, first, taskStarted, taskProgress, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({
          threadId,
          runtimeMode: "full-access",
          resumeCursor: { conversationId: parentUuid },
        });

        yield* adapter.sendTurn({
          threadId,
          input: "revive reviewer with direct completed update",
          messageId: MessageId.make("sub-direct-1"),
        });
        yield* Deferred.await(first);

        const startedTaskId = yield* Deferred.await(taskStarted);
        expect(startedTaskId).toBe(RuntimeTaskId.make(`agy-subagent:${subId}`));
        expect(events.filter((e) => e.type === "task.started")).toHaveLength(1);
        expect(events.find((e) => e.type === "task.started")?.payload).toMatchObject({
          taskId: startedTaskId,
          description: "Sub-agent",
        });
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(1);

        // Even though Round 2's SYSTEM_MESSAGE was already on disk before stat(),
        // live progress and transcript-based completion must NOT wedge.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "direct-r2-step"), ""));
        yield* Deferred.await(taskProgress);
        expect(events.find((e) => e.type === "task.progress")?.payload).toMatchObject({
          taskId: startedTaskId,
          usage: {
            tool_uses: 1,
            total_tokens: 320,
          },
        });

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "direct-r2-finish"), ""));
        yield* Deferred.await(taskCompleted);
        expect(events.find((e) => e.type === "task.completed")?.payload).toMatchObject({
          taskId: startedTaskId,
          status: "completed",
          summary: "Direct Round 2 complete.",
          usage: {
            tool_uses: 2,
            total_tokens: 710,
          },
        });
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(0);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("preserves a subagent's role title across an in-session ACP process respawn", () =>
    Effect.gen(function* () {
      const subId = "d4e5f6a7-b8c9-4012-9def-0123456789ab";
      const { adapter, dir } = yield* setup("bg-subagent-title-across-respawn");
      const { events, first, second, taskStarted, taskCompleted } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });

      yield* adapter.sendTurn({
        threadId,
        input: "spawn architecture reviewer",
        messageId: MessageId.make("sub-title-1"),
      });
      yield* Deferred.await(first);
      yield* Deferred.await(taskStarted);

      // Exit ACP process 1 cleanly so Turn 2 respawns a fresh ACP process (empty
      // proc.backgroundTasks) within the same SessionContext; reviving via
      // send_message must preserve the subagent's remembered role title.
      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "exit-titled-spawn-1"), ""));
      yield* Deferred.await(taskCompleted);

      yield* adapter.sendTurn({
        threadId,
        input: "revive reviewer on new process",
        messageId: MessageId.make("sub-title-2"),
      });
      yield* Deferred.await(second);

      const startedEvents = events.filter((e) => e.type === "task.started");
      expect(startedEvents).toHaveLength(2);
      expect(startedEvents[1]?.payload).toMatchObject({
        taskId: RuntimeTaskId.make(`agy-subagent:${subId}`),
        description: "Architecture Reviewer (research)",
      });
      const spawns = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
      );
      expect(spawns.trim().split("\n")).toHaveLength(2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "opens a reactive turn immediately when a subagent completes via parent SYSTEM_MESSAGE so silent thinking never looks idle",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-subagent-silent-wakeup");
        const { events, first, second, secondTurnStarted, taskStarted, taskCompleted } =
          yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "run auditor",
          messageId: MessageId.make("sub-wake-1"),
        });
        yield* Deferred.await(first);
        yield* Deferred.await(taskStarted);

        // Subagent writes parent SYSTEM_MESSAGE; AGY has not emitted any ACP update yet.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-msg"), ""));
        yield* Deferred.await(taskCompleted);
        const reactiveTurnId = yield* Deferred.await(secondTurnStarted);
        expect(reactiveTurnId).toBeDefined();
        expect((yield* adapter.listSessions())[0]?.status).toBe("running");
        expect((yield* adapter.listSessions())[0]?.activeTurnId).toBe(reactiveTurnId);
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);

        // Delayed ACP tool call + reply after silent thinking must join that exact reactive turn.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "emit-delayed-reply"), ""),
        );
        yield* Deferred.await(second);

        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
        expect(
          events.some(
            (e) =>
              e.type === "item.completed" &&
              e.payload.itemType === "command_execution" &&
              e.turnId === reactiveTurnId,
          ),
        ).toBe(true);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .filter((e) => e.turnId === reactiveTurnId)
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("SUBAGENT_WAKEUP_OK");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "opens a single reactive turn when a subagent finishes via its own transcript before parent SYSTEM_MESSAGE arrives",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-subagent-transcript-first-wakeup");
        const { events, first, second, secondTurnStarted, taskStarted, taskCompleted } =
          yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "run judge",
          messageId: MessageId.make("sub-tf-1"),
        });
        yield* Deferred.await(first);
        yield* Deferred.await(taskStarted);

        // Step 3 drains the subagent's own transcript first, before parent SYSTEM_MESSAGE exists.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "subagent-reply"), ""));
        yield* Deferred.await(taskCompleted);
        const reactiveTurnId = yield* Deferred.await(secondTurnStarted);
        expect(reactiveTurnId).toBeDefined();
        expect((yield* adapter.listSessions())[0]?.status).toBe("running");

        // Later parent SYSTEM_MESSAGE and ACP reply join the same reactive turn with no duplicates.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "parent-wakeup-and-reply"), ""),
        );
        yield* Deferred.await(second);

        expect(events.filter((e) => e.type === "task.completed")).toHaveLength(1);
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .filter((e) => e.turnId === reactiveTurnId)
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("TRANSCRIPT_FIRST_OK");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "isolates a wakeup turn from delayed prior-turn PLANNER_RESPONSE settle/usage and ignores duplicate late task_finished",
    () =>
      Effect.gen(function* () {
        let pollWaiter: (() => void) | null = null;
        let pollsRemaining = 0;
        const waitForPolls = (count: number) =>
          new Promise<void>((resolve) => {
            pollsRemaining = count;
            pollWaiter = resolve;
          });
        const { adapter, dir } = yield* setup(
          "bg-wakeup-prior-planner-end-and-usage-isolation",
          undefined,
          {
            liveOutputPollIntervalMs: 25,
            reactiveSettleAfterPlannerEndMs: 25,
            onPollComplete: () => {
              if (pollsRemaining > 0) {
                pollsRemaining -= 1;
                if (pollsRemaining === 0 && pollWaiter) {
                  const done = pollWaiter;
                  pollWaiter = null;
                  done();
                }
              }
            },
          },
        );
        const { events, first, second, secondTurnStarted, taskStarted, taskCompleted } =
          yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "run isolation check",
          messageId: MessageId.make("iso-1"),
        });
        yield* Deferred.await(first);
        yield* Deferred.await(taskStarted);

        // Complete via ACP tool_call_update first -> opens wakeup Turn 2 (pending parent transcript).
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "iso-task-done"), ""));
        yield* Deferred.await(taskCompleted);
        const reactiveTurnId = yield* Deferred.await(secondTurnStarted);
        expect(reactiveTurnId).toBeDefined();

        // Delayed Turn-1 PLANNER_RESPONSE (step 3, usage 9999) arrives while Turn 2 is waiting.
        // Await deterministic poll cycles to prove Turn 2 does NOT prematurely settle.
        const pollBarrier = waitForPolls(3);
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "iso-write-stale"), ""));
        yield* Effect.promise(() => pollBarrier);
        expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
        expect((yield* adapter.listSessions())[0]?.status).toBe("running");

        // Now real wakeup SYSTEM_MESSAGE (step 4) + Turn 2 PLANNER_RESPONSE (step 5, usage 500) + reply arrive.
        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "iso-write-real"), ""));
        yield* Deferred.await(second);

        const completions = events.filter((e) => e.type === "turn.completed");
        expect(completions).toHaveLength(2);
        expect(completions[1]?.payload.turnUsage).toEqual({
          inputTokens: 500,
          cachedInputTokens: 100,
          cacheWriteTokens: 0,
          outputTokens: 50,
          reasoningTokens: 10,
        });

        // A late duplicate task_finished after Turn 2 settled must NOT open a phantom Turn 3.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "iso-write-late-finished"), ""),
        );
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "steers a liveSteerTarget turn cleanly into a waiting wakeup turn and supports interrupting a silent wakeup turn",
    () =>
      Effect.gen(function* () {
        // Part 1: liveSteerTarget steers into the open wakeup turn with no duplicate turn.started.
        const steerRun = yield* setup("bg-wakeup-steer-or-interrupt");
        const steerObs = yield* observe(steerRun.adapter);
        yield* steerRun.adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* steerRun.adapter.sendTurn({
          threadId,
          input: "start helper",
          messageId: MessageId.make("steer-wake-1"),
        });
        yield* Deferred.await(steerObs.first);
        yield* Deferred.await(steerObs.taskStarted);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(steerRun.dir, "trigger-wakeup"), ""),
        );
        yield* Deferred.await(steerObs.taskCompleted);
        const wakeupTurnId = yield* Deferred.await(steerObs.secondTurnStarted);
        expect(wakeupTurnId).toBeDefined();

        yield* steerRun.adapter.sendTurn({
          threadId,
          input: "follow up now",
          messageId: MessageId.make("steer-wake-2"),
          liveSteerTarget: {
            providerInstanceId: instanceId,
            activeTurnId: wakeupTurnId!,
          },
        });
        yield* Deferred.await(steerObs.second);
        expect(steerObs.events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(steerObs.events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
        expect(
          steerObs.events
            .filter((e) => e.type === "content.delta")
            .filter((e) => e.turnId === wakeupTurnId)
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("STEERED_INTO_WAKEUP");

        // Part 2: interruptTurn cancels a silent wakeup turn cleanly back to ready.
        const cancelRun = yield* setup("bg-wakeup-steer-or-interrupt");
        const cancelObs = yield* observe(cancelRun.adapter);
        yield* cancelRun.adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* cancelRun.adapter.sendTurn({
          threadId,
          input: "start helper",
          messageId: MessageId.make("cancel-wake-1"),
        });
        yield* Deferred.await(cancelObs.first);
        yield* Deferred.await(cancelObs.taskStarted);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(cancelRun.dir, "trigger-wakeup"), ""),
        );
        yield* Deferred.await(cancelObs.taskCompleted);
        yield* Deferred.await(cancelObs.secondTurnStarted);
        yield* cancelRun.adapter.interruptTurn(threadId);
        yield* Deferred.await(cancelObs.second);
        expect(
          cancelObs.events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "interrupted"]);
        expect((yield* cancelRun.adapter.listSessions())[0]?.status).toBe("ready");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "opens a wakeup turn immediately when a subagent completes during settleTurnIfDrained's final poll",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-settle-boundary-wakeup");
        const { events, first, second, secondTurnStarted, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "run boundary auditor",
          messageId: MessageId.make("boundary-1"),
        });
        yield* Deferred.await(first);
        yield* Deferred.await(taskCompleted);
        const reactiveTurnId = yield* Deferred.await(secondTurnStarted);
        expect(reactiveTurnId).toBeDefined();
        expect((yield* adapter.listSessions())[0]?.status).toBe("running");

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "boundary-reply"), ""));
        yield* Deferred.await(second);

        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .filter((e) => e.turnId === reactiveTurnId)
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("BOUNDARY_WAKEUP_OK");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "completes a subagent and opens its wakeup turn when transcript completion lands before invoke_subagent tool_call_update",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("bg-subagent-msg-before-tool-update");
        const { events, first, second, secondTurnStarted, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "run order auditor",
          messageId: MessageId.make("order-1"),
        });
        yield* Deferred.await(first);
        yield* Deferred.await(taskCompleted);
        const reactiveTurnId = yield* Deferred.await(secondTurnStarted);
        expect(reactiveTurnId).toBeDefined();

        yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "order-reply"), ""));
        yield* Deferred.await(second);

        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(2);
        expect(events.filter((e) => e.type === "turn.completed")).toHaveLength(2);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .filter((e) => e.turnId === reactiveTurnId)
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("ORDER_WAKEUP_OK");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "targets only the requested POSIX background command process group in stopTask without cancelling sibling tasks",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcessPlatform) === "win32") return;
        const { adapter, dir } = yield* setup("bg-command-targeted-kill");
        const { events, first, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "start two daemons",
          messageId: MessageId.make("kill-1"),
        });
        yield* Deferred.await(first);

        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(2);
        const pidsRaw = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "child-pids.json"), "utf8"),
        );
        const pids = yield* decodeChildPids(pidsRaw);

        yield* adapter.stopTask!(threadId, RuntimeTaskId.make("agy-task:call_kill_a"));
        const completedId = yield* Deferred.await(taskCompleted);
        expect(completedId).toBe(RuntimeTaskId.make("agy-task:call_kill_a"));
        expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(1);
        expect((yield* adapter.listSessions())[0]?.status).toBe("ready");
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
        expect(events.find((e) => e.type === "task.completed")?.payload).toMatchObject({
          taskId: RuntimeTaskId.make("agy-task:call_kill_a"),
          status: "stopped",
        });

        // Sibling task B stays alive and session/cancel was NOT sent.
        const rpcs = yield* Effect.promise(() => readRpcLog(dir));
        expect(rpcs.some((r) => r.method === "session/cancel")).toBe(false);
        expect(() => process.kill(pids.b, 0)).not.toThrow();

        // Stopping the session marks the remaining running task stopped and cleans up.
        yield* adapter.stopSession(threadId);
        expect(
          events
            .filter((e) => e.type === "task.completed")
            .map((e) => [e.payload.taskId, e.payload.status]),
        ).toEqual([
          [RuntimeTaskId.make("agy-task:call_kill_a"), "stopped"],
          [RuntimeTaskId.make("agy-task:call_kill_b"), "stopped"],
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.live.each([
  ["out-of-credits", "Your AI credits balance is too low to continue."],
  [
    "quota-reached",
    "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 64h58m45s.",
  ],
  [
    "third-party-quota",
    "Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h8m5s.",
  ],
] as const)("fails the turn when ACP reports %s as assistant text", ([mode, message]) =>
  Effect.gen(function* () {
    const { adapter } = yield* setup(mode);
    const { events, first } = yield* observe(adapter);
    yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
    yield* adapter.sendTurn({
      threadId,
      input: "Send a response",
      messageId: MessageId.make("credits-1"),
    });
    yield* Deferred.await(first);

    expect(
      events
        .filter((event) => event.type === "runtime.error")
        .map((event) => event.payload.message),
    ).toEqual([message]);
    expect(
      events.filter((event) => event.type === "turn.completed").map((event) => event.payload),
    ).toEqual([expect.objectContaining({ state: "failed", errorMessage: message })]);
    expect(
      events
        .filter((event) => event.type === "content.delta")
        .map((event) => event.payload.delta)
        .join(""),
    ).toBe("Work before the warning. ");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("fails the turn as a retryable upstream failure on agy's network notice", () =>
  Effect.gen(function* () {
    const { adapter } = yield* setup("network-issue");
    const { events, first } = yield* observe(adapter);
    yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
    yield* adapter.sendTurn({
      threadId,
      input: "Send a response",
      messageId: MessageId.make("network-1"),
    });
    yield* Deferred.await(first);

    const detail = `Antigravity: ${ANTIGRAVITY_NETWORK_ERROR_MESSAGE}`;
    expect(
      events.filter((event) => event.type === "runtime.error").map((event) => event.payload),
    ).toEqual([{ message: detail, failureKind: "retryable-upstream" }]);
    expect(
      events.filter((event) => event.type === "turn.completed").map((event) => event.payload),
    ).toEqual([
      expect.objectContaining({
        state: "failed",
        errorMessage: detail,
        failureKind: "retryable-upstream",
      }),
    ]);
    expect(
      events
        .filter((event) => event.type === "content.delta")
        .map((event) => event.payload.delta)
        .join(""),
    ).toBe("Work before the notice. ");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("drops agy's network notice when the turn carries on after it", () =>
  Effect.gen(function* () {
    const { adapter } = yield* setup("network-issue-recovered");
    const { events, first } = yield* observe(adapter);
    yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
    yield* adapter.sendTurn({
      threadId,
      input: "Send a response",
      messageId: MessageId.make("network-2"),
    });
    yield* Deferred.await(first);

    expect(events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(
      events.filter((event) => event.type === "turn.completed").map((event) => event.payload.state),
    ).toEqual(["completed"]);
    expect(
      events
        .filter((event) => event.type === "content.delta")
        .map((event) => event.payload.delta)
        .join(""),
    ).toBe("Work before the notice. Carried on after the notice.");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "withholds split NOT_FOUND (code 404) CLI notices and fails as a retryable upstream error",
  () =>
    Effect.gen(function* () {
      const { adapter } = yield* setup("api-404-not-found");
      const { events, first } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "Continue working",
        messageId: MessageId.make("api-404-1"),
      });
      yield* Deferred.await(first);

      const detail = "Antigravity: NOT_FOUND (code 404): Requested entity was not found.";
      expect(
        events.filter((event) => event.type === "runtime.error").map((event) => event.payload),
      ).toEqual([{ message: detail, failureKind: "retryable-upstream" }]);
      expect(
        events.filter((event) => event.type === "turn.completed").map((event) => event.payload),
      ).toEqual([
        expect.objectContaining({
          state: "failed",
          errorMessage: detail,
          failureKind: "retryable-upstream",
        }),
      ]);
      expect(
        events
          .filter((event) => event.type === "content.delta")
          .map((event) => event.payload.delta)
          .join(""),
      ).toBe("Work before the 404. ");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("drops retryable NOT_FOUND (code 404) notice when assistant text continues after it", () =>
  Effect.gen(function* () {
    const { adapter } = yield* setup("api-404-recovered");
    const { events, first } = yield* observe(adapter);
    yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
    yield* adapter.sendTurn({
      threadId,
      input: "Continue working",
      messageId: MessageId.make("api-404-2"),
    });
    yield* Deferred.await(first);

    expect(events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(
      events.filter((event) => event.type === "turn.completed").map((event) => event.payload.state),
    ).toEqual(["completed"]);
    expect(
      events
        .filter((event) => event.type === "content.delta")
        .map((event) => event.payload.delta)
        .join(""),
    ).toBe("Work before the 404. Carried on after the 404.");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "drops retryable NOT_FOUND (code 404) notice when recovery text arrives in the same chunk",
  () =>
    Effect.gen(function* () {
      const { adapter } = yield* setup("api-404-same-chunk-recovered");
      const { events, first } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "Continue working",
        messageId: MessageId.make("api-404-3"),
      });
      yield* Deferred.await(first);

      expect(events.filter((event) => event.type === "runtime.error")).toEqual([]);
      expect(
        events
          .filter((event) => event.type === "turn.completed")
          .map((event) => event.payload.state),
      ).toEqual(["completed"]);
      expect(
        events
          .filter((event) => event.type === "content.delta")
          .map((event) => event.payload.delta)
          .join(""),
      ).toBe("Before. Recovered in same chunk.");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "fails without retryable-upstream on non-retryable INVALID_ARGUMENT (code 400) CLI notices",
  () =>
    Effect.gen(function* () {
      const { adapter } = yield* setup("api-400-invalid-argument");
      const { events, first } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "Continue working",
        messageId: MessageId.make("api-400-1"),
      });
      yield* Deferred.await(first);

      const detail =
        "Antigravity: INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
      expect(
        events.filter((event) => event.type === "runtime.error").map((event) => event.payload),
      ).toEqual([{ message: detail }]);
      const completed = events.filter((event) => event.type === "turn.completed");
      expect(completed.map((event) => event.payload)).toEqual([
        expect.objectContaining({
          state: "failed",
          errorMessage: detail,
        }),
      ]);
      expect(completed[0]?.payload.failureKind).toBeUndefined();
      expect(
        events
          .filter((event) => event.type === "content.delta")
          .map((event) => event.payload.delta)
          .join(""),
      ).toBe("Work before the 400. ");
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("flushes non-matching warning prose and trailing prefix cleanly on turn settle", () =>
  Effect.gen(function* () {
    const { adapter } = yield* setup("api-non-matching-warning-prefix");
    const { events, first } = yield* observe(adapter);
    yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
    yield* adapter.sendTurn({
      threadId,
      input: "Summarize warnings",
      messageId: MessageId.make("api-prefix-flush-1"),
    });
    yield* Deferred.await(first);

    expect(events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(
      events.filter((event) => event.type === "turn.completed").map((event) => event.payload.state),
    ).toEqual(["completed"]);
    expect(
      events
        .filter((event) => event.type === "content.delta")
        .map((event) => event.payload.delta)
        .join(""),
    ).toBe("Before. ⚠ Warning: tests failed. ⚠ NOT_FOUND");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps retryable NOT_FOUND notices visible on synthetic reactive wakeup turns", () =>
  Effect.gen(function* () {
    const { adapter, dir } = yield* setup("reactive-api-404");
    const { events, first, second, taskCompleted } = yield* observe(adapter);
    yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
    yield* adapter.sendTurn({
      threadId,
      input: "Start check",
      messageId: MessageId.make("reactive-api-404-1"),
    });
    yield* Deferred.await(first);

    yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "finish-reactive-api"), ""));
    yield* Deferred.await(taskCompleted);
    yield* Deferred.await(second);

    expect(events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(
      events.filter((event) => event.type === "turn.completed").map((event) => event.payload.state),
    ).toEqual(["completed", "completed"]);
    expect(
      events
        .filter((event) => event.type === "content.delta")
        .map((event) => event.payload.delta)
        .join(""),
    ).toContain("⚠ NOT_FOUND (code 404): Requested entity was not found.");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "fails synthetic reactive wakeup turns visibly on fatal INVALID_ARGUMENT (code 400) notices",
  () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("reactive-api-400", undefined, {
        reactiveSettleAfterPlannerEndMs: 40,
      });
      const { events, first, second, taskCompleted } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "Start check",
        messageId: MessageId.make("reactive-api-400-1"),
      });
      yield* Deferred.await(first);

      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "finish-reactive-api"), ""));
      yield* Deferred.await(taskCompleted);
      yield* Deferred.await(second);

      const detail =
        "Antigravity: INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
      expect(
        events.filter((event) => event.type === "runtime.error").map((event) => event.payload),
      ).toEqual([{ message: detail }]);
      const completed = events.filter((event) => event.type === "turn.completed");
      expect(completed.map((event) => event.payload.state)).toEqual(["completed", "failed"]);
      expect(completed[1]?.payload).toEqual(
        expect.objectContaining({
          state: "failed",
          errorMessage: detail,
        }),
      );
      expect(completed[1]?.payload.failureKind).toBeUndefined();
      expect(
        events
          .filter((event) => event.type === "content.delta")
          .map((event) => event.payload.delta)
          .join(""),
      ).toBe("Waiting on check.");
    }).pipe(Effect.provide(NodeServices.layer)),
);

describe("Antigravity transient 401 authentication retries", () => {
  it.live(
    "suppresses mid-turn 401 assistant bubbles, retries with backoff via session/resume, and continues seamlessly",
    () =>
      Effect.gen(function* () {
        const observedDelays: Array<number> = [];
        const { adapter, dir } = yield* setup("auth-401-mid-turn-recover", undefined, {
          maxAuthRetryAttempts: 3,
          authRetryDelayMs: (attempt) => {
            const delay = attempt * 15;
            observedDelays.push(delay);
            return delay;
          },
        });
        const { events, first } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "Refactor app.ts",
          messageId: MessageId.make("auth-mid-1"),
        });
        yield* Deferred.await(first);

        expect(observedDelays).toEqual([15]);
        expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed"]);
        const retryEvents = events.filter(
          (e): e is Extract<ProviderRuntimeEvent, { readonly type: "session.state.changed" }> =>
            e.type === "session.state.changed" &&
            (e.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX) ?? false),
        );
        expect(retryEvents).toHaveLength(1);
        expect(retryEvents[0]?.payload.detail).toMatchObject({
          status: 401,
          attempt: 1,
          maxAttempts: 3,
          delayMs: 15,
        });
        const text = events
          .filter((e) => e.type === "content.delta")
          .map((e) => e.payload.delta)
          .join("");
        expect(text).toBe("RECOVERED_AFTER_EDIT");
        expect(text).not.toContain("UNAUTHENTICATED");

        const spawns = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(spawns.trim().split("\n")).toHaveLength(2);
        const rpcs = yield* Effect.promise(() => readRpcLog(dir));
        expect(rpcs.some((r) => r.method === "session/resume")).toBe(true);
        const lastPrompt = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "prompt.txt"), "utf8"),
        );
        expect(lastPrompt).toBe(ANTIGRAVITY_AUTH_CONTINUATION_PROMPT);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "resets the max 401 retry budget after a turn completes cleanly so later turns recover too",
    () =>
      Effect.gen(function* () {
        const observedAttempts: Array<number> = [];
        const { adapter } = yield* setup("auth-401-reset-on-success", undefined, {
          maxAuthRetryAttempts: 2,
          authRetryDelayMs: (attempt) => {
            observedAttempts.push(attempt);
            return attempt * 10;
          },
        });
        const { events, first, second } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "First task",
          messageId: MessageId.make("auth-reset-1"),
        });
        yield* Deferred.await(first);

        yield* adapter.sendTurn({
          threadId,
          input: "Second task",
          messageId: MessageId.make("auth-reset-2"),
        });
        yield* Deferred.await(second);

        expect(observedAttempts).toEqual([1, 2, 1, 2]);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "completed"]);
        const text = events
          .filter((e) => e.type === "content.delta")
          .map((e) => e.payload.delta)
          .join("");
        expect(text).toBe("TURN1_OKTURN2_OK");
        expect(text).not.toContain("UNAUTHENTICATED");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "fails cleanly with an authentication error after exhausting max 401 retry attempts without leaking raw error text",
    () =>
      Effect.gen(function* () {
        const observedAttempts: Array<number> = [];
        const { adapter, dir } = yield* setup("auth-401-exhausted", undefined, {
          maxAuthRetryAttempts: 2,
          authRetryDelayMs: (attempt) => {
            observedAttempts.push(attempt);
            return attempt * 10;
          },
        });
        const { events, first } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "Run original prompt",
          messageId: MessageId.make("auth-exhaust-1"),
        });
        yield* Deferred.await(first);

        expect(observedAttempts).toEqual([1, 2]);
        const completed = events.find((e) => e.type === "turn.completed");
        expect(completed?.payload).toMatchObject({
          state: "failed",
          errorMessage: antigravityAuthExhaustedMessage(2),
        });
        expect(isProviderAuthenticationFailure(completed?.payload.errorMessage ?? "")).toBe(true);
        expect(events.filter((e) => e.type === "content.delta")).toHaveLength(0);
        const spawns = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(spawns.trim().split("\n")).toHaveLength(3);
        const lastPrompt = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "prompt.txt"), "utf8"),
        );
        expect(lastPrompt).toContain("Run original prompt");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "retries ACP RPC and stderr 401 failures while passing through legitimate warning text",
    () =>
      Effect.gen(function* () {
        for (const [mode, expectedText, expectedRetries] of [
          ["auth-401-rpc-error", "RPC_RECOVERED", 1],
          ["auth-401-stderr", "STDERR_RECOVERED", 1],
          ["auth-warning-passthrough", "⚠ Careful: this migration rewrites the cache.", 0],
        ] as const) {
          const { adapter } = yield* setup(mode, undefined, {
            maxAuthRetryAttempts: 2,
            authRetryDelayMs: () => 10,
          });
          const { events, first } = yield* observe(adapter);
          const localThreadId = ThreadId.make(`agy-${mode}`);
          yield* adapter.startSession({ threadId: localThreadId, runtimeMode: "full-access" });
          yield* adapter.sendTurn({
            threadId: localThreadId,
            input: "Check status",
            messageId: MessageId.make(`msg-${mode}`),
          });
          yield* Deferred.await(first);

          expect(
            events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
          ).toEqual(["completed"]);
          expect(
            events.filter(
              (e) =>
                e.type === "session.state.changed" &&
                e.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX),
            ),
          ).toHaveLength(expectedRetries);
          expect(
            events
              .filter((e) => e.type === "content.delta")
              .map((e) => e.payload.delta)
              .join(""),
          ).toBe(expectedText);
          yield* adapter.stopSession(localThreadId);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("interrupts promptly during 401 retry backoff without waiting for the timer", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("auth-401-exhausted", undefined, {
        maxAuthRetryAttempts: 3,
        authRetryDelayMs: () => 15_000,
      });
      const { events, first, retrying } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "Stop me during backoff",
        messageId: MessageId.make("auth-stop-1"),
      });
      yield* Deferred.await(retrying);
      yield* adapter.interruptTurn(threadId, turn.turnId);
      yield* Deferred.await(first);

      expect(events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state)).toEqual(
        ["interrupted"],
      );
      const spawns = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
      );
      expect(spawns.trim().split("\n")).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("retries a reactive wakeup turn that hits a transient 401 auth error", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("auth-401-reactive-wakeup", undefined, {
        maxAuthRetryAttempts: 2,
        authRetryDelayMs: () => 10,
      });
      const { events, first, second, taskCompleted } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "Run background job",
        messageId: MessageId.make("auth-reactive-1"),
      });
      yield* Deferred.await(first);

      yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(dir, "finish-reactive-401"), ""));
      yield* Deferred.await(taskCompleted);
      yield* Deferred.await(second);

      expect(events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state)).toEqual(
        ["completed", "completed"],
      );
      const text = events
        .filter((e) => e.type === "content.delta")
        .map((e) => e.payload.delta)
        .join("");
      expect(text).toBe("Waiting on background run.REACTIVE_401_RECOVERED");
      expect(text).not.toContain("UNAUTHENTICATED");
      const retryEvents = events.filter(
        (e) =>
          e.type === "session.state.changed" &&
          e.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX),
      );
      expect(retryEvents).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "suppresses split-chunk 401 arriving after open assistant text without leaking prefix or error text",
    () =>
      Effect.gen(function* () {
        const { adapter } = yield* setup("auth-401-split-after-open-text", undefined, {
          maxAuthRetryAttempts: 2,
          authRetryDelayMs: () => 10,
        });
        const { events, first } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "Stream then refresh",
          messageId: MessageId.make("auth-split-open-1"),
        });
        yield* Deferred.await(first);

        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed"]);
        const text = events
          .filter((e) => e.type === "content.delta")
          .map((e) => e.payload.delta)
          .join("");
        expect(text).toBe("Part 1. Part 2.");
        expect(text).not.toContain("⚠");
        expect(text).not.toContain("UNAUTH");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "closes failed configure process and retries cleanly when session/set_config_option returns 401",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("auth-401-config-retry", undefined, {
          maxAuthRetryAttempts: 2,
          authRetryDelayMs: () => 10,
        });
        const { events, first } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "Configure and run",
          messageId: MessageId.make("auth-config-1"),
          modelSelection: { instanceId, model: "gemini-flash-low" },
        });
        yield* Deferred.await(first);

        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed"]);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("CONFIG_RECOVERED");
        const spawns = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(spawns.trim().split("\n")).toHaveLength(2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("recovers a steered turn hitting 401 cleanly with a single retry", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("auth-401-steered-turn", undefined, {
        maxAuthRetryAttempts: 2,
        authRetryDelayMs: () => 10,
      });
      const { events, first, toolStarted } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "Start test run",
        messageId: MessageId.make("auth-steer-1"),
      });
      yield* Deferred.await(toolStarted);
      yield* adapter.sendTurn({
        threadId,
        input: "Also summarize failures",
        messageId: MessageId.make("auth-steer-2"),
        liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: turn.turnId },
      });
      yield* Deferred.await(first);

      expect(events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state)).toEqual(
        ["completed"],
      );
      expect(
        events.filter(
          (e) =>
            e.type === "session.state.changed" &&
            e.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX),
        ),
      ).toHaveLength(1);
      expect(
        events
          .filter((e) => e.type === "content.delta")
          .map((e) => e.payload.delta)
          .join(""),
      ).toBe("STEER_RECOVERED");
      const spawns = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
      );
      expect(spawns.trim().split("\n")).toHaveLength(2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "aborts a slow 401 respawn cleanly when interruptTurn + sendTurn races it without leaking or clobbering Turn 2",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("auth-401-interrupt-race", undefined, {
          maxAuthRetryAttempts: 2,
          authRetryDelayMs: () => 5,
        });
        const { events, first, second } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const turn1 = yield* adapter.sendTurn({
          threadId,
          input: "First task",
          messageId: MessageId.make("auth-race-1"),
        });

        // Wait until Spawn 2 is blocked inside `session/resume`.
        const spawn2Raw = yield* waitForMarkerFile(dir, "spawn-2-resume-started");
        const spawn2Pid = Number(spawn2Raw.trim());
        expect(spawn2Pid).toBeGreaterThan(0);

        yield* adapter.interruptTurn(threadId, turn1.turnId);
        yield* Deferred.await(first);

        yield* adapter.sendTurn({
          threadId,
          input: "Second task after interrupt",
          messageId: MessageId.make("auth-race-2"),
        });
        yield* Deferred.await(second);

        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["interrupted", "completed"]);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("TURN2_CLEAN");
        // Only Spawn 1 and Spawn 3 should have emitted `session.started`; aborted Spawn 2 must not.
        expect(events.filter((e) => e.type === "session.started")).toHaveLength(2);
        // Spawn 2 must have been terminated rather than leaked.
        const spawn2Exited = yield* waitForPidExit(spawn2Pid);
        expect(spawn2Exited).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "kills an in-flight startup handshake on stopSession so an immediate startSession is never clobbered",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("auth-401-stop-restart-race");
        const { events, first, second } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const firstSendFiber = yield* adapter
          .sendTurn({
            threadId,
            input: "Stalled handshake turn",
            messageId: MessageId.make("stop-race-1"),
          })
          .pipe(Effect.result, Effect.forkChild);

        const spawn1Raw = yield* waitForMarkerFile(dir, "spawn-1-handshake");
        const spawn1Pid = Number(spawn1Raw.trim());
        expect(spawn1Pid).toBeGreaterThan(0);

        yield* adapter.stopSession(threadId);
        const firstSendResult = yield* Fiber.join(firstSendFiber);
        expect(firstSendResult._tag).toBe("Failure");
        yield* Deferred.await(first);

        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "Fresh restarted turn",
          messageId: MessageId.make("stop-race-2"),
        });
        yield* Deferred.await(second);

        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("RESTARTED_SESSION_OK");
        const spawn1Exited = yield* waitForPidExit(spawn1Pid);
        expect(spawn1Exited).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("fails immediately without spawning retries when maxAuthRetryAttempts is 0", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("auth-401-exhausted", undefined, {
        maxAuthRetryAttempts: 0,
        authRetryDelayMs: () => 10,
      });
      const { events, first } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "No retry turn",
        messageId: MessageId.make("auth-zero-1"),
      });
      yield* Deferred.await(first);

      const completed = events.find((e) => e.type === "turn.completed");
      expect(completed?.payload).toMatchObject({
        state: "failed",
        errorMessage: antigravityAuthExhaustedMessage(0),
      });
      expect(isProviderAuthenticationFailure(completed?.payload.errorMessage ?? "")).toBe(true);
      expect(events.filter((e) => e.type === "content.delta")).toHaveLength(0);
      expect(
        events.filter(
          (e) =>
            e.type === "session.state.changed" &&
            e.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX),
        ),
      ).toHaveLength(0);
      const spawns = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
      );
      expect(spawns.trim().split("\n")).toHaveLength(1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("replays the latest steered prompt when a zero-progress steered turn hits 401", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("auth-401-zero-progress-steer-replay", undefined, {
        maxAuthRetryAttempts: 2,
        authRetryDelayMs: () => 5,
      });
      const { events, first } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "Initial unstarted task",
        messageId: MessageId.make("auth-zp-1"),
      });
      yield* waitForMarkerFile(dir, "prompt-1-received");
      yield* adapter.sendTurn({
        threadId,
        input: "Steered zero-progress task",
        messageId: MessageId.make("auth-zp-2"),
        liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: turn.turnId },
      });
      yield* Deferred.await(first);

      expect(events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state)).toEqual(
        ["completed"],
      );
      expect(
        events
          .filter((e) => e.type === "content.delta")
          .map((e) => e.payload.delta)
          .join(""),
      ).toBe("REPLAYED_STEER_OK");
      const lastPrompt = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(dir, "prompt.txt"), "utf8"),
      );
      expect(lastPrompt).toContain("Steered zero-progress task");
      expect(lastPrompt).not.toContain("Initial unstarted task");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("recovers a reactive wakeup turn when the ACP process exits with 401 on stderr", () =>
    Effect.gen(function* () {
      const { adapter, dir } = yield* setup("auth-401-reactive-process-exit", undefined, {
        maxAuthRetryAttempts: 2,
        authRetryDelayMs: () => 5,
      });
      const { events, first, second, taskCompleted } = yield* observe(adapter);
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      yield* adapter.sendTurn({
        threadId,
        input: "Run background job",
        messageId: MessageId.make("auth-re-1"),
      });
      yield* Deferred.await(first);

      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(dir, "finish-reactive-exit-401"), ""),
      );
      yield* Deferred.await(taskCompleted);
      yield* Deferred.await(second);

      expect(events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state)).toEqual(
        ["completed", "completed"],
      );
      expect(
        events
          .filter((e) => e.type === "content.delta")
          .map((e) => e.payload.delta)
          .join(""),
      ).toBe("Waiting on exit check.REACTIVE_EXIT_401_RECOVERED");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "recovers instead of settling completed when a reactive turn steer hits 401 during applySessionConfiguration",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("auth-401-reactive-steer-config-error", undefined, {
          maxAuthRetryAttempts: 2,
          authRetryDelayMs: () => 5,
        });
        const { events, first, second, secondTurnStarted, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "Run background job",
          messageId: MessageId.make("auth-rsc-1"),
        });
        yield* Deferred.await(first);

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "finish-reactive-steer-cfg-401"), ""),
        );
        yield* Deferred.await(taskCompleted);
        const reactiveTurnId = yield* Deferred.await(secondTurnStarted);
        expect(reactiveTurnId).toBeDefined();

        const steerResult = yield* adapter
          .sendTurn({
            threadId,
            input: "Switch model while reactive",
            messageId: MessageId.make("auth-rsc-2"),
            modelSelection: { instanceId, model: "gemini-flash-low" },
            liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: reactiveTurnId! },
          })
          .pipe(Effect.result);
        expect(steerResult._tag).toBe("Failure");

        // An immediate non-steer sendTurn while 401 recovery is queued must be rejected
        // cleanly instead of overwriting `context.active` and orphaning the reactive turn.
        const racingTurnResult = yield* adapter
          .sendTurn({
            threadId,
            input: "Racing non-steer turn",
            messageId: MessageId.make("auth-rsc-3"),
          })
          .pipe(Effect.result);
        expect(racingTurnResult._tag).toBe("Failure");

        // The reactive turn must enter 401 recovery instead of falsely completing on the steer failure.
        yield* Deferred.await(second);

        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "completed"]);
        expect(
          events.filter(
            (e) =>
              e.type === "session.state.changed" &&
              e.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX),
          ),
        ).toHaveLength(1);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("Waiting before steer.REACTIVE_STEER_CONFIG_401_RECOVERED");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "re-arms reactive settle after a non-401 applySessionConfiguration steer failure on a live process",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("auth-reactive-steer-non401-config-error");
        const { events, first, second, secondTurnStarted, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "Run background job",
          messageId: MessageId.make("non401-steer-1"),
        });
        yield* Deferred.await(first);

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "finish-reactive-steer-edge"), ""),
        );
        yield* Deferred.await(taskCompleted);
        const reactiveTurnId = yield* Deferred.await(secondTurnStarted);
        expect(reactiveTurnId).toBeDefined();

        const steerResult = yield* adapter
          .sendTurn({
            threadId,
            input: "Bad config steer",
            messageId: MessageId.make("non401-steer-2"),
            modelSelection: { instanceId, model: "gemini-flash-low" },
            liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: reactiveTurnId! },
          })
          .pipe(Effect.result);
        expect(steerResult._tag).toBe("Failure");

        // Reactive turn must NOT stay wedged running; its re-armed timer settles it cleanly.
        yield* Deferred.await(second);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "completed"]);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("Waiting before steer edge.REACTIVE_STILL_SETTLES");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "settles a reactive turn as failed instead of completed when the process crashes during steer config",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("auth-reactive-steer-proc-exit-after-config");
        const { events, first, second, secondTurnStarted, taskCompleted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        yield* adapter.sendTurn({
          threadId,
          input: "Run background job",
          messageId: MessageId.make("crash-steer-1"),
        });
        yield* Deferred.await(first);

        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(dir, "finish-reactive-steer-edge"), ""),
        );
        yield* Deferred.await(taskCompleted);
        const reactiveTurnId = yield* Deferred.await(secondTurnStarted);
        expect(reactiveTurnId).toBeDefined();

        const steerResult = yield* adapter
          .sendTurn({
            threadId,
            input: "Steer right as child dies",
            messageId: MessageId.make("crash-steer-2"),
            modelSelection: { instanceId, model: "gemini-flash-low" },
            liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: reactiveTurnId! },
          })
          .pipe(Effect.result);
        expect(steerResult._tag).toBe("Failure");

        yield* Deferred.await(second);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "failed"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "recovers cleanly in a single retry without stale-watcher or steer-cleanup corruption when stderr 401 trips during a steered config RPC",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("auth-401-steer-config-mid-turn-stderr", undefined, {
          maxAuthRetryAttempts: 3,
          authRetryDelayMs: () => 10,
        });
        const { events, first, toolStarted } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const turn = yield* adapter.sendTurn({
          threadId,
          input: "Start test run",
          messageId: MessageId.make("mid-stderr-1"),
        });
        yield* Deferred.await(toolStarted);

        const steerResult = yield* adapter
          .sendTurn({
            threadId,
            input: "Change model mid-turn",
            messageId: MessageId.make("mid-stderr-2"),
            modelSelection: { instanceId, model: "gemini-flash-low" },
            liveSteerTarget: { providerInstanceId: instanceId, activeTurnId: turn.turnId },
          })
          .pipe(Effect.result);
        expect(steerResult._tag).toBe("Failure");

        yield* Deferred.await(first);

        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed"]);
        // Exactly ONE retry (stale watcher / steer cleanup / slow SIGTERM must NOT re-poison proc2).
        expect(
          events.filter(
            (e) =>
              e.type === "session.state.changed" &&
              e.payload.reason?.startsWith(PROVIDER_OVERLOAD_RETRY_REASON_PREFIX),
          ),
        ).toHaveLength(1);
        expect(
          events
            .filter((e) => e.type === "content.delta")
            .map((e) => e.payload.delta)
            .join(""),
        ).toBe("MID_STEER_STDERR_401_SINGLE_RECOVERY");
        const spawns = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        );
        expect(spawns.trim().split("\n")).toHaveLength(2);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "closes the adapter scope cleanly without deadlocking when a starting process hits stderr 401 and exits slowly on SIGTERM",
    () =>
      Effect.gen(function* () {
        const f = yield* Effect.acquireRelease(
          Effect.promise(() => fixture("auth-401-handshake-stderr-slow-sigterm")),
          (f) => Effect.promise(f.cleanup),
        );
        const adapterScope = yield* Scope.make();
        const adapter = yield* program(f.binaryPath, f.dir, f.dir, {
          maxAuthRetryAttempts: 2,
          authRetryDelayMs: () => 50,
        }).pipe(Scope.provide(adapterScope));

        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
        const sendFiber = yield* adapter
          .sendTurn({
            threadId,
            input: "Trigger handshake stderr 401",
            messageId: MessageId.make("scope-close-401-1"),
          })
          .pipe(Effect.result, Effect.forkChild);

        const childPidText = yield* waitForMarkerFile(f.dir, "sigterm-received");
        expect(childPidText.trim().length).toBeGreaterThan(0);

        // Interrupting supervisorFiber mid-Scope.close via adapter scope shutdown
        // must finish child cleanup, resolve closedDone, and never deadlock stopAll().
        const closed = yield* Scope.close(adapterScope, Exit.void).pipe(
          Effect.timeoutOption("5 seconds"),
        );
        expect(Option.isSome(closed)).toBe(true);
        yield* Fiber.await(sendFiber);

        const childPid = Number(childPidText);
        expect(Number.isSafeInteger(childPid)).toBe(true);
        const stillAlive = yield* Effect.sync(() => {
          try {
            process.kill(childPid, 0);
            return true;
          } catch {
            return false;
          }
        });
        expect(stillAlive).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "recycleWarmSessions closes idle ACP processes immediately and resumes on a fresh process for the next turn",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("success");
        const { events, first, second } = yield* observe(adapter);
        yield* adapter.startSession({ threadId, runtimeMode: "full-access" });

        yield* adapter.sendTurn({ threadId, input: "first turn on old account" });
        yield* Deferred.await(first);

        const argsBeforeRecycle = (yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        ))
          .trim()
          .split("\n");
        expect(argsBeforeRecycle).toHaveLength(1);

        // Recycle while idle: closes the warm process without dropping the session cursor.
        yield* adapter.recycleWarmSessions();
        const sessions = yield* adapter.listSessions();
        expect(sessions[0]?.resumeCursor).toEqual({ conversationId: "native-conversation" });

        yield* adapter.sendTurn({ threadId, input: "second turn on new account" });
        yield* Deferred.await(second);

        const argsAfterRecycle = (yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        ))
          .trim()
          .split("\n");
        expect(argsAfterRecycle).toHaveLength(2);

        const rpcLog = (yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "rpc.jsonl"), "utf8"),
        ))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string });
        expect(rpcLog.some((entry) => entry.method === "session/close")).toBe(true);
        expect(rpcLog.some((entry) => entry.method === "session/resume")).toBe(true);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "completed"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "recycleWarmSessions leaves an active turn running and recycles its ACP process as soon as the turn settles",
    () =>
      Effect.gen(function* () {
        const { adapter, dir } = yield* setup("approval");
        const { events, first, second } = yield* observe(adapter);
        const firstPermission = yield* Deferred.make<ApprovalRequestId>();
        const secondPermission = yield* Deferred.make<ApprovalRequestId>();
        let permissionCount = 0;
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((raw) =>
            Effect.gen(function* () {
              const decoded = decode(raw);
              if (decoded.type === "request.opened" && decoded.requestId) {
                permissionCount += 1;
                const reqId = ApprovalRequestId.make(decoded.requestId);
                if (permissionCount === 1) yield* Deferred.succeed(firstPermission, reqId);
                else if (permissionCount === 2) yield* Deferred.succeed(secondPermission, reqId);
              }
            }),
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        yield* adapter.startSession({ threadId, runtimeMode: "approval-required" });

        yield* adapter.sendTurn({ threadId, input: "in-flight turn during switch" });
        const requestId = yield* Deferred.await(firstPermission);

        // Account switch while turn 1 is waiting on approval: must NOT interrupt turn 1.
        yield* adapter.recycleWarmSessions();
        yield* adapter.respondToRequest(threadId, requestId, "accept");
        yield* Deferred.await(first);

        // Turn 2 must spawn a fresh ACP process with session/resume instead of reusing spawn 1.
        yield* adapter.sendTurn({ threadId, input: "turn after active recycle" });
        const secondRequestId = yield* Deferred.await(secondPermission);
        yield* adapter.respondToRequest(threadId, secondRequestId, "accept");
        yield* Deferred.await(second);

        const argsLines = (yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "args.jsonl"), "utf8"),
        ))
          .trim()
          .split("\n");
        expect(argsLines).toHaveLength(2);
        const rpcLog = (yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(dir, "rpc.jsonl"), "utf8"),
        ))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string });
        expect(rpcLog.some((entry) => entry.method === "session/resume")).toBe(true);
        expect(
          events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state),
        ).toEqual(["completed", "completed"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.live.skipIf(process.env.SOLLA_TEST_LIVE_AGY !== "1")(
  "keeps a real Antigravity ACP conversation warm across turns, live steering, and cancel with zero server restart notices",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-live-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const adapter = yield* makeAntigravityAdapter({
        instanceId,
        binaryPath: "/opt/homebrew/bin/agy",
        cwd: dir,
        environment: process.env,
      });
      const { events, first, second, third, toolStarted } = yield* observe(adapter);
      yield* adapter.startSession({
        threadId,
        runtimeMode: "full-access",
        modelSelection: { instanceId, model: "gemini-3.8-flash-low" },
      });
      // Turn 1: establish context
      yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("live-one"),
        input: "Remember the codeword COPPER614. Reply only: remembered. Do not use tools.",
      });
      yield* Deferred.await(first);
      const session = (yield* adapter.listSessions())[0];
      const nativeId = (session?.resumeCursor as { conversationId?: string } | undefined)
        ?.conversationId;
      expect(nativeId).toEqual(expect.any(String));

      // Turn 2: run a short command and steer it mid-turn on the same warm process!
      const turn2 = yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("live-two"),
        input: "Run `sleep 2 && echo FIRST` using run_command, then say DONE1.",
      });
      yield* Deferred.await(toolStarted);
      yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("live-steer"),
        input: "Also include the codeword I gave you earlier in your reply.",
        liveSteerTarget: {
          providerInstanceId: instanceId,
          activeTurnId: turn2.turnId,
        },
      });
      yield* Deferred.await(second);

      // Turn 3: cancel a running turn via session/cancel, then verify warm reuse.
      yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("live-three"),
        input: "Reply with the word WARM_OK only. Do not use tools.",
      });
      yield* Deferred.await(third);

      expect(events.filter((e) => e.type === "turn.completed").map((e) => e.payload.state)).toEqual(
        ["completed", "completed", "completed"],
      );
      const fullText = events
        .filter((e) => e.type === "content.delta")
        .map((e) => e.payload.delta)
        .join("");
      expect(fullText).toContain("COPPER614");
      expect(fullText).toContain("WARM_OK");

      // Verify zero server-restart notices were injected into AGY's native transcript!
      if (nativeId && process.env.HOME) {
        const transcriptPath = NodePath.join(
          process.env.HOME,
          ".gemini",
          "antigravity-cli",
          "brain",
          nativeId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        const transcript = yield* Effect.promise(() => NodeFSP.readFile(transcriptPath, "utf8"));
        expect(transcript).not.toContain("due to server restart");
      }
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(NodeServices.layer)),
  60_000,
);

it.live.skipIf(process.env.SOLLA_TEST_LIVE_AGY !== "1")(
  "tracks a real Antigravity background command across turn boundaries and delivers its reactive wakeup turn",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-agy-live-bg-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const adapter = yield* makeAntigravityAdapter({
        instanceId,
        binaryPath: "/opt/homebrew/bin/agy",
        cwd: dir,
        environment: process.env,
      });
      const { events, first, second, taskStarted, taskCompleted } = yield* observe(adapter);
      yield* adapter.startSession({
        threadId,
        runtimeMode: "full-access",
        modelSelection: { instanceId, model: "gemini-3.8-flash-low" },
      });
      yield* adapter.sendTurn({
        threadId,
        messageId: MessageId.make("live-bg-1"),
        input:
          "Run `sleep 3 && echo BG_PROBE_OK` using run_command with WaitMsBeforeAsync: 500. While it runs in the background, end your turn right away with one short sentence saying you are waiting for it. When it finishes and wakes you up, reply with BG_WAKEUP_CONFIRMED.",
      });
      yield* Deferred.await(first);
      const startedTaskId = yield* Deferred.await(taskStarted);
      expect(String(startedTaskId)).toMatch(/^agy-task:/);

      const completedTaskId = yield* Deferred.await(taskCompleted);
      expect(completedTaskId).toBe(startedTaskId);

      // Wait for AGY's reactive wakeup turn to settle automatically.
      yield* Deferred.await(second);
      const fullText = events
        .filter((e) => e.type === "content.delta")
        .map((e) => e.payload.delta)
        .join("");
      expect(fullText).toContain("BG_WAKEUP_CONFIRMED");
      expect((yield* adapter.listSessions())[0]?.activeBackgroundTaskCount).toBe(0);
      yield* adapter.stopSession(threadId);
    }).pipe(Effect.provide(NodeServices.layer)),
  60_000,
);
