// 仅在 VS Code 测试宿主内运行。无需 Key，不连接远程服务器。
const vscode = require('vscode');
const assert = require('node:assert/strict');
exports.run = async function () {
  const api = vscode.extensions.getExtension('smartrouter-local.smartrouter-workbench');
  assert.ok(api, 'extension found');
  await api.activate();
  assert.ok(api.isActive, 'activated');
  const commands = await vscode.commands.getCommands(true);
  const expected = api.packageJSON.contributes.commands.map(item => item.command);
  for (const name of expected) assert.ok(commands.includes(name), name);
  const uri = vscode.Uri.parse('smartrouter:/offline/sample.tex');
  const doc = await vscode.workspace.openTextDocument(uri);
  assert.match(doc.getText(), /已断开/);
  console.log('SmartRouter HOST PASS · ' + expected.length + ' commands, virtual document ready');
};
