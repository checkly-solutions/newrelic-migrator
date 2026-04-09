/**
 * Converts a NewRelic Scripted API script ($http callback API)
 * into a Playwright BrowserCheck test using the `request` fixture.
 *
 * Strategy:
 *  1. Pre-process text (strip NR require()s, $env.KEY → process.env.KEY)
 *  2. Parse with @babel/parser
 *  3. Find $http.method(url, opts, callback) call
 *  4. Build request.method(url, playwrightOpts) call
 *  5. Transform callback body: response.statusCode → response.status(),
 *     body access → const body = await response.json(), assert.* → expect()
 *  6. Wrap in test() template with `request` fixture
 */

import * as parser from '@babel/parser'
import * as t from '@babel/types'

import _generate from '@babel/generator'
const generate: typeof _generate = ((_generate as any).default ?? _generate) as typeof _generate

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface ConversionResult {
  code: string
  warnings: string[]
  success: boolean
}

export function convertApiScript(script: string, monitorName: string): ConversionResult {
  const ctx = makeContext()
  try {
    const preprocessed = preprocessScript(script, ctx)
    const ast = parser.parse(preprocessed, {
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      errorRecovery: true,
    })

    const httpCall = findHttpCall(ast.program.body, ctx)
    if (!httpCall) {
      ctx.warn('No $http.* call found — script may use a different pattern, kept as-is')
      return buildFallback(preprocessed, monitorName, ctx)
    }

    const { method, url, opts, callback } = httpCall
    const bodyStatements: t.Statement[] = []

    // 1. Build Playwright request call
    const requestOpts = buildRequestOptions(opts, ctx)
    bodyStatements.push(
      t.variableDeclaration('const', [
        t.variableDeclarator(
          t.identifier('response'),
          t.awaitExpression(
            t.callExpression(
              t.memberExpression(t.identifier('request'), t.identifier(method)),
              requestOpts ? [url, requestOpts] : [url],
            )
          )
        ),
      ])
    )

    // 2. Transform callback body
    if (callback) {
      const { responseParam, bodyParam, stmts } = callback
      const bodyUsed = bodyParam && stmtsReferenceIdentifier(stmts, bodyParam)
      const responseParamName = responseParam ?? 'response'

      // Rename callback's response param to 'response' if different
      if (responseParam && responseParam !== 'response') {
        renameInBody(stmts, responseParam, 'response')
      }

      // Replace response.statusCode → response.status()
      replaceStatusCode(stmts)

      // Replace JSON.parse(response.body) → await response.json()
      replaceJsonParse(stmts)

      // If body param is used: add const body = await response.json()
      if (bodyUsed && bodyParam) {
        const bodyVarName = bodyParam === 'body' ? 'body' : bodyParam
        bodyStatements.push(
          t.variableDeclaration('const', [
            t.variableDeclarator(
              t.identifier(bodyVarName),
              t.awaitExpression(
                t.callExpression(
                  t.memberExpression(t.identifier('response'), t.identifier('json')),
                  []
                )
              )
            ),
          ])
        )
        if (bodyParam !== bodyVarName) {
          renameInBody(stmts, bodyParam, bodyVarName)
        }
      }

      // Transform assert.* in callback body
      for (const stmt of stmts) {
        bodyStatements.push(...transformStatement(stmt, ctx))
      }
    }

    const bodyCode = statementsToCode(bodyStatements)
    const name = monitorName.replace(/'/g, "\\'")

    const code = [
      `// Playwright test — auto-converted from NewRelic SCRIPT_API`,
      `import { test, expect } from '@playwright/test'`,
      ``,
      `test('${name}', async ({ request }) => {`,
      bodyCode,
      `})`,
      ``,
    ].join('\n')

    return { code, warnings: ctx.warnings, success: true }
  } catch (err: any) {
    ctx.warn(`AST conversion failed: ${err.message}`)
    return { code: '', warnings: ctx.warnings, success: false }
  }
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

interface Ctx {
  warnings: string[]
  warn(msg: string): void
}

function makeContext(): Ctx {
  const warnings: string[] = []
  return {
    warnings,
    warn(msg) { warnings.push(msg) },
  }
}

// ---------------------------------------------------------------------------
// Pre-processing
// ---------------------------------------------------------------------------

function preprocessScript(script: string, ctx: Ctx): string {
  let s = script
  s = s.replace(/(?:var|const|let)\s+\w+\s*=\s*require\(['"][^'"]+['"]\)\s*;?\n?/g, '')
  const envRefs = [...new Set([...s.matchAll(/\$env\.([A-Z0-9_]+)/g)].map(m => m[1]))]
  if (envRefs.length > 0) {
    ctx.warn(`$env references replaced: ${envRefs.join(', ')} → process.env.*`)
    s = s.replace(/\$env\.([A-Z0-9_]+)/g, 'process.env.$1')
  }
  return s
}

// ---------------------------------------------------------------------------
// Find $http.method(url, opts, callback) in the program body
// ---------------------------------------------------------------------------

interface HttpCallInfo {
  method: string
  url: t.Expression
  opts: t.ObjectExpression | null
  callback: CallbackInfo | null
}

interface CallbackInfo {
  responseParam: string | null
  bodyParam: string | null
  stmts: t.Statement[]
}

function findHttpCall(body: t.Statement[], ctx: Ctx): HttpCallInfo | null {
  for (const stmt of body) {
    if (!t.isExpressionStatement(stmt)) continue
    const expr = stmt.expression
    if (!t.isCallExpression(expr)) continue
    if (!t.isMemberExpression(expr.callee)) continue
    const obj = expr.callee.object
    const prop = expr.callee.property
    if (!t.isIdentifier(obj, { name: '$http' }) || !t.isIdentifier(prop)) continue

    const method = prop.name  // get, post, put, delete, patch, etc.
    const args = expr.arguments

    if (args.length === 0) continue

    const url = args[0] as t.Expression

    // $http.get(url, callback) — no opts
    if (args.length === 2 && (t.isFunctionExpression(args[1]) || t.isArrowFunctionExpression(args[1]))) {
      return { method, url, opts: null, callback: extractCallback(args[1] as any) }
    }

    // $http.post(url, opts, callback)
    if (args.length >= 2) {
      const opts = t.isObjectExpression(args[1]) ? args[1] as t.ObjectExpression : null
      if (!opts) ctx.warn('$http options is not a literal object — options may be incomplete')
      const cbArg = args[2] ?? null
      const callback = cbArg && (t.isFunctionExpression(cbArg) || t.isArrowFunctionExpression(cbArg))
        ? extractCallback(cbArg as any)
        : null
      if (!callback && cbArg) ctx.warn('$http callback not recognized — response handling may be incomplete')
      return { method, url, opts, callback }
    }
  }
  return null
}

function extractCallback(
  fn: t.FunctionExpression | t.ArrowFunctionExpression,
): CallbackInfo {
  // callback(err, response, body) or (err, res, body)
  const params = fn.params.filter(p => t.isIdentifier(p)) as t.Identifier[]
  const errParam = params[0]?.name ?? null      // err — ignored
  const responseParam = params[1]?.name ?? null  // response
  const bodyParam = params[2]?.name ?? null      // body

  const stmts = t.isBlockStatement(fn.body)
    ? [...fn.body.body]
    : [t.returnStatement(fn.body as t.Expression)]

  // Remove err-check guard (if (err) throw err / if (err) { ... })
  const filtered = stmts.filter(s => {
    if (!errParam) return true
    if (t.isIfStatement(s) && t.isIdentifier(s.test, { name: errParam })) return false
    return true
  })

  return { responseParam, bodyParam, stmts: filtered }
}

// ---------------------------------------------------------------------------
// Build Playwright request options from $http opts object
// ---------------------------------------------------------------------------

function buildRequestOptions(
  opts: t.ObjectExpression | null,
  ctx: Ctx,
): t.ObjectExpression | null {
  if (!opts) return null

  const playwrightProps: t.ObjectProperty[] = []

  for (const prop of opts.properties) {
    if (!t.isObjectProperty(prop) || !t.isIdentifier(prop.key)) continue
    const key = prop.key.name
    const val = prop.value as t.Expression

    if (key === 'json') {
      // { json: {...} } → { data: {...} }  (Playwright sends as JSON automatically)
      playwrightProps.push(t.objectProperty(t.identifier('data'), val))
    } else if (key === 'body') {
      // { body: '...' } → { data: '...' }
      playwrightProps.push(t.objectProperty(t.identifier('data'), val))
    } else if (key === 'headers') {
      playwrightProps.push(t.objectProperty(t.identifier('headers'), val))
    } else if (key === 'qs' || key === 'query') {
      // Query string params
      playwrightProps.push(t.objectProperty(t.identifier('params'), val))
      ctx.warn('Query params (qs/query) mapped to params — verify URL encoding')
    } else if (key === 'auth') {
      ctx.warn(`HTTP auth options (key: '${key}') not auto-converted — add manually`)
    } else if (key === 'timeout') {
      playwrightProps.push(t.objectProperty(t.identifier('timeout'), val))
    } else {
      ctx.warn(`$http option '${key}' not converted — may need manual handling`)
    }
  }

  return playwrightProps.length > 0
    ? t.objectExpression(playwrightProps)
    : null
}

// ---------------------------------------------------------------------------
// In-place AST mutations for response handling
// ---------------------------------------------------------------------------

// response.statusCode → response.status()
function replaceStatusCode(stmts: t.Statement[]): void {
  function walk(n: t.Node): void {
    if (
      t.isMemberExpression(n) &&
      t.isIdentifier((n as t.MemberExpression).object, { name: 'response' }) &&
      t.isIdentifier((n as t.MemberExpression).property, { name: 'statusCode' })
    ) {
      // Can't replace MemberExpression with CallExpression in-place easily
      // So we'll handle this via code generation replacement below
      return
    }
    for (const key of Object.keys(n)) {
      const v = (n as any)[key]
      if (!v || typeof v !== 'object') continue
      if (Array.isArray(v)) v.forEach(c => { if (c?.type) walk(c) })
      else if (v.type) walk(v)
    }
  }
  // Use text substitution after generate — handled in post-processing
  stmts.forEach(walk)
}

// JSON.parse(response.body) → await response.json() (text substitution after generate)
function replaceJsonParse(_stmts: t.Statement[]): void {
  // Handled via post-processing on generated code string
}

// ---------------------------------------------------------------------------
// Statement transformation (asserts, etc.)
// ---------------------------------------------------------------------------

function transformStatement(stmt: t.Statement, ctx: Ctx): t.Statement[] {
  if (
    t.isExpressionStatement(stmt) &&
    t.isCallExpression(stmt.expression) &&
    t.isMemberExpression(stmt.expression.callee) &&
    t.isIdentifier((stmt.expression.callee as t.MemberExpression).object, { name: 'assert' })
  ) {
    return transformAssert(stmt.expression as t.CallExpression, ctx)
  }
  return [stmt]
}

function transformAssert(call: t.CallExpression, ctx: Ctx): t.Statement[] {
  const prop = (call.callee as t.MemberExpression).property
  const method = t.isIdentifier(prop) ? prop.name : ''
  const [a0, a1] = call.arguments as t.Expression[]

  function splitActualExpected(first: t.Expression, second: t.Expression): [t.Expression, t.Expression] {
    const firstIsLiteral = t.isStringLiteral(first) || t.isNumericLiteral(first) || t.isBooleanLiteral(first)
    const secondIsIdent = t.isIdentifier(second) || t.isMemberExpression(second)
    if (firstIsLiteral && secondIsIdent) return [second, first]
    return [first, second]
  }

  const expectCall = (actual: t.Expression) => t.callExpression(t.identifier('expect'), [actual])
  const matcher = (actual: t.Expression, name: string, args: t.Expression[]) =>
    t.expressionStatement(t.callExpression(t.memberExpression(expectCall(actual), t.identifier(name)), args))
  const notMatcher = (actual: t.Expression, name: string, args: t.Expression[]) =>
    t.expressionStatement(t.callExpression(
      t.memberExpression(t.memberExpression(expectCall(actual), t.identifier('not')), t.identifier(name)),
      args,
    ))

  switch (method) {
    case 'equal':
    case 'strictEqual': {
      const [actual, expected] = splitActualExpected(a0, a1)
      return [matcher(actual, 'toBe', [expected])]
    }
    case 'notEqual':
    case 'notStrictEqual': {
      const [actual, expected] = splitActualExpected(a0, a1)
      return [notMatcher(actual, 'toBe', [expected])]
    }
    case 'deepEqual':
    case 'deepStrictEqual': {
      const [actual, expected] = splitActualExpected(a0, a1)
      return [matcher(actual, 'toEqual', [expected])]
    }
    case 'ok':
      return [matcher(a0, 'toBeTruthy', [])]
    default:
      ctx.warn(`assert.${method}() not converted — manual review needed`)
      return [t.expressionStatement(call)]
  }
}

// ---------------------------------------------------------------------------
// Fallback: wrap original script in a test with request fixture
// ---------------------------------------------------------------------------

function buildFallback(script: string, monitorName: string, ctx: Ctx): ConversionResult {
  const name = monitorName.replace(/'/g, "\\'")
  const commented = script.split('\n').map(l => `  // ${l}`).join('\n')
  const code = [
    `// Playwright test — auto-conversion from NewRelic SCRIPT_API (fallback)`,
    `import { test, expect } from '@playwright/test'`,
    ``,
    `test('${name}', async ({ request }) => {`,
    `  // TODO: Convert the original script below to use Playwright's request fixture`,
    `  // See: https://playwright.dev/docs/api/class-apirequestcontext`,
    `  //`,
    commented,
    `})`,
    ``,
  ].join('\n')
  return { code, warnings: ctx.warnings, success: false }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statementsToCode(stmts: t.Statement[]): string {
  return stmts
    .map(stmt => {
      try {
        let raw = generate(stmt as any).code
        // Post-process: response.statusCode → response.status()
        raw = raw.replace(/response\.statusCode/g, 'response.status()')
        // Post-process: JSON.parse(response.body) → await response.json()
        raw = raw.replace(/JSON\.parse\(response\.body\)/g, 'await response.json()')
        return raw.split('\n').map(l => `  ${l}`).join('\n')
      } catch {
        return '  // TODO: statement could not be generated'
      }
    })
    .join('\n')
}

function renameInBody(stmts: t.Statement[], oldName: string, newName: string): void {
  if (oldName === newName) return
  function walk(n: t.Node): void {
    if (t.isIdentifier(n) && n.name === oldName) { n.name = newName; return }
    for (const key of Object.keys(n)) {
      const v = (n as any)[key]
      if (!v || typeof v !== 'object') continue
      if (Array.isArray(v)) v.forEach(c => { if (c?.type) walk(c) })
      else if (v.type) walk(v)
    }
  }
  stmts.forEach(walk)
}

function stmtsReferenceIdentifier(stmts: t.Statement[], name: string): boolean {
  let found = false
  function walk(n: t.Node): void {
    if (found) return
    if (t.isIdentifier(n) && n.name === name) { found = true; return }
    for (const key of Object.keys(n)) {
      const v = (n as any)[key]
      if (!v || typeof v !== 'object') continue
      if (Array.isArray(v)) v.forEach(c => { if (c?.type) walk(c) })
      else if (v.type) walk(v)
    }
  }
  stmts.forEach(walk)
  return found
}
