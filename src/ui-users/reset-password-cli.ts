import "dotenv/config";

import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

// Only the questions and the result belong on this terminal, not the service's info logging.
process.env.LOG_LEVEL = "error";

import { AppConfigModule } from "../config.module";
import { DatabaseModule } from "../database.module";
import { ObservabilityModule } from "../observability/observability.module";
import { ask, askHidden, openPrompt } from "../setup/prompt";
import type { UiUserDto } from "./dto/ui-user.dto";
import { MIN_PASSWORD_LENGTH } from "./password";
import { UiUsersModule } from "./ui-users.module";
import { UiUsersService } from "./ui-users.service";

/**
 * Only what accounts need, not `AppModule`: this runs beside the live service, and booting the
 * whole application would start a second set of its timers and startup work.
 */
@Module({ imports: [AppConfigModule, DatabaseModule, ObservabilityModule, UiUsersModule] })
class ResetPasswordModule {}

const MAX_USERS_LISTED = 200;

/**
 * "Forgot password" for the admin UI: `dpm-custody reset-password [username]`.
 *
 * There is no email to send a link to, so the proof is access to the server this runs on. The
 * password is asked for rather than taken as an argument, which shell history and `ps` would show.
 */
async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(ResetPasswordModule, { logger: false });
  const io = openPrompt();
  try {
    const service = app.get(UiUsersService);
    const { items } = await service.list(MAX_USERS_LISTED, 0);
    if (items.length === 0) {
      throw new Error('There is no login yet. Create one with "./dpm-custody setup".');
    }
    const user = findUser(items, process.argv[2] ?? (await chooseUsername(io, items)));
    console.log(`Setting a new password for ${user.username} (${user.role}).`);
    const password = await askHidden(
      io,
      `New password (at least ${MIN_PASSWORD_LENGTH} characters): `,
    );
    if ((await askHidden(io, "New password again: ")) !== password) {
      throw new Error("The two passwords are not the same. Nothing was changed.");
    }
    await service.resetForgottenPassword(user.username, password);
    console.log(`✓ Password changed. ${user.username} was signed out everywhere.`);
    console.log("  If sign-in says there were too many failed attempts, wait 15 minutes.");
  } finally {
    io.close();
    await app.close();
  }
}

async function chooseUsername(
  io: ReturnType<typeof openPrompt>,
  users: UiUserDto[],
): Promise<string> {
  if (users.length === 1) return (users[0] as UiUserDto).username;
  console.log(`Logins: ${users.map((user) => user.username).join(", ")}`);
  return ask(io, "Username: ");
}

function findUser(users: UiUserDto[], username: string): UiUserDto {
  const wanted = username.trim().toLowerCase();
  const user = users.find((candidate) => candidate.username.toLowerCase() === wanted);
  if (!user) throw new Error(`No login is named "${username}".`);
  // A new password would not let them in, and enabling an account is an owner's decision.
  if (user.status !== "active") {
    throw new Error(`${user.username} is disabled. An owner can enable it under Users.`);
  }
  return user;
}

main().catch((err: unknown) => {
  console.error(`✕ ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
