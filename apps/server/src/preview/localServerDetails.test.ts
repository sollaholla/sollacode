import { describe, expect, it } from "vite-plus/test";

import {
  describeLocalServer,
  maskSecrets,
  parseLsofCwd,
  parsePsArgs,
  parsePsThreadTags,
  parseWindowsCommandLines,
  splitCommandLine,
} from "./localServerDetails.ts";

const HOME = "/Users/alex";

function describe_(processName: string, commandLine: string | null, cwd: string | null = null) {
  return describeLocalServer({ processName, commandLine, cwd, home: HOME });
}

describe("describeLocalServer", () => {
  it("names a node script by its file and project folder", () => {
    expect(
      describe_("node", "/opt/homebrew/bin/node /Users/alex/Projects/atlas-map/scripts/serve.mjs"),
    ).toMatchObject({
      label: "serve",
      project: "atlas-map",
      command: "node ~/Projects/atlas-map/scripts/serve.mjs",
    });
  });

  it("names a package binary and the project above node_modules", () => {
    const details = describe_(
      "node",
      "node node_modules/.bin/vite --host 127.0.0.1 --port 8981",
      "/Users/alex/Projects/harbor/web",
    );
    expect(details.label).toBe("Vite");
    expect(details.project).toBe("harbor");
    expect(details.command).toBe("node node_modules/.bin/vite --host ••• --port 8981");
  });

  it("finds packages run from an npx cache", () => {
    const details = describe_(
      "node",
      "node /Users/alex/.npm/_npx/4f1a/node_modules/serve-sim/dist/cli.js 1234",
      "/Users/alex/Projects/harbor",
    );
    expect(details.label).toBe("Simulator stream");
  });

  it("drops the scope from a package name", () => {
    const details = describe_(
      "node",
      "node /work/harbor/node_modules/.pnpm/@acme+dev-kit@1.0.0/node_modules/@acme/dev-kit/dist/cli.js dev",
      "/work/harbor",
    );
    expect(details).toMatchObject({ label: "dev-kit", project: "harbor", system: false });
  });

  it("marks the operating system's own services", () => {
    expect(
      describe_(
        "ControlCenter",
        "/System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter",
      ).system,
    ).toBe(true);
    expect(describe_("rapportd", "/usr/libexec/rapportd").system).toBe(true);
    expect(describe_("svchost", null).system).toBe(true);
    expect(
      describeLocalServer({
        processName: "svchost",
        commandLine: "C:\\Windows\\system32\\svchost.exe -k RPCSS -p",
        cwd: null,
        home: null,
      }).system,
    ).toBe(true);
    // A person's own SSH server and tools are theirs to stop.
    expect(describe_("sshd", "sshd: /usr/sbin/sshd -f /Users/alex/.ssh/sshd_config").system).toBe(
      false,
    );
    expect(describe_("node", "/opt/homebrew/bin/node serve.mjs").system).toBe(false);
  });

  it("names a Python module and the folder it serves", () => {
    const details = describe_(
      "Python",
      "/Library/Frameworks/Python.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -m http.server 8931 --bind 127.0.0.1 --directory /Users/alex/Music/mixtape/share",
      "/",
    );
    expect(details.label).toBe("Python file server");
    expect(details.project).toBe("share");
    expect(details.command).toBe(
      "Python -m http.server 8931 --bind ••• --directory ~/Music/mixtape/share",
    );
  });

  it("uses the working folder for a relative Python script", () => {
    const details = describe_(
      "Python",
      "/usr/local/bin/python3 -u bot/dashboard.py 127.0.0.1 8790",
      "/Users/alex/agents/ledger-watch",
    );
    expect(details).toMatchObject({ label: "dashboard", project: "ledger-watch" });
  });

  it("explains system processes by what they do", () => {
    expect(
      describe_(
        "ControlCenter",
        "/System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter",
      ).label,
    ).toBe("AirPlay Receiver");
    expect(describe_("adb", "adb -L tcp:5037 fork-server server --reply-fd 4").label).toBe(
      "Android Debug Bridge",
    );
  });

  it("keeps an app path with spaces together", () => {
    const details = describe_(
      "Solla Code",
      "/Applications/Solla Code.app/Contents/MacOS/Solla Code --auto-resume",
    );
    expect(details.command).toBe("Solla Code --auto-resume");
    expect(details.label).toBeNull();
  });

  it("reads quoted Windows command lines", () => {
    const details = describeLocalServer({
      processName: "node",
      commandLine:
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alex\\harbor\\node_modules\\vite\\bin\\vite.js" --port 5173',
      cwd: null,
      home: "C:\\Users\\alex",
    });
    expect(details.label).toBe("Vite");
    expect(details.project).toBe("harbor");
    expect(details.command).toBe("node ~\\harbor\\node_modules\\vite\\bin\\vite.js --port 5173");
  });

  it("does not name the home folder as a project", () => {
    expect(describe_("node", "node server.js", HOME).project).toBeNull();
  });

  it("names package-manager scripts", () => {
    expect(describe_("npm", "npm run dev").label).toBe("npm run dev");
  });

  it("falls back to the folder when the command line is unreadable", () => {
    expect(describe_("node", null, "/Users/alex/Projects/harbor")).toEqual({
      system: false,
      label: null,
      project: "harbor",
      command: null,
    });
  });
});

describe("maskSecrets", () => {
  it("masks values that look like secrets, IP addresses, and emails", () => {
    expect(
      maskSecrets([
        "--token",
        "abc",
        "--api-key=xyz",
        "AUTH_TOKEN=s3cret",
        "https://user:pass@example.test/db",
        "--host",
        "100.64.1.2",
        "--bind=192.168.1.5",
        "--listen",
        "[::1]:3000",
        "--ipv6",
        "fe80::1",
        "http://10.0.0.5:8080/api",
        "--email",
        "work@example.com",
        "--port",
        "80",
      ]),
    ).toEqual([
      "--token",
      "•••",
      "--api-key=•••",
      "AUTH_TOKEN=•••",
      "https://•••@example.test/db",
      "--host",
      "•••",
      "--bind=•••",
      "--listen",
      "[•••]:3000",
      "--ipv6",
      "•••",
      "http://•••:8080/api",
      "--email",
      "•••@•••",
      "--port",
      "80",
    ]);
  });

  it("masks URL query secrets, fragment tokens, inline Bearer headers, and bare token prefixes", () => {
    const fakeApiKey = ["sk", "test", "0".repeat(20)].join("-");
    const fakeClassicPat = ["ghp", "0".repeat(36)].join("_");
    const fakeFinePat = ["github", "pat", "0".repeat(28)].join("_");
    const fakeBotToken = ["xoxb", "0".repeat(10), "0".repeat(10)].join("-");
    const fakeJwt = ["eyJhbGciOiJub25lIn0", "eyJzdWIiOiJ0ZXN0In0", "c2lnbmF0dXJlMTIzNA"].join(".");
    expect(
      maskSecrets([
        "https://api.example.test/hook?token=abc123&mode=fast&api_key=xyz789&secret=s1&password=p1&key=k1#access_token=frag1",
        "Authorization: Bearer top-secret-value",
        fakeApiKey,
        fakeClassicPat,
        fakeFinePat,
        fakeBotToken,
        fakeJwt,
        "--config=vite.config.ts",
      ]),
    ).toEqual([
      "https://api.example.test/hook?token=•••&mode=fast&api_key=•••&secret=•••&password=•••&key=•••#access_token=•••",
      "Authorization: Bearer •••",
      "•••",
      "•••",
      "•••",
      "•••",
      "•••",
      "--config=vite.config.ts",
    ]);
  });

  it("masks unquoted split Bearer/Authorization header arguments and single-component URL credentials", () => {
    expect(
      maskSecrets([
        "curl",
        "-H",
        "Authorization:",
        "Bearer",
        "supersecret123",
        "https://api.example.test",
        "-H",
        "Authorization:",
        "rawtoken456",
        "redis-cli",
        "-u",
        "redis://mysecret@redis:6379",
      ]),
    ).toEqual([
      "curl",
      "-H",
      "Authorization:",
      "Bearer",
      "•••",
      "https://api.example.test",
      "-H",
      "Authorization:",
      "•••",
      "redis-cli",
      "-u",
      "redis://•••@redis:6379",
    ]);
  });

  it("masks quoted sensitive headers, curl basic auth, single-quoted tokens, and bare xAI/Google keys while preserving python -u", () => {
    const xaiKey = ["xai", "a".repeat(24)].join("-");
    const googleKey = ["AIza", "B".repeat(28)].join("");
    expect(
      maskSecrets(
        splitCommandLine(
          `curl -H "Cookie: session=super-secret" -H 'X-API-Key: top-secret-val' --header="Authorization: Bearer tok123" -u admin:pass123 --user alice:pw456 --key=${xaiKey} ${googleKey} https://api.example.test`,
        ),
      ),
    ).toEqual([
      "curl",
      "-H",
      "Cookie: •••",
      "-H",
      "X-API-Key: •••",
      "--header=Authorization: Bearer •••",
      "-u",
      "•••",
      "--user",
      "•••",
      "--key=•••",
      "•••",
      "https://api.example.test",
    ]);
    expect(maskSecrets(splitCommandLine("python3 -u bot/dashboard.py"))).toEqual([
      "python3",
      "-u",
      "bot/dashboard.py",
    ]);
  });
});

describe("parsers", () => {
  it("splits quoted words", () => {
    expect(splitCommandLine(' "a b" c  "" d')).toEqual(["a b", "c", "", "d"]);
  });

  it("reads ps, lsof and Windows output", () => {
    expect(parsePsArgs("  622 /usr/libexec/rapportd\n1197 node serve.mjs --port 1\n")).toEqual(
      new Map([
        [622, "/usr/libexec/rapportd"],
        [1197, "node serve.mjs --port 1"],
      ]),
    );
    expect(parseLsofCwd("p1197\nfcwd\nn/Users/alex/app\np1203\nfcwd\nn/\n")).toEqual(
      new Map([
        [1197, "/Users/alex/app"],
        [1203, "/"],
      ]),
    );
    expect(parseWindowsCommandLines("12|node a.js\r\n13|\r\nbad\r\n")).toEqual(
      new Map([[12, "node a.js"]]),
    );
  });
});

describe("parsePsThreadTags", () => {
  it("reads the chat tag from each process's environment", () => {
    expect(
      parsePsThreadTags(
        [
          "  412 node vite.js PATH=/usr/bin SOLLA_THREAD_ID=thread-1 HOME=/Users/alex",
          "  413 node serve.mjs PATH=/usr/bin",
          // An argument that quotes the name loses to the environment after it.
          "  414 node echo.js SOLLA_THREAD_ID=fake HOME=/x SOLLA_THREAD_ID=thread-2",
          "  415 node a.js SOLLA_THREAD_ID=bad/value",
        ].join("\n"),
      ),
    ).toEqual(
      new Map([
        [412, "thread-1"],
        [414, "thread-2"],
      ]),
    );
  });
});
