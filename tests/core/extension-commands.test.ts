// Every command the extension offers is there in an installed copy, and no test command is.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('offered commands are always registered; test commands only outside production', () => {
  const ext = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../apps/vscode-ext')
  const source = fs.readFileSync(path.join(ext, 'src/extension.ts'), 'utf8')
  const registered = (text: string): string[] => [...text.matchAll(/registerCommand\('([^']+)'/g)].map((m) => m[1])
  const start = source.indexOf('export function activate(')
  const always = registered(source.slice(start))
  const offered = (JSON.parse(fs.readFileSync(path.join(ext, 'package.json'), 'utf8')) as { contributes: { commands: Array<{ command: string }> } }).contributes.commands.map((c) => c.command)
  expect(offered.length).toBeGreaterThan(2)
  expect(offered.filter((c) => !always.includes(c))).toEqual([])
  expect(always.filter((c) => c.includes('._'))).toEqual([])
  expect(registered(source.slice(0, start)).filter((c) => !c.includes('._'))).toEqual([])
})
