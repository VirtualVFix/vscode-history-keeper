// The one list of files the .vsix ships, shared by the packaging tests and the release guide's tests, so the
// guide's package inventory can't drift from what `vsce ls` prints.

/** Every file the .vsix ships, as `vsce ls` prints it, in default sort order. */
export const SHIPPED_FILES: readonly string[] = [
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  'ThirdPartyNotices.txt',
  'dist/extension.js',
  'images/activitybar.svg',
  'images/icon.png',
  'package.json',
];
