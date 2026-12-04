// What each command module hands to `registerCommands`.

/** A command's code. It gets what VS Code passes the command: a tree row, a URI, a selection, or nothing. */
export type CommandHandler = (...args: unknown[]) => Promise<void>;

/** One command: its code, and what to call the action in "Couldn't <action>: <reason>" when it fails. */
export interface CommandSpec {
  readonly action: string;
  readonly run: CommandHandler;
}
