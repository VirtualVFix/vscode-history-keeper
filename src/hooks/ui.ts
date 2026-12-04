// Every prompt, picker and message of section B, behind one object so integration tests can replace each of them.
import { window, type InputBoxOptions, type QuickPickItem, type QuickPickOptions } from 'vscode';

/** Prompts and messages. Tests swap single fields and restore them afterwards. */
export interface HooksUi {
  /** A modal question with one action button. True when the user picked `action`, false on Cancel or Escape. */
  confirm(message: string, detail: string | undefined, action: string): Thenable<boolean>;
  /** A question with several buttons. Undefined when dismissed. `modal` blocks the window, like `confirm`. */
  ask<T extends string>(message: string, modal: boolean, detail: string | undefined, actions: readonly T[]): Thenable<T | undefined>;
  /** A QuickPick. Undefined on Escape. */
  pick<T extends QuickPickItem>(items: readonly T[], options: QuickPickOptions): Thenable<T | undefined>;
  /** An input box. Undefined on Escape. */
  input(options: InputBoxOptions): Thenable<string | undefined>;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** The real prompts. */
export function createDefaultUi(): HooksUi {
  return {
    async confirm(message, detail, action) {
      const answer = await window.showWarningMessage(message, { modal: true, ...(detail ? { detail } : {}) }, action);
      return answer === action;
    },
    ask(message, modal, detail, actions) {
      return window.showInformationMessage(message, { modal, ...(detail ? { detail } : {}) }, ...actions);
    },
    pick(items, options) {
      return window.showQuickPick(items, options);
    },
    input(options) {
      return window.showInputBox(options);
    },
    info(message) {
      void window.showInformationMessage(message);
    },
    warn(message) {
      void window.showWarningMessage(message);
    },
    error(message) {
      void window.showErrorMessage(message);
    },
  };
}
