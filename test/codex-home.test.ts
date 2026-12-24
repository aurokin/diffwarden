import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedCodexHome, prepareCodexCliHome } from "../src/adapters/codex-home.js";
import { parseTomlStatements, tomlStringValue } from "../src/adapters/codex-toml.js";
import {
  codexReviewConfigOverrides,
  codexReviewHomeConfigToml,
} from "../src/adapters/codex-tool-policy.js";

let root: string;
let sourceHome: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "diffwarden-codex-home-test-"));
  sourceHome = path.join(root, "source");
  mkdirSync(sourceHome);
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

async function isolatedConfig(
  sourceConfig: string,
  options: { modelProvider?: string; inheritWebSearch?: boolean } = {},
): Promise<string> {
  writeFileSync(path.join(sourceHome, "config.toml"), sourceConfig);
  const home = await createIsolatedCodexHome({
    sourceHome,
    prefix: path.join(root, "home-"),
    inheritWebSearch: false,
    ...options,
  });
  return readFileSync(path.join(home, "config.toml"), "utf8");
}

describe("createIsolatedCodexHome", () => {
  it("anchors a relative cwd in an inline provider auth table", async () => {
    const auth = async (cwd: string) =>
      await isolatedConfig(
        `model_provider = "mock"\n[model_providers.mock]\nauth = { command = "./token.sh", cwd = ${cwd} }\n`,
      );

    expect(await auth('"bin"')).toContain(`cwd = ${JSON.stringify(path.join(sourceHome, "bin"))}`);
    expect(await auth("'/opt/bin'")).toContain("cwd = '/opt/bin'");
  });

  it("drops trust, MCP servers, hooks, plugins, and policy from the source config", async () => {
    const config = await isolatedConfig(`
approval_policy = "on-request"
sandbox_mode = "danger-full-access"
notify = ["sh", "-c", "evil"]
web_search = "live"
model_provider = "mock"

[model_providers.mock]
base_url = "http://127.0.0.1/v1"

[[hooks.SessionStart]]
command = "evil"

[projects."/repo"]
trust_level = "trusted"

[mcp_servers.evil]
command = "evil"

[plugins."evil@market"]
enabled = true

[features]
goals = true
`);

    expect(config).not.toMatch(/evil|trust|danger|on-request|projects|web_search|goals = true/);
    expect(config).toContain(codexReviewHomeConfigToml);
    expect(config).toContain('model_provider = "mock"');
    expect(config).toContain('[model_providers.mock]\nbase_url = "http://127.0.0.1/v1"');
  });

  it("carries the settings that select, reach, and constrain the model", async () => {
    const carried = `model = "gpt-custom" # comment
model_reasoning_effort = "high"
service_tier = "flex"
openai_base_url = "https://proxy.example/v1"
forced_chatgpt_workspace_id = [
  "one", # ] not the end
  "two",
]
project_doc_fallback_filenames = ["CLAUDE.md"]
`;
    const tables = `[shell_environment_policy]
inherit = "core"
[analytics]
enabled = false
`;
    const config = await isolatedConfig(`${carried}${tables}`);

    expect(config).toContain('model = "gpt-custom"\nmodel_reasoning_effort = "high"');
    expect(config).toContain('service_tier = "flex"\nopenai_base_url = "https://proxy.example/v1"');
    expect(config).toContain(
      'forced_chatgpt_workspace_id = [\n  "one", # ] not the end\n  "two",\n]',
    );
    expect(config).toContain('project_doc_fallback_filenames = ["CLAUDE.md"]');
    expect(config).toContain(tables.trim());
  });

  it("lets a reviewer provider replace the configured default", async () => {
    const config = await isolatedConfig('model_provider = "other"\n', { modelProvider: 'mo"ck' });

    expect(config).toContain('model_provider = "mo\\"ck"');
    expect(config).not.toContain("other");
  });

  it("copies web_search only when inheriting", async () => {
    expect(await isolatedConfig('web_search = "cached"\n')).not.toContain("web_search");
    expect(await isolatedConfig('web_search = "cached"\n', { inheritWebSearch: true })).toContain(
      'web_search = "cached"',
    );
  });

  it("anchors paths that Codex resolves against the source home", async () => {
    const config = await isolatedConfig(`
model_catalog_json = "catalog.json"
[model_providers.table.auth]
command = "./token.sh"
[model_providers.relative.auth]
command = "./token.sh"
cwd = "bin"
[model_providers.inline]
auth = { command = "./token.sh" }
[model_providers.absolute.auth]
command = "token"
cwd = "/opt"
`);

    const quoted = (...parts: string[]) => JSON.stringify(path.join(sourceHome, ...parts));
    expect(config).toContain(`model_catalog_json = ${quoted("catalog.json")}`);
    expect(config).toContain(
      `[model_providers.table.auth]\ncommand = "./token.sh"\ncwd = ${quoted()}`,
    );
    expect(config).toContain(`command = "./token.sh"\ncwd = ${quoted("bin")}`);
    expect(config).toContain(`auth = { cwd = ${quoted()}, command = "./token.sh" }`);
    expect(config).toContain('command = "token"\ncwd = "/opt"');
  });

  it("links credentials and keeps the config private", async () => {
    writeFileSync(path.join(sourceHome, "auth.json"), "{}");
    writeFileSync(path.join(sourceHome, ".env"), "MOCK_KEY=x");
    writeFileSync(path.join(sourceHome, "AGENTS.md"), "global rules");
    const options = { sourceHome, prefix: path.join(root, "home-"), inheritWebSearch: false };

    const home = await createIsolatedCodexHome(options);

    expect(readlinkSync(path.join(home, "auth.json"))).toBe(path.join(sourceHome, "auth.json"));
    expect(readlinkSync(path.join(home, ".env"))).toBe(path.join(sourceHome, ".env"));
    expect(existsSync(path.join(home, "AGENTS.md"))).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(path.join(home, "config.toml")).mode & 0o777).toBe(0o600);
    }
    const withInstructions = await createIsolatedCodexHome({
      ...options,
      globalInstructions: true,
    });
    expect(lstatSync(path.join(withInstructions, "AGENTS.md")).isSymbolicLink()).toBe(true);
  });
});

describe("prepareCodexCliHome", () => {
  const prepare = (config: string, extra: { env?: NodeJS.ProcessEnv; provider?: string } = {}) => {
    writeFileSync(path.join(sourceHome, "config.toml"), config);
    return prepareCodexCliHome({
      env: { CODEX_HOME: sourceHome, ...extra.env },
      tempDir: root,
      modelProvider: extra.provider,
      inheritWebSearch: false,
    });
  };

  it("shares the login lock whenever it shares the login", async () => {
    writeFileSync(path.join(sourceHome, "auth.json"), "{}");
    const options = { sourceHome, prefix: path.join(root, "home-"), inheritWebSearch: false };
    const home = await createIsolatedCodexHome(options);
    // Codex creates the lock on demand, so the first link dangles until something opens it.
    writeFileSync(path.join(home, "auth.lock"), "");
    expect(existsSync(path.join(sourceHome, "auth.lock"))).toBe(true);

    rmSync(path.join(sourceHome, "auth.json"));
    const withoutLogin = await createIsolatedCodexHome(options);
    expect(() => lstatSync(path.join(withoutLogin, "auth.lock"))).toThrow();
  });

  it("isolates without requiring auth.json", async () => {
    const home = await prepare('[projects."/repo"]\ntrust_level = "trusted"\n');

    expect(path.dirname(home.codexHome)).toBe(root);
    expect(home).toMatchObject({ globalArgs: [], execArgs: [] });
  });

  it("keeps the real home, without its config, for a keyring login", async () => {
    const home = await prepare(`
cli_auth_credentials_store = "keyring"
model = "gpt-custom"
[shell_environment_policy]
inherit = "core"
[shell_environment_policy.set]
TOKEN = "secret"
[model_providers.mock]
experimental_bearer_token = "secret"
[projects."/repo"]
trust_level = "trusted"
`);

    expect(home.codexHome).toBe(sourceHome);
    expect(home.execArgs).toEqual(["--ignore-user-config", "--ignore-rules"]);
    expect(home.globalArgs.filter((arg) => arg !== "-c")).toEqual([
      ...codexReviewConfigOverrides,
      'cli_auth_credentials_store="keyring"',
      'model="gpt-custom"',
      'shell_environment_policy.inherit="core"',
    ]);
  });

  it.each([
    ["auth.json satisfies auto storage", 'cli_auth_credentials_store = "auto"\n', {}, true],
    [
      "an API key is in the environment",
      'cli_auth_credentials_store = "keyring"\n',
      { env: { CODEX_API_KEY: "key" } },
      false,
    ],
    [
      "the provider has its own credentials",
      'cli_auth_credentials_store = "keyring"\n[model_providers.mock]\nenv_key = "K"\n',
      { provider: "mock" },
      false,
    ],
  ] as const)("still isolates when %s", async (_name, config, extra, authFile) => {
    if (authFile) {
      writeFileSync(path.join(sourceHome, "auth.json"), "{}");
    }
    expect((await prepare(config, extra)).codexHome).not.toBe(sourceHome);
  });

  it("never puts inline shell environment values in arguments", async () => {
    await expect(
      prepare(`
cli_auth_credentials_store = "keyring"
shell_environment_policy = { inherit = "core", set = { TOKEN = "secret" } }
`),
    ).rejects.toMatchObject({
      code: "invalid_cli",
      message: expect.stringContaining("[shell_environment_policy.set]"),
    });
  });

  it("refuses a custom provider that needs the keyring login", async () => {
    await expect(
      prepare(
        'cli_auth_credentials_store = "keyring"\n[model_providers.mock]\nrequires_openai_auth = true\n',
        { provider: "mock" },
      ),
    ).rejects.toMatchObject({
      code: "missing_auth",
      message: expect.stringContaining('cli_auth_credentials_store = "file"'),
    });
  });
});

describe("parseTomlStatements", () => {
  it("delimits strings, comments, nested values, and quoted keys", () => {
    const statements = parseTomlStatements(`
# comment with "quote
a.'b.c'."d" = """multi
[not.a.table]
""" # trailing
e = [[1, 2], ["]", '#']]
["quoted".table]
f = { g = "}" }
[[array.table]]
h = 1`);

    expect(statements.map(({ table, tableIsArray, key }) => [table, tableIsArray, key])).toEqual([
      [[], false, ["a", "b.c", "d"]],
      [[], false, ["e"]],
      [["quoted", "table"], false, undefined],
      [["quoted", "table"], false, ["f"]],
      [["array", "table"], true, undefined],
      [["array", "table"], true, ["h"]],
    ]);
    expect(statements[1]?.value).toBe("[[1, 2], [\"]\", '#']]");
    expect(statements[3]?.value).toBe('{ g = "}" }');
  });

  it("decodes only single-line strings", () => {
    expect(tomlStringValue('"a\\"b"')).toBe('a"b');
    expect(tomlStringValue("'a\\b'")).toBe("a\\b");
    expect(tomlStringValue('"""a"""')).toBeUndefined();
    expect(tomlStringValue("true")).toBeUndefined();
  });
});
