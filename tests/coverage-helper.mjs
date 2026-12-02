import { runInNewContext } from 'node:vm'
import ts from 'typescript'

export function evaluateNode(file, node, context = {}, expression = '', compilerOptions = {}) {
  const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line
  const declaration = node.getText(file).replace(/^export\s+/, '')
  const source = `${'\n'.repeat(line)}${declaration}${expression ? `\n${expression}` : ''}`
  const javascript = ts.transpileModule(source, {
    fileName: file.fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      ...compilerOptions,
    },
  }).outputText
  return runInNewContext(javascript, context)
}

export function loadFunction(file, name, context = {}, compilerOptions = {}) {
  const node = file.statements.find((item) => ts.isFunctionDeclaration(item) && item.name.text === name)
  if (!node) throw new Error(`Missing function ${name}`)
  return evaluateNode(file, node, context, name, compilerOptions)
}
