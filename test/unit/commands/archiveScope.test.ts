// Where "Unpack and Turn Off" writes `storage.archive: off`: the scope whose value is the effective one, from the values
// `WorkspaceConfiguration.inspect` gives for each scope.
import * as assert from 'node:assert/strict';
import { scopeOfEffectiveValue } from '../../../src/commands/archiveScope';

describe('scopeOfEffectiveValue', () => {
  it('picks the workspace folder when it sets a value, over the workspace and global ones', () => {
    assert.equal(scopeOfEffectiveValue({ globalValue: 'monthly', workspaceValue: 'monthly', workspaceFolderValue: 'monthly' }), 'workspaceFolder');
  });

  it('picks the workspace folder when only it sets a value', () => {
    assert.equal(scopeOfEffectiveValue({ workspaceFolderValue: 'monthly' }), 'workspaceFolder');
  });

  it('picks the workspace when it sets a value and the workspace folder does not, over the global one', () => {
    assert.equal(scopeOfEffectiveValue({ globalValue: 'monthly', workspaceValue: 'monthly' }), 'workspace');
  });

  it('picks global when only the global scope sets a value', () => {
    assert.equal(scopeOfEffectiveValue({ globalValue: 'monthly' }), 'global');
  });

  it('picks global when no scope sets a value and only the default applies', () => {
    assert.equal(scopeOfEffectiveValue({}), 'global');
  });

  it('counts a workspace folder value that is undefined as unset and picks the workspace', () => {
    assert.equal(scopeOfEffectiveValue({ globalValue: 'monthly', workspaceValue: 'monthly', workspaceFolderValue: undefined }), 'workspace');
  });

  it('counts workspace folder and workspace values that are undefined as unset and picks global', () => {
    assert.equal(scopeOfEffectiveValue({ globalValue: 'monthly', workspaceValue: undefined, workspaceFolderValue: undefined }), 'global');
  });

  it('counts a set value of the wrong type as set, since it is what the user wrote in that scope', () => {
    assert.equal(scopeOfEffectiveValue({ globalValue: 'monthly', workspaceFolderValue: 0 }), 'workspaceFolder');
  });

  it('counts an empty string as a set value of the workspace', () => {
    assert.equal(scopeOfEffectiveValue({ globalValue: 'monthly', workspaceValue: '' }), 'workspace');
  });
});
