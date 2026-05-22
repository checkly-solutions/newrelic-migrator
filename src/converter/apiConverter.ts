/**
 * Converts a NewRelic Scripted API script into a Playwright BrowserCheck test
 * using the `request` fixture.
 *
 * Supports three HTTP client patterns commonly used in NR SCRIPT_API monitors:
 *   1. $http.method(url, opts, callback)           — NR's native client
 *   2. request(options, callback)                  — the `request` lib
 *   3. const r = await got(url, opts)              — Promise-based `got`
 *
 * Strategy:
 *   1. Preprocess (strip require()s + member accesses, $env → process.env)
 *   2. Parse with @babel/parser
 *   3. Detect which HTTP pattern is used
 *   4. Mutate the AST so the http call becomes a Playwright `request.method` call,
 *      preserving any surrounding code (var decls, helpers, try/catch, etc.)
 *   5. Walk the resulting AST and transform asserts → expect()
 *   6. Wrap everything in a test() template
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

    const program = ast.program
    let httpHandled = false

    // ----- Pattern 1: $http.method(url, opts, cb) at top-level -----
    const dhIdx = findStatementIndex(program.body, isDollarHttpCallStatement)
    if (dhIdx !== -1) {
      const stmt = program.body[dhIdx] as t.ExpressionStatement
      const inlined = transformDollarHttpCall(stmt.expression as t.CallExpression, ctx)
      program.body.splice(dhIdx, 1, ...inlined)
      httpHandled = true
    }

    // ----- Pattern 2: request(options, cb) at top-level -----
    if (!httpHandled) {
      const rIdx = findStatementIndex(program.body, isRequestLibCallStatement)
      if (rIdx !== -1) {
        const stmt = program.body[rIdx] as t.ExpressionStatement
        const call = stmt.expression as t.CallExpression
        // Resolve `request(options, cb)` where `options` is declared above.
        // We do this BEFORE splicing the call out (so we can locate it again
        // afterwards by reference, since the index may shift).
        if (t.isIdentifier(call.arguments[0])) {
          const resolved = resolveIdentifierToObject(
            program,
            (call.arguments[0] as t.Identifier).name,
            rIdx,
            ctx,
          )
          if (resolved) call.arguments[0] = resolved
        }
        const liveIdx = program.body.indexOf(stmt)
        const inlined = transformRequestLibCall(call, ctx)
        program.body.splice(liveIdx, 1, ...inlined)
        httpHandled = true
      }
    }

    // ----- Pattern 3: await got(url, opts) anywhere in the tree -----
    if (!httpHandled) {
      httpHandled = transformGotCallsInTree(program, ctx)
    }

    if (!httpHandled) {
      ctx.warn('No $http.*, request(), or got() call found — script may use a different pattern, kept as-is')
      return buildFallback(preprocessed, monitorName, ctx)
    }

    // Strip trailing comments everywhere so that comments aren't emitted
    // twice (once as a trailing comment of statement N, once as a leading
    // comment of statement N+1). Leading comments are the ones that carry
    // meaningful structure, so we keep those.
    stripTrailingComments(program)

    // Walk the whole program and transform asserts → expect()
    transformAssertsInTree(program, ctx)

    // Find every `const <X> = await request.METHOD(...)` declarator and
    // rewrite `<X>.statusCode` → `<X>.status()` and `<X>.body` → `await <X>.json/text()`
    // for each response variable (works whether named 'response' or anything else).
    const responseNames = collectResponseVarNames(program)
    for (const name of responseNames) {
      rewriteResponseUsage(program, name, ctx)
    }

    // Emit the body code
    const bodyCode = statementsToCode(program.body)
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
    warn(msg) {
      if (!warnings.includes(msg)) warnings.push(msg)
    },
  }
}

// ---------------------------------------------------------------------------
// Pre-processing
// ---------------------------------------------------------------------------

function preprocessScript(script: string, ctx: Ctx): string {
  let s = script
  // Strip `(var|const|let) name = require('x')[.foo[.bar]...][.baz()]...;\n?`
  // Matches the require call followed by any chain of property accesses / calls
  // (e.g. `require('assert').strict`, `require('chai').expect`)
  s = s.replace(
    /(?:var|const|let)\s+\w+\s*=\s*require\(['"][^'"]+['"]\)(?:\s*\.\s*\w+(?:\s*\([^)]*\))?)*\s*;?[ \t]*\n?/g,
    '',
  )
  const envRefs = [...new Set([...s.matchAll(/\$env\.([A-Z0-9_]+)/g)].map(m => m[1]))]
  if (envRefs.length > 0) {
    ctx.warn(`$env references replaced: ${envRefs.join(', ')} → process.env.*`)
    s = s.replace(/\$env\.([A-Z0-9_]+)/g, 'process.env.$1')
  }
  return s
}

// ---------------------------------------------------------------------------
// Pattern 1: $http.method(url, opts, cb)
// ---------------------------------------------------------------------------

function isDollarHttpCallStatement(stmt: t.Statement): boolean {
  if (!t.isExpressionStatement(stmt)) return false
  const expr = stmt.expression
  return (
    t.isCallExpression(expr) &&
    t.isMemberExpression(expr.callee) &&
    t.isIdentifier(expr.callee.object, { name: '$http' }) &&
    t.isIdentifier(expr.callee.property)
  )
}

function transformDollarHttpCall(call: t.CallExpression, ctx: Ctx): t.Statement[] {
  const callee = call.callee as t.MemberExpression
  const method = (callee.property as t.Identifier).name
  const args = call.arguments

  if (args.length === 0) {
    ctx.warn('$http call has no arguments — kept as-is')
    return [t.expressionStatement(call)]
  }

  const url = args[0] as t.Expression
  let opts: t.ObjectExpression | null = null
  let cbArg: t.Node | null = null

  if (args.length === 2 && isFunctionLike(args[1])) {
    cbArg = args[1]
  } else if (args.length >= 2) {
    if (t.isObjectExpression(args[1])) {
      opts = args[1] as t.ObjectExpression
    } else if (args[1]) {
      ctx.warn('$http options is not a literal object — options may be incomplete')
    }
    cbArg = args[2] ?? null
    if (cbArg && !isFunctionLike(cbArg)) {
      ctx.warn('$http callback not recognized — response handling may be incomplete')
      cbArg = null
    }
  }

  const requestOpts = buildPlaywrightOptionsFromHttp(opts, ctx)
  const callbackBody = cbArg ? inlineCallback(cbArg as t.FunctionExpression | t.ArrowFunctionExpression, ctx) : null

  return buildResponseStatements(method, url, requestOpts, callbackBody)
}

// ---------------------------------------------------------------------------
// Pattern 2: request(options, callback) — `request` library
// ---------------------------------------------------------------------------

function isRequestLibCallStatement(stmt: t.Statement): boolean {
  if (!t.isExpressionStatement(stmt)) return false
  const expr = stmt.expression
  if (!t.isCallExpression(expr) || !t.isIdentifier(expr.callee, { name: 'request' })) return false
  // Must have at least 1 arg; 2nd (if present) is a function
  if (expr.arguments.length === 0) return false
  if (expr.arguments.length >= 2 && !isFunctionLike(expr.arguments[1])) return false
  // First arg should be either an object literal (options) or a string (url)
  const a0 = expr.arguments[0]
  return t.isObjectExpression(a0) || t.isStringLiteral(a0) || t.isIdentifier(a0) || t.isTemplateLiteral(a0)
}

function transformRequestLibCall(call: t.CallExpression, ctx: Ctx): t.Statement[] {
  const args = call.arguments
  const first = args[0]
  let method = 'get'
  let url: t.Expression
  let opts: t.ObjectExpression | null = null

  if (t.isObjectExpression(first)) {
    // request({ method, url, headers, body, json, form, ... }, cb)
    const { extractedMethod, extractedUrl, optsObj } = splitRequestOptions(first, ctx)
    if (!extractedUrl) {
      ctx.warn('request(options) is missing a url — kept as-is')
      return [t.expressionStatement(call)]
    }
    method = extractedMethod
    url = extractedUrl
    opts = optsObj
  } else {
    // request(url, cb) — defaults to GET
    url = first as t.Expression
  }

  const cbArg = args[1] && isFunctionLike(args[1]) ? args[1] : null
  const requestOpts = buildPlaywrightOptionsFromHttp(opts, ctx)
  const callbackBody = cbArg ? inlineCallback(cbArg as t.FunctionExpression | t.ArrowFunctionExpression, ctx) : null

  return buildResponseStatements(method, url, requestOpts, callbackBody)
}

function splitRequestOptions(
  obj: t.ObjectExpression,
  ctx: Ctx,
): { extractedMethod: string; extractedUrl: t.Expression | null; optsObj: t.ObjectExpression } {
  let extractedMethod = 'get'
  let extractedUrl: t.Expression | null = null
  const remainingProps: t.ObjectProperty[] = []

  for (const prop of obj.properties) {
    if (!t.isObjectProperty(prop)) continue
    const key = keyName(prop.key)
    if (!key) continue
    if (key === 'method') {
      if (t.isStringLiteral(prop.value)) extractedMethod = prop.value.value.toLowerCase()
      else ctx.warn('request() method is not a string literal — defaulting to get')
    } else if (key === 'url' || key === 'uri') {
      extractedUrl = prop.value as t.Expression
    } else {
      remainingProps.push(prop)
    }
  }

  return {
    extractedMethod,
    extractedUrl,
    optsObj: t.objectExpression(remainingProps),
  }
}

// ---------------------------------------------------------------------------
// Pattern 3: await got(url, opts)
// ---------------------------------------------------------------------------

/**
 * Walks the AST and rewrites `got(url, opts)` (called as `await got(...)`) into
 * `request.method(url, playwrightOpts)`. The surrounding `await` / `const x =`
 * stay intact. Returns true if at least one got() call was rewritten.
 */
function transformGotCallsInTree(node: t.Node, ctx: Ctx): boolean {
  let found = false
  walk(node, (n, _key, parent) => {
    if (!t.isCallExpression(n)) return
    let method = 'get'
    let isGot = false
    if (t.isIdentifier(n.callee, { name: 'got' })) {
      isGot = true
    } else if (
      t.isMemberExpression(n.callee) &&
      t.isIdentifier(n.callee.object, { name: 'got' }) &&
      t.isIdentifier(n.callee.property)
    ) {
      // got.post(...), got.put(...) etc.
      isGot = true
      method = n.callee.property.name.toLowerCase()
    }
    if (!isGot) return

    const args = n.arguments
    if (args.length === 0) return

    const url = args[0] as t.Expression
    let opts: t.ObjectExpression | null = null
    if (args.length >= 2 && t.isObjectExpression(args[1])) {
      opts = args[1] as t.ObjectExpression
      // got infers the method from `{ method: 'POST' }` if present
      for (const prop of opts.properties) {
        if (t.isObjectProperty(prop) && keyName(prop.key) === 'method' && t.isStringLiteral(prop.value)) {
          method = prop.value.value.toLowerCase()
        }
      }
    }

    const playwrightOpts = buildPlaywrightOptionsFromGot(opts, ctx)
    n.callee = t.memberExpression(t.identifier('request'), t.identifier(method))
    n.arguments = playwrightOpts ? [url, playwrightOpts] : [url]
    found = true
  })
  return found
}

/**
 * Collect every variable name `X` declared as `const X = await request.METHOD(...)`,
 * plus the implicit name `response` (used by $http and request-lib conversions).
 */
function collectResponseVarNames(node: t.Node): string[] {
  const names = new Set<string>(['response'])
  walk(node, (n) => {
    if (!t.isVariableDeclarator(n)) return
    if (!t.isIdentifier(n.id)) return
    if (!t.isAwaitExpression(n.init)) return
    const inner = n.init.argument
    if (!t.isCallExpression(inner)) return
    if (!t.isMemberExpression(inner.callee)) return
    if (!t.isIdentifier(inner.callee.object, { name: 'request' })) return
    names.add(n.id.name)
  })
  return [...names]
}

/**
 * For a response variable `name`:
 *  - rewrite `const <alias> = <name>.body` into `const <alias> = await <name>.json()`
 *    or `.text()` based on how the alias is consumed (string-method heuristic)
 *  - rewrite any remaining `<name>.body` references to `await <name>.text()`
 *    (JSON.parse(await name.text()) is later collapsed to `await name.json()`)
 *  - rewrite `<name>.statusCode` → `<name>.status()`
 */
function rewriteResponseUsage(scope: t.Node, name: string, _ctx: Ctx): void {
  // Pass 1: aliased body
  walk(scope, (n) => {
    if (
      t.isVariableDeclarator(n) &&
      t.isIdentifier(n.id) &&
      n.init && t.isMemberExpression(n.init) &&
      t.isIdentifier(n.init.object, { name }) &&
      t.isIdentifier(n.init.property, { name: 'body' })
    ) {
      const aliasName = n.id.name
      const useText = bodyUsedAsString(scope, aliasName)
      n.init = t.awaitExpression(
        t.callExpression(
          t.memberExpression(t.identifier(name), t.identifier(useText ? 'text' : 'json')),
          [],
        ),
      )
    }
  })

  // Pass 2: bare `<name>.body` references → `await <name>.text()`
  walk(scope, (n) => {
    if (
      t.isMemberExpression(n) &&
      t.isIdentifier((n as t.MemberExpression).object, { name }) &&
      t.isIdentifier((n as t.MemberExpression).property, { name: 'body' })
    ) {
      const replacement = t.awaitExpression(
        t.callExpression(t.memberExpression(t.identifier(name), t.identifier('text')), []),
      )
      Object.assign(n, replacement)
    }
  })

  // Pass 3: `<name>.statusCode` → `<name>.status()`
  walk(scope, (n) => {
    if (
      t.isMemberExpression(n) &&
      t.isIdentifier((n as t.MemberExpression).object, { name }) &&
      t.isIdentifier((n as t.MemberExpression).property, { name: 'statusCode' })
    ) {
      const replacement = t.callExpression(
        t.memberExpression(t.identifier(name), t.identifier('status')),
        [],
      )
      Object.assign(n, replacement)
    }
  })
}

// ---------------------------------------------------------------------------
// Callback inlining (shared between $http and request)
// ---------------------------------------------------------------------------

function inlineCallback(
  fn: t.FunctionExpression | t.ArrowFunctionExpression,
  _ctx: Ctx,
): { stmts: t.Statement[]; bodyParam: string | null; responseParam: string | null; errParam: string | null } {
  const params = fn.params.filter(p => t.isIdentifier(p)) as t.Identifier[]
  const errParam = params[0]?.name ?? null
  const responseParam = params[1]?.name ?? null
  const bodyParam = params[2]?.name ?? null

  let stmts: t.Statement[] = t.isBlockStatement(fn.body)
    ? [...fn.body.body]
    : [t.returnStatement(fn.body as t.Expression)]

  // Drop `if (err) { throw err }` / `if (err) return` / `if (error) {...}` guards
  if (errParam) {
    stmts = stmts.filter(s => {
      if (t.isIfStatement(s) && t.isIdentifier(s.test, { name: errParam })) return false
      return true
    })
  }

  // Rename response param → "response" so downstream rewrites work uniformly
  if (responseParam && responseParam !== 'response') {
    renameInNodes(stmts, responseParam, 'response')
  }

  // If body is used, prepend `const body = await response.json|text()`
  if (bodyParam && stmts.some(s => containsIdentifier(s, bodyParam))) {
    const useText = bodyUsedAsStringInList(stmts, bodyParam)
    const targetName = bodyParam
    stmts = [
      t.variableDeclaration('const', [
        t.variableDeclarator(
          t.identifier(targetName),
          t.awaitExpression(
            t.callExpression(
              t.memberExpression(t.identifier('response'), t.identifier(useText ? 'text' : 'json')),
              [],
            ),
          ),
        ),
      ]),
      ...stmts,
    ]
  }

  return { stmts, bodyParam, responseParam: 'response', errParam }
}

function buildResponseStatements(
  method: string,
  url: t.Expression,
  opts: t.ObjectExpression | null,
  inlined: { stmts: t.Statement[] } | null,
): t.Statement[] {
  const requestCall = t.callExpression(
    t.memberExpression(t.identifier('request'), t.identifier(method)),
    opts ? [url, opts] : [url],
  )

  const constResponse = t.variableDeclaration('const', [
    t.variableDeclarator(t.identifier('response'), t.awaitExpression(requestCall)),
  ])

  if (!inlined) return [constResponse]
  return [constResponse, ...inlined.stmts]
}

// ---------------------------------------------------------------------------
// Options mapping: $http / request → Playwright
// ---------------------------------------------------------------------------

function buildPlaywrightOptionsFromHttp(opts: t.ObjectExpression | null, ctx: Ctx): t.ObjectExpression | null {
  if (!opts) return null

  const props: t.ObjectProperty[] = []

  for (const prop of opts.properties) {
    if (!t.isObjectProperty(prop)) continue
    const key = keyName(prop.key)
    if (!key) continue
    const val = prop.value as t.Expression

    switch (key) {
      case 'json':
        // { json: {...} } → { data: {...} } (Playwright auto-sends as JSON)
        props.push(t.objectProperty(t.identifier('data'), val))
        break
      case 'body':
        props.push(t.objectProperty(t.identifier('data'), val))
        break
      case 'form':
        // Playwright supports `form` natively
        props.push(t.objectProperty(t.identifier('form'), val))
        break
      case 'multipart':
        props.push(t.objectProperty(t.identifier('multipart'), val))
        break
      case 'headers':
        props.push(t.objectProperty(t.identifier('headers'), val))
        break
      case 'qs':
      case 'query':
      case 'searchParams':
        props.push(t.objectProperty(t.identifier('params'), val))
        break
      case 'timeout':
        props.push(t.objectProperty(t.identifier('timeout'), val))
        break
      case 'auth': {
        // { auth: { user, pass } } → headers: { Authorization: 'Basic ...' }
        ctx.warn('HTTP basic auth (auth: {user,pass}) not auto-converted — add Authorization header manually')
        break
      }
      case 'method':
        // already extracted upstream
        break
      default:
        ctx.warn(`$http/request option '${key}' not converted — may need manual handling`)
    }
  }

  return props.length > 0 ? t.objectExpression(props) : null
}

function buildPlaywrightOptionsFromGot(opts: t.ObjectExpression | null, ctx: Ctx): t.ObjectExpression | null {
  if (!opts) return null

  const props: t.ObjectProperty[] = []
  let basicUser: t.Expression | null = null
  let basicPass: t.Expression | null = null

  for (const prop of opts.properties) {
    if (!t.isObjectProperty(prop)) continue
    const key = keyName(prop.key)
    if (!key) continue
    const val = prop.value as t.Expression

    switch (key) {
      case 'method':
        // handled in caller (selects method)
        break
      case 'headers':
        props.push(t.objectProperty(t.identifier('headers'), val))
        break
      case 'json':
        props.push(t.objectProperty(t.identifier('data'), val))
        break
      case 'body':
        props.push(t.objectProperty(t.identifier('data'), val))
        break
      case 'form':
        props.push(t.objectProperty(t.identifier('form'), val))
        break
      case 'searchParams':
        props.push(t.objectProperty(t.identifier('params'), val))
        break
      case 'timeout':
        props.push(t.objectProperty(t.identifier('timeout'), val))
        break
      case 'username':
        basicUser = val
        break
      case 'password':
        basicPass = val
        break
      case 'responseType':
        // Playwright resolves the body type via .json()/.text() — no equivalent option
        break
      case 'https': {
        // got's `https: { rejectUnauthorized: false }` → Playwright `ignoreHTTPSErrors: true`
        const ignore = extractHttpsRejectUnauthorized(val)
        if (ignore !== null) {
          props.push(t.objectProperty(t.identifier('ignoreHTTPSErrors'), t.booleanLiteral(!ignore)))
        } else {
          ctx.warn(`got option 'https' has unrecognized shape — TLS settings not converted`)
        }
        break
      }
      case 'http2':
      case 'retry':
      case 'followRedirect':
      case 'hooks':
        ctx.warn(`got option '${key}' not converted — defaults differ between got and Playwright`)
        break
      default:
        ctx.warn(`got option '${key}' not converted — may need manual handling`)
    }
  }

  if (basicUser && basicPass) {
    // Prefer `Buffer.from('user:pass')` when both halves are string literals,
    // otherwise fall back to a template literal that interpolates at runtime.
    let fromArg: t.Expression
    if (t.isStringLiteral(basicUser) && t.isStringLiteral(basicPass)) {
      fromArg = t.stringLiteral(`${basicUser.value}:${basicPass.value}`)
    } else {
      fromArg = t.templateLiteral(
        [
          t.templateElement({ raw: '' }, false),
          t.templateElement({ raw: ':' }, false),
          t.templateElement({ raw: '' }, true),
        ],
        [basicUser, basicPass],
      )
    }
    const basicValue = t.binaryExpression(
      '+',
      t.stringLiteral('Basic '),
      t.callExpression(
        t.memberExpression(
          t.callExpression(t.memberExpression(t.identifier('Buffer'), t.identifier('from')), [fromArg]),
          t.identifier('toString'),
        ),
        [t.stringLiteral('base64')],
      ),
    )
    // Merge into headers if already present, else add headers prop
    const headersProp = props.find(p => t.isIdentifier(p.key, { name: 'headers' }))
    const authProp = t.objectProperty(t.stringLiteral('Authorization'), basicValue)
    if (headersProp && t.isObjectExpression(headersProp.value)) {
      headersProp.value.properties.push(authProp)
    } else {
      props.push(t.objectProperty(t.identifier('headers'), t.objectExpression([authProp])))
    }
  }

  return props.length > 0 ? t.objectExpression(props) : null
}

// ---------------------------------------------------------------------------
// Assert transformation (walks the whole tree)
// ---------------------------------------------------------------------------

function transformAssertsInTree(node: t.Node, ctx: Ctx): void {
  walk(node, (n) => {
    if (!t.isExpressionStatement(n)) return
    const call = n.expression
    if (!t.isCallExpression(call)) return
    const replacement = tryTransformAssert(call, ctx)
    if (replacement) (n as any).expression = replacement.expression
  })
}

interface AssertReplacement {
  expression: t.Expression
}

function tryTransformAssert(call: t.CallExpression, ctx: Ctx): AssertReplacement | null {
  // Form 1: assert.METHOD(args)
  if (
    t.isMemberExpression(call.callee) &&
    t.isIdentifier(call.callee.object, { name: 'assert' }) &&
    t.isIdentifier(call.callee.property)
  ) {
    const method = call.callee.property.name
    return transformAssertMethod(method, call.arguments as t.Expression[], ctx)
  }
  // Form 2: assert(condition[, msg])
  if (t.isIdentifier(call.callee, { name: 'assert' })) {
    const [cond] = call.arguments as t.Expression[]
    if (!cond) return null
    return { expression: expectMatcher(cond, 'toBeTruthy', []) }
  }
  return null
}

function transformAssertMethod(
  method: string,
  args: t.Expression[],
  ctx: Ctx,
): AssertReplacement | null {
  const [a0, a1] = args

  function actualExpected(first: t.Expression, second: t.Expression): [t.Expression, t.Expression] {
    const firstIsLiteral = t.isStringLiteral(first) || t.isNumericLiteral(first) || t.isBooleanLiteral(first)
    const secondIsRef = t.isIdentifier(second) || t.isMemberExpression(second) || t.isCallExpression(second)
    if (firstIsLiteral && secondIsRef) return [second, first]
    return [first, second]
  }

  switch (method) {
    case 'equal':
    case 'strictEqual': {
      const [actual, expected] = actualExpected(a0, a1)
      return { expression: expectMatcher(actual, 'toBe', [expected]) }
    }
    case 'notEqual':
    case 'notStrictEqual': {
      const [actual, expected] = actualExpected(a0, a1)
      return { expression: expectNotMatcher(actual, 'toBe', [expected]) }
    }
    case 'deepEqual':
    case 'deepStrictEqual': {
      const [actual, expected] = actualExpected(a0, a1)
      return { expression: expectMatcher(actual, 'toEqual', [expected]) }
    }
    case 'notDeepEqual':
    case 'notDeepStrictEqual': {
      const [actual, expected] = actualExpected(a0, a1)
      return { expression: expectNotMatcher(actual, 'toEqual', [expected]) }
    }
    case 'ok':
    case 'isTrue':
      return { expression: expectMatcher(a0, 'toBeTruthy', []) }
    case 'isFalse':
      return { expression: expectMatcher(a0, 'toBeFalsy', []) }
    case 'isNull':
      return { expression: expectMatcher(a0, 'toBeNull', []) }
    case 'isNotNull':
      return { expression: expectNotMatcher(a0, 'toBeNull', []) }
    case 'isUndefined':
      return { expression: expectMatcher(a0, 'toBeUndefined', []) }
    case 'isDefined':
      return { expression: expectNotMatcher(a0, 'toBeUndefined', []) }
    case 'match':
      return { expression: expectMatcher(a0, 'toMatch', [a1]) }
    case 'doesNotMatch':
    case 'notMatch':
      return { expression: expectNotMatcher(a0, 'toMatch', [a1]) }
    case 'fail':
      // assert.fail(msg) → throw new Error(msg)
      // We replace as an expression but the caller wraps in an ExpressionStatement;
      // emit a comma expression that throws — wrap in IIFE.
      return {
        expression: t.callExpression(
          t.arrowFunctionExpression(
            [],
            t.blockStatement([
              t.throwStatement(
                t.newExpression(t.identifier('Error'), [a0 ?? t.stringLiteral('assert.fail')]),
              ),
            ]),
          ),
          [],
        ),
      }
    default:
      ctx.warn(`assert.${method}() not converted — manual review needed`)
      return null
  }
}

function expectMatcher(actual: t.Expression, name: string, args: t.Expression[]): t.Expression {
  return t.callExpression(
    t.memberExpression(t.callExpression(t.identifier('expect'), [actual]), t.identifier(name)),
    args,
  )
}

function expectNotMatcher(actual: t.Expression, name: string, args: t.Expression[]): t.Expression {
  return t.callExpression(
    t.memberExpression(
      t.memberExpression(t.callExpression(t.identifier('expect'), [actual]), t.identifier('not')),
      t.identifier(name),
    ),
    args,
  )
}

// ---------------------------------------------------------------------------
// Helpers — AST walking & predicates
// ---------------------------------------------------------------------------

type Visitor = (n: t.Node, key: string | null, parent: t.Node | null) => void

function walk(node: t.Node, visitor: Visitor, key: string | null = null, parent: t.Node | null = null): void {
  if (!node || typeof node !== 'object' || !(node as any).type) return
  visitor(node, key, parent)
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'leadingComments' || k === 'trailingComments') continue
    const v = (node as any)[k]
    if (!v) continue
    if (Array.isArray(v)) {
      for (const child of v) walk(child, visitor, k, node)
    } else if (typeof v === 'object' && v.type) {
      walk(v, visitor, k, node)
    }
  }
}

function findStatementIndex(stmts: t.Statement[], predicate: (s: t.Statement) => boolean): number {
  for (let i = 0; i < stmts.length; i++) {
    if (predicate(stmts[i])) return i
  }
  return -1
}

/**
 * Walk backwards from `beforeIndex` through `stmts` and find a
 * `var|const|let <name> = { ... }` declaration whose value is an object
 * literal. Returns the object literal so the caller can inline it.
 *
 * The declaration is removed from `stmts` ONLY when `name` is referenced
 * exactly once across the whole program (i.e. by the `request(name, cb)`
 * call we are converting). When `name` is reused elsewhere — additional
 * `request()` calls, logging, conditionals, etc. — the declaration is left
 * intact and a warning is emitted so the user knows the inlined value
 * still has a live source above.
 */
function resolveIdentifierToObject(
  program: t.Program,
  name: string,
  beforeIndex: number,
  ctx: Ctx,
): t.ObjectExpression | null {
  const stmts = program.body
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const s = stmts[i]
    if (!t.isVariableDeclaration(s)) continue
    for (const decl of s.declarations) {
      if (
        t.isIdentifier(decl.id, { name }) &&
        decl.init && t.isObjectExpression(decl.init)
      ) {
        const obj = decl.init
        const refCount = countIdentifierRefs(program, name)
        // refCount counts every Identifier with this name, including the
        // declarator's own id and the `request(name, ...)` call site. So
        // a "used only by our call" var has refCount === 2.
        if (refCount <= 2) {
          s.declarations = s.declarations.filter(d => d !== decl)
          if (s.declarations.length === 0) stmts.splice(i, 1)
        } else {
          ctx.warn(`'${name}' is referenced ${refCount - 1} times — declaration kept; inlined value may drift if the source object is mutated`)
        }
        return obj
      }
    }
  }
  return null
}

function countIdentifierRefs(node: t.Node, name: string): number {
  let count = 0
  walk(node, (n) => {
    if (t.isIdentifier(n) && n.name === name) count++
  })
  return count
}

function isFunctionLike(n: t.Node | null | undefined): n is t.FunctionExpression | t.ArrowFunctionExpression {
  return !!n && (t.isFunctionExpression(n) || t.isArrowFunctionExpression(n))
}

function keyName(key: t.Node): string | null {
  if (t.isIdentifier(key)) return key.name
  if (t.isStringLiteral(key)) return key.value
  return null
}

/**
 * For `https: { rejectUnauthorized: <bool> }`, return the boolean.
 * Returns null when the shape is anything else (e.g. cert paths).
 */
function extractHttpsRejectUnauthorized(val: t.Expression): boolean | null {
  if (!t.isObjectExpression(val)) return null
  for (const p of val.properties) {
    if (!t.isObjectProperty(p)) continue
    if (keyName(p.key) !== 'rejectUnauthorized') continue
    if (t.isBooleanLiteral(p.value)) return p.value.value
    return null
  }
  return null
}

function renameInNodes(stmts: t.Statement[], oldName: string, newName: string): void {
  if (oldName === newName) return
  for (const s of stmts) {
    walk(s, (n) => {
      if (t.isIdentifier(n) && n.name === oldName) n.name = newName
    })
  }
}

/**
 * Recursively strip `trailingComments` from every node, and dedupe any
 * leading-comment blocks that contain back-to-back identical lines.
 */
function stripTrailingComments(node: t.Node): void {
  walk(node, (n) => {
    const anyN = n as any
    if (anyN.trailingComments) anyN.trailingComments = []
    if (Array.isArray(anyN.leadingComments) && anyN.leadingComments.length > 1) {
      const seen = new Set<string>()
      anyN.leadingComments = anyN.leadingComments.filter((c: any) => {
        const key = `${c.type}:${c.value}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
    }
  })
}

function containsIdentifier(node: t.Node, name: string): boolean {
  let found = false
  walk(node, (n) => {
    if (found) return
    if (t.isIdentifier(n) && n.name === name) found = true
  })
  return found
}

const STRING_METHODS = new Set([
  'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd',
  'startsWith', 'endsWith', 'includes', 'indexOf', 'lastIndexOf',
  'split', 'replace', 'replaceAll', 'slice', 'substring', 'substr',
  'charAt', 'charCodeAt', 'normalize', 'padStart', 'padEnd', 'repeat',
  'match', 'matchAll', 'search', 'concat',
])

function bodyUsedAsString(node: t.Node, name: string): boolean {
  let asString = false
  let asObject = false
  walk(node, (n) => {
    if (t.isMemberExpression(n) && t.isIdentifier(n.object, { name }) && t.isIdentifier(n.property)) {
      const m = n.property.name
      if (STRING_METHODS.has(m) || m === 'length') asString = true
      else asObject = true
    }
    // JSON.parse(name) — body is being treated as a string
    if (
      t.isCallExpression(n) &&
      t.isMemberExpression(n.callee) &&
      t.isIdentifier(n.callee.object, { name: 'JSON' }) &&
      t.isIdentifier(n.callee.property, { name: 'parse' }) &&
      n.arguments.length > 0 &&
      t.isIdentifier(n.arguments[0], { name })
    ) {
      asString = true
    }
  })
  return asString && !asObject
}

function bodyUsedAsStringInList(stmts: t.Statement[], name: string): boolean {
  const block = t.blockStatement(stmts)
  return bodyUsedAsString(block, name)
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
// Code emission
// ---------------------------------------------------------------------------

function statementsToCode(stmts: t.Statement[]): string {
  return stmts
    .map(stmt => {
      try {
        let raw = generate(stmt as any).code
        // Post-process: JSON.parse(await response.text()) → await response.json()
        raw = raw.replace(/JSON\.parse\(await\s+response\.text\(\)\)/g, 'await response.json()')
        raw = raw.replace(/JSON\.parse\(await\s+(\w+)\.text\(\)\)/g, 'await $1.json()')
        return raw.split('\n').map(l => `  ${l}`).join('\n')
      } catch {
        return '  // TODO: statement could not be generated'
      }
    })
    .join('\n')
}
