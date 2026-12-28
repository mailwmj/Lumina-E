import ts from 'typescript';

const sources = ts.sys.readDirectory('src', ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts'], [
  '**/__tests__/**', '**/test/**', '**/*.test.*', '**/*.spec.*', '**/*.d.ts',
]);
const program = ts.createProgram(['src/platform/web/commands.ts'], {
  lib: ['lib.es5.d.ts'], types: [], module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
});
const checker = program.getTypeChecker();
const calls = new Map();
const errors = [];

for (const path of sources) {
  const file = ts.createSourceFile(path, ts.sys.readFile(path), ts.ScriptTarget.Latest, true);
  const names = new Set(['invoke']);
  const namespaces = new Set();
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== '@tauri-apps/api/core') continue;
    const bindings = node.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    else for (const spec of bindings.elements) {
      if ((spec.propertyName ?? spec.name).text === 'invoke') names.add(spec.name.text);
    }
  }
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const fn = node.expression;
      if ((ts.isIdentifier(fn) && names.has(fn.text)) ||
          (ts.isPropertyAccessExpression(fn) && namespaces.has(fn.expression.getText()) && fn.name.text === 'invoke')) {
        const arg = node.arguments[0];
        const at = file.fileName + ':' + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
        if (!arg || !ts.isStringLiteralLike(arg)) errors.push(at + ' 请把动态命令拆成使用字符串字面量的 invoke 调用');
        else calls.set(arg.text, at);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

// Ask TypeScript for the assembled object, so an omitted group cannot pass the check.
const table = program.getSourceFile('src/platform/web/commands.ts');
const symbol = checker.getExportsOfModule(checker.getSymbolAtLocation(table)).find(s => s.name === 'commands');
const registered = new Set();
const pending = [];
for (const prop of checker.getTypeOfSymbolAtLocation(symbol, table).getProperties()) {
  registered.add(prop.name);
  if (!calls.has(prop.name)) errors.push('没有调用方，请删除命令登记 ' + prop.name);
  const initializer = prop.declarations?.[0]?.initializer;
  const value = checker.getTypeOfSymbolAtLocation(prop, table);
  if (initializer?.text === 'pending' || value.value === 'pending') pending.push(prop.name);
}
for (const [name, at] of calls) {
  if (!registered.has(name)) errors.push(at + ' 请在 src/platform/web/commands/ 对应分组登记实现或 desktopOnly：' + name);
}
console.log('web commands: ' + registered.size + ', pending (' + pending.length + '): ' + pending.sort().join(', '));
if (pending.length) errors.push('pending: ' + pending.join(', '));
if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
}
