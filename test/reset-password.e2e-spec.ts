import { spawn } from "node:child_process";
import { join } from "node:path";

import { testEnv } from "../src/testing/env";
import { startHarness, type Harness } from "../src/testing/harness";
import { createTestDatabase, type TestDatabase } from "../src/testing/pg-test-db";

const OLD_PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a brand new long passphrase";
const ROOT = join(__dirname, "..");
const COMMAND_TIMEOUT_MS = 60_000;

/**
 * `dpm-custody reset-password`: the real command, in its own process, against the database a
 * running service is using.
 */
describe("reset-password command", () => {
  let database: TestDatabase;
  let harness: Harness;

  beforeAll(async () => {
    database = await createTestDatabase();
    harness = await startHarness({ DATABASE_URL: database.url });
    // The first test below relies on these being the only logins.
    await createUser("forgetful", "owner");
    await createUser("bystander", "viewer");
  });

  afterAll(async () => {
    await harness?.close();
    await database?.drop();
  });

  async function createUser(username: string, role: string): Promise<string> {
    const created = await harness.post("/v1/ui-users", {
      body: { username, password: OLD_PASSWORD, role },
    });
    expect(created.status).toBe(201);
    return created.body.id as string;
  }

  function login(username: string, password: string) {
    return harness.post("/v1/session/login", { apiKey: null, body: { username, password } });
  }

  function resetPassword(args: string[], answers: string[]) {
    return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["-r", "ts-node/register/transpile-only", "src/ui-users/reset-password-cli.ts", ...args],
        { cwd: ROOT, env: { ...process.env, ...testEnv({ DATABASE_URL: database.url }) } },
      );
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
      child.stdin.end(answers.map((answer) => `${answer}\n`).join(""));
    });
  }

  it(
    "replaces the password, signs the user out, and is audited",
    async () => {
      const before = await login("forgetful", OLD_PASSWORD);
      const cookie = String(before.headers["set-cookie"]).split(";")[0] as string;
      expect((await harness.get("/v1/session/me", { cookie })).status).toBe(200);

      // No username argument: with several logins it lists them and asks.
      const run = await resetPassword([], ["Forgetful", NEW_PASSWORD, NEW_PASSWORD]);
      expect(run.output).toContain("Logins: forgetful, bystander");
      expect(run.output).toContain("Password changed");
      expect(run.output).not.toContain(NEW_PASSWORD);
      expect(run.code).toBe(0);

      expect((await harness.get("/v1/session/me", { cookie })).status).toBe(401);
      expect((await login("forgetful", OLD_PASSWORD)).status).toBe(401);
      expect((await login("forgetful", NEW_PASSWORD)).status).toBe(200);
      expect((await login("bystander", OLD_PASSWORD)).status).toBe(200);

      const audit = await harness.get("/v1/audit", { query: { action: "user.update" } });
      expect(audit.body.items[0]).toMatchObject({
        outcome: "success",
        detail: { username: "forgetful", passwordReset: true, source: "server_command" },
      });
      expect(JSON.stringify(audit.body)).not.toContain(NEW_PASSWORD);
    },
    COMMAND_TIMEOUT_MS,
  );

  it(
    "changes nothing when the answers are not usable",
    async () => {
      const disabled = await createUser("switched-off", "viewer");
      await harness.patch(`/v1/ui-users/${disabled}`, { body: { status: "disabled" } });

      const [mismatch, short, unknown, off] = await Promise.all([
        resetPassword(["bystander"], [NEW_PASSWORD, "something else entirely"]),
        resetPassword(["bystander"], ["short", "short"]),
        resetPassword(["nobody"], []),
        resetPassword(["switched-off"], []),
      ]);
      expect(mismatch).toMatchObject({ code: 1, output: expect.stringMatching(/not the same/) });
      expect(short).toMatchObject({ code: 1, output: expect.stringMatching(/at least 12/) });
      expect(unknown).toMatchObject({
        code: 1,
        output: expect.stringMatching(/No login is named/),
      });
      expect(off).toMatchObject({ code: 1, output: expect.stringMatching(/is disabled/) });
      expect((await login("bystander", OLD_PASSWORD)).status).toBe(200);
    },
    COMMAND_TIMEOUT_MS,
  );
});
