// Where "Unpack and Turn Off" writes `storage.archive: off`: the scope the effective value comes from. No `vscode` import,
// so mocha tests it without VS Code.

/** The values of one setting in each scope, as `WorkspaceConfiguration.inspect` gives them. */
export interface ScopedValues {
  readonly globalValue?: unknown;
  readonly workspaceValue?: unknown;
  readonly workspaceFolderValue?: unknown;
}

/** A scope a setting can be written to. */
export type SettingScope = 'global' | 'workspace' | 'workspaceFolder';

/**
 * The scope whose value is the effective one: the most specific scope that sets a value, or `global` when only the
 * default applies. A value that is set counts, whatever its type: it is what the user wrote in that scope.
 */
export function scopeOfEffectiveValue(values: ScopedValues): SettingScope {
  if (values.workspaceFolderValue !== undefined) {
    return 'workspaceFolder';
  }
  return values.workspaceValue !== undefined ? 'workspace' : 'global';
}
