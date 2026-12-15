/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

// Checks the built package, so apps can install mistvault without any other library.
const root = new URL('../', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
type Target = string | { types: string; default: string }
const targets = pkg.exports as Record<string, Target>

function specifiers(file: URL): string[] {
  const found: string[] = []
  const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  found.push(...source.typeReferenceDirectives.map(x => x.fileName))
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text)
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0]
      found.push(arg && ts.isStringLiteralLike(arg) ? arg.text : 'non-literal import()')
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) found.push(node.argument.literal.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}
/** Packages reached from an entry file through every relative import. */
function packages(entry: string): string[] {
  const external = new Set<string>(), seen = new Set<string>(), queue = [new URL(entry, root)]
  for (const file of queue) {
    if (seen.has(file.href)) continue
    seen.add(file.href)
    for (const name of specifiers(file)) {
      if (!name.startsWith('.')) external.add(name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'))
      else queue.push(new URL(entry.endsWith('.d.ts') ? name.replace(/\.js$/, '.d.ts') : name, file))
    }
  }
  return [...external]
}

it('installs without any required package', () => {
  expect(pkg.dependencies ?? {}).toEqual({})
  expect(pkg.optionalDependencies ?? {}).toEqual({})
  expect(Object.keys(pkg.peerDependencies).sort()).toEqual(['preact', 'vitest'])
  for (const name of Object.keys(pkg.peerDependencies)) expect(pkg.peerDependenciesMeta[name]).toEqual({ optional: true })
})

it('builds every export', () => {
  for (const target of Object.values(targets)) for (const file of typeof target === 'string' ? [target] : Object.values(target))
    expect(existsSync(fileURLToPath(new URL(file, root))), `${file} is missing; run npm run build`).toBe(true)
})

it.each([['.', []], ['./elements', []], ['./preact', ['preact']], ['./testing', ['vitest']]])('%s needs only %j', (name, allowed) => {
  const target = targets[name]
  if (typeof target === 'string') throw new Error(`${name} has no types`)
  expect(packages(target.default)).toEqual(allowed)
  expect(packages(target.types)).toEqual(allowed)
})
