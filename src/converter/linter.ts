/**
 * ESLint-based syntax validation for generated Playwright TypeScript files.
 *
 * Uses ESLint's programmatic Linter API with @typescript-eslint/parser
 * to catch syntax errors in generated code before it reaches the user.
 *
 * Only syntax parsing is checked — no style rules — so results reflect
 * whether the generated code is structurally valid TypeScript.
 */

import { Linter } from 'eslint'
import * as tsParser from '@typescript-eslint/parser'

export interface LintMessage {
  line: number
  col: number
  message: string
}

export interface LintResult {
  passed: boolean
  errors: LintMessage[]
  warnings: LintMessage[]
}

// One shared linter instance (stateless across verify() calls)
const linter = new Linter()

// Register TypeScript parser once
linter.defineParser('@typescript-eslint/parser', tsParser as any)

export function lintGeneratedCode(code: string, filename = 'generated.spec.ts'): LintResult {
  let messages: ReturnType<Linter['verify']>

  try {
    messages = linter.verify(
      code,
      {
        parser: '@typescript-eslint/parser',
        parserOptions: {
          ecmaVersion: 2022,
          sourceType: 'module',
        },
        env: { es2022: true, node: true },
        globals: {
          // Playwright test globals so they're not flagged as undefined
          test: 'readonly',
          expect: 'readonly',
          page: 'readonly',
          request: 'readonly',
          context: 'readonly',
          browser: 'readonly',
        },
        // No style rules — parse errors only
        rules: {},
      },
      { filename },
    )
  } catch (err: any) {
    // If ESLint itself throws (e.g., parser crash), report as a single error
    return {
      passed: false,
      errors: [{ line: 0, col: 0, message: `ESLint error: ${err.message}` }],
      warnings: [],
    }
  }

  const errors: LintMessage[] = []
  const warnings: LintMessage[] = []

  for (const m of messages) {
    const msg: LintMessage = { line: m.line, col: m.column, message: m.message }
    if (m.severity === 2) errors.push(msg)
    else if (m.severity === 1) warnings.push(msg)
  }

  return { passed: errors.length === 0, errors, warnings }
}

export function formatLintResult(result: LintResult): string[] {
  const lines: string[] = []
  for (const e of result.errors)   lines.push(`  ESLint error   line ${e.line}:${e.col} — ${e.message}`)
  for (const w of result.warnings) lines.push(`  ESLint warning line ${w.line}:${w.col} — ${w.message}`)
  return lines
}
