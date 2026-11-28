/// <reference types="node" />
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

it('preserves one-argument parse calls in clients typed against VaultAdapter', () => {
  const fileName = fileURLToPath(new URL('./client.ts', import.meta.url)).replaceAll('\\', '/')
  const source = `
    import type { VaultAdapter } from '../index.js'
    export function decodeSnapshot<S>(adapter: VaultAdapter<S>, value: unknown): S {
      return adapter.parse(value)
    }
  `
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022,
    strict: true, skipLibCheck: true, noEmit: true, types: [],
  }
  const host = ts.createCompilerHost(options)
  const getSourceFile = host.getSourceFile.bind(host)
  host.getSourceFile = (path, version, onError, fresh) => path === fileName
    ? ts.createSourceFile(path, source, version)
    : getSourceFile(path, version, onError, fresh)

  const program = ts.createProgram([fileName], options, host)
  const clientFile = program.getSourceFile(fileName)!
  const errors = program.getSemanticDiagnostics(clientFile)
    .map(diagnostic => `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`)
  expect(errors).toEqual([])
})
