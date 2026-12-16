/**
 * The install dialog asks YouEye AI the install's own question when AI Settings is on: with no model anywhere it says
 * so before Install, and offers "Install with AI off" or Settings → AI, instead of an install the box would refuse.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { installAIChoice, installAIGroupUsable, type InstallAIGroup } from '../src/lib/market/install-ai-settings';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const group = (id: string, models: number, extra: Partial<InstallAIGroup> = {}): InstallAIGroup =>
  ({ id, isDefault: false, enabledModelCount: models, status: models > 0 ? 'available' : 'empty', ...extra });

test('the dialog starts on a group that has a model, and knows when none has one', () => {
  // A fresh box: YouEye AI's default group, empty.
  assert.deepEqual(installAIChoice([group('default', 0, { isDefault: true })], 'default'), { groupId: 'default', noModel: true });
  assert.deepEqual(installAIChoice([], null), { groupId: '', noModel: true });
  // The default group has a model: it is picked.
  assert.deepEqual(installAIChoice([group('default', 2, { isDefault: true }), group('other', 1)], 'default'), { groupId: 'default', noModel: false });
  // The default group is empty but another has a model: that one, not a choice the box would refuse.
  assert.deepEqual(installAIChoice([group('default', 0, { isDefault: true }), group('other', 1)], 'default'), { groupId: 'other', noModel: false });
  // A degraded group with a model still serves; a group marked empty never does.
  assert.equal(installAIGroupUsable(group('d', 1, { status: 'degraded' })), true);
  assert.equal(installAIGroupUsable(group('e', 3, { status: 'empty' })), false);
  assert.equal(installAIGroupUsable(undefined), false);
});

test('the dialog shows the reason with "Install with AI off" and a link to Settings → AI, and Install waits', () => {
  const dialog = read('src/components/market/install-dialog.tsx');
  assert.match(dialog, /setAIGroupId\(installAIChoice\(payload\.groups, payload\.defaultGroupId\)\.groupId\);/);
  assert.match(dialog, /const aiChecked = supportsAI && useAISettings && !aiGroupsLoading && !aiGroupsError;/);
  assert.match(dialog, /const aiNoModel = aiChecked && installAIChoice\(aiGroups, null\)\.noModel;/);
  assert.match(dialog, /\(supportsAI && useAISettings && \(aiGroupsLoading \|\| !aiGroupId \|\| Boolean\(aiGroupsError\) \|\| aiNoModel \|\| aiGroupNoModel\)\) \|\|/);
  const notice = dialog.slice(dialog.indexOf('{aiNoModel && ('), dialog.indexOf('{aiNoModel && (') + 900);
  assert.match(notice, /marketStore\("install\.aiNoModel"\)/);
  assert.match(notice, /onClick=\{\(\) => setUseAISettings\(false\)\}>\s*\{marketStore\("install\.aiOff"\)\}/);
  assert.match(notice, /<Link href="\/settings\/ai">\{marketStore\("install\.aiOpenSettings"\)\}<\/Link>/);
});

test('a picked group with no model while another has one keeps Install off and asks for another', () => {
  const dialog = read('src/components/market/install-dialog.tsx');
  assert.match(dialog, /const aiGroupNoModel = aiChecked && !aiNoModel && Boolean\(aiGroupId\)\s*&& !installAIGroupUsable\(aiGroups\.find\(\(group\) => group\.id === aiGroupId\)\);/);
  const notice = dialog.slice(dialog.indexOf('{aiGroupNoModel && ('), dialog.indexOf('{aiGroupNoModel && (') + 300);
  assert.match(notice, /marketStore\("install\.aiGroupNoModel"\)/);
});

test('the words are in all five languages', () => {
  for (const lang of ['en', 'ru', 'es', 'de', 'fr']) {
    const install = JSON.parse(read(`messages/${lang}.json`)).marketStore.install;
    for (const key of ['aiNoModel', 'aiOff', 'aiOpenSettings', 'aiGroupNoModel']) assert.ok(typeof install[key] === 'string' && install[key].length > 0, `${lang} ${key}`);
    if (lang !== 'en') assert.notEqual(install.aiNoModel, JSON.parse(read('messages/en.json')).marketStore.install.aiNoModel, lang);
    assert.match(install.aiNoModel, /YouEye AI/, `${lang} keeps the product name`);
  }
});
