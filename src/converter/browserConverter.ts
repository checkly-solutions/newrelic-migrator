/**
 * Converts a NewRelic Scripted Browser script ($browser/$driver Selenium API)
 * into a Playwright test using async/await.
 *
 * Strategy:
 *  1. Pre-process text (strip NR require()s, $env.KEY → process.env.KEY)
 *  2. Parse with @babel/parser
 *  3. Recursively flatten .then() promise chains into await statements
 *  4. Map $browser.* / $driver.By.* / assert.* to Playwright equivalents
 *  5. Emit final code with @babel/generator + wrap in test() template
 */

import * as parser from '@babel/parser'
import * as t from '@babel/types'

// ESM/CJS interop for @babel/generator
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

export function convertBrowserScript(script: string, monitorName: string): ConversionResult {
  const ctx = makeContext()
  try {
    const preprocessed = preprocessScript(script, ctx)
    const ast = parser.parse(preprocessed, {
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      errorRecovery: true,
    })

    const bodyStatements: t.Statement[] = []

    for (const node of ast.program.body) {
      if (t.isExpressionStatement(node)) {
        const result = flattenExpr(node.expression, ctx)
        bodyStatements.push(...result.stmts)
        // If the expression produces an async value that was never consumed, await it
        if (result.valueExpr && result.isAsync) {
          bodyStatements.push(t.expressionStatement(t.awaitExpression(result.valueExpr)))
        }
      } else if (t.isVariableDeclaration(node)) {
        bodyStatements.push(transformVarDecl(node, ctx))
      } else if (!t.isEmptyStatement(node)) {
        // Keep other statements (if/while/try/etc.) — they may already be valid TS
        bodyStatements.push(node as t.Statement)
      }
    }

    const bodyCode = statementsToCode(bodyStatements)
    const name = monitorName.replace(/'/g, "\\'")

    const code = [
      `// Playwright test — auto-converted from NewRelic SCRIPT_BROWSER`,
      `import { test, expect } from '@playwright/test'`,
      ``,
      `test('${name}', async ({ page }) => {`,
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
  declaredVars: Set<string>
  warn(msg: string): void
  uniqueVar(name: string): string
}

function makeContext(): Ctx {
  const warnings: string[] = []
  const declaredVars = new Set<string>()
  return {
    warnings,
    declaredVars,
    warn(msg) { warnings.push(msg) },
    uniqueVar(name) {
      if (!declaredVars.has(name)) { declaredVars.add(name); return name }
      let i = 2
      while (declaredVars.has(`${name}${i}`)) i++
      const unique = `${name}${i}`
      declaredVars.add(unique)
      return unique
    },
  }
}

// ---------------------------------------------------------------------------
// Pre-processing
// ---------------------------------------------------------------------------

function preprocessScript(script: string, ctx: Ctx): string {
  let s = script

  // Remove NR-specific require() imports
  s = s.replace(/(?:var|const|let)\s+\w+\s*=\s*require\(['"][^'"]+['"]\)\s*;?\n?/g, '')

  // $env.KEY → process.env.KEY
  const envRefs = [...new Set([...s.matchAll(/\$env\.([A-Z0-9_]+)/g)].map(m => m[1]))]
  if (envRefs.length > 0) {
    ctx.warn(`$env references replaced: ${envRefs.join(', ')} → process.env.*`)
    s = s.replace(/\$env\.([A-Z0-9_]+)/g, 'process.env.$1')
  }

  return s
}

// ---------------------------------------------------------------------------
// $driver.By.xxx(arg) → Playwright selector string
// ---------------------------------------------------------------------------

function byArgToSelector(node: t.Node, ctx: Ctx): string {
  if (!t.isCallExpression(node)) {
    ctx.warn('Unknown $driver.By usage — selector may need manual fix')
    return '/* TODO: unknown selector */'
  }
  const callee = node.callee
  if (!t.isMemberExpression(callee) || !t.isIdentifier(callee.property)) {
    ctx.warn('Unknown $driver.By usage')
    return '/* TODO */'
  }
  const method = callee.property.name
  const arg = node.arguments[0]
  const val = t.isStringLiteral(arg) ? arg.value : null

  if (!val) {
    ctx.warn(`$driver.By.${method} with dynamic argument — selector kept as placeholder`)
    return `/* TODO: By.${method}(...) */`
  }

  switch (method) {
    case 'id':              return `#${val}`
    case 'css':             return val
    case 'xpath':           return `xpath=${val}`
    case 'name':            return `[name="${val}"]`
    case 'className':       return `.${val}`
    case 'tagName':         return val
    case 'linkText':        return val   // ideally: getByRole('link', {name: val})
    case 'partialLinkText': return val
    default:
      ctx.warn(`Unknown By.${method} — used selector value as-is`)
      return val
  }
}

// ---------------------------------------------------------------------------
// Simple identifier rename inside an AST subtree (for callback param de-shadow)
// ---------------------------------------------------------------------------

function renameInBody(stmts: t.Statement[], oldName: string, newName: string): void {
  if (oldName === newName) return
  function walk(n: t.Node): void {
    if (t.isIdentifier(n) && n.name === oldName) { n.name = newName; return }
    for (const key of Object.keys(n)) {
      const v = (n as any)[key]
      if (!v || typeof v !== 'object') continue
      if (Array.isArray(v)) { v.forEach(c => { if (c && typeof c.type === 'string') walk(c) }) }
      else if (typeof v.type === 'string') walk(v)
    }
  }
  stmts.forEach(walk)
}

// ---------------------------------------------------------------------------
// Element method mapping: NR Selenium → Playwright
// ---------------------------------------------------------------------------

interface MethodInfo { pwMethod: string; isAsync: boolean; isVoid: boolean }

const ELEM_METHODS: Record<string, MethodInfo> = {
  click:          { pwMethod: 'click',          isAsync: true,  isVoid: true  },
  sendKeys:       { pwMethod: 'fill',            isAsync: true,  isVoid: true  },
  clear:          { pwMethod: 'clear',           isAsync: true,  isVoid: true  },
  submit:         { pwMethod: 'press',           isAsync: true,  isVoid: true  },
  getText:        { pwMethod: 'textContent',     isAsync: true,  isVoid: false },
  getAttribute:   { pwMethod: 'getAttribute',    isAsync: true,  isVoid: false },
  isDisplayed:    { pwMethod: 'isVisible',       isAsync: true,  isVoid: false },
  isEnabled:      { pwMethod: 'isEnabled',       isAsync: true,  isVoid: false },
  isSelected:     { pwMethod: 'isChecked',       isAsync: true,  isVoid: false },
  getTagName:     { pwMethod: 'evaluate',        isAsync: true,  isVoid: false },
  hover:          { pwMethod: 'hover',           isAsync: true,  isVoid: true  },
  getSize:        { pwMethod: 'boundingBox',     isAsync: true,  isVoid: false },
  getLocation:    { pwMethod: 'boundingBox',     isAsync: true,  isVoid: false },
  getCssValue:    { pwMethod: 'evaluate',        isAsync: true,  isVoid: false },
}

// ---------------------------------------------------------------------------
// Core: flatten an expression into a list of await statements
// ---------------------------------------------------------------------------

interface FlatResult {
  stmts: t.Statement[]
  valueExpr?: t.Expression  // value produced by this expression (for binding to param)
  isAsync: boolean           // does valueExpr need `await`?
}

function flattenExpr(expr: t.Expression, ctx: Ctx): FlatResult {

  // ── expr.catch(handler) → flatten the chain, wrap in try/catch ──────────
  // We never silently drop a .catch handler — its body is preserved verbatim
  // inside a try/catch that wraps the flattened promise chain. This keeps
  // any custom logging, retries, or error transformation intact while still
  // letting the chain be converted to async/await.
  if (
    t.isCallExpression(expr) &&
    t.isMemberExpression(expr.callee) &&
    t.isIdentifier(expr.callee.property, { name: 'catch' })
  ) {
    const base = expr.callee.object as t.Expression
    const handler = expr.arguments[0]
    const baseResult = flattenExpr(base, ctx)

    if (!handler || (!t.isFunctionExpression(handler) && !t.isArrowFunctionExpression(handler))) {
      // No usable handler — keep the chain as-is and emit a note
      ctx.warn('.catch() with non-function argument — error handling not preserved')
      return baseResult
    }

    const errParam = handler.params[0]
    const errName = t.isIdentifier(errParam) ? errParam.name : 'err'
    const handlerBody = t.isBlockStatement(handler.body)
      ? handler.body.body
      : [t.expressionStatement(handler.body as t.Expression)]

    // Materialise the base chain's trailing async value so nothing is lost
    const tryStmts: t.Statement[] = [...baseResult.stmts]
    if (baseResult.valueExpr && baseResult.isAsync) {
      tryStmts.push(t.expressionStatement(t.awaitExpression(baseResult.valueExpr)))
    }

    const tryCatch = t.tryStatement(
      t.blockStatement(tryStmts),
      t.catchClause(t.identifier(errName), t.blockStatement(handlerBody)),
    )

    return { stmts: [tryCatch], isAsync: false }
  }

  // ── expr.then(callback) ─────────────────────────────────────────────────
  if (
    t.isCallExpression(expr) &&
    t.isMemberExpression(expr.callee) &&
    t.isIdentifier(expr.callee.property, { name: 'then' }) &&
    expr.arguments.length >= 1
  ) {
    const base = expr.callee.object as t.Expression
    const cbArg = expr.arguments[0]
    if (!t.isFunctionExpression(cbArg) && !t.isArrowFunctionExpression(cbArg)) {
      ctx.warn('.then() with non-function argument — manual review needed')
      return { stmts: [], isAsync: false }
    }
    const cb = cbArg as t.FunctionExpression | t.ArrowFunctionExpression

    const baseResult = flattenExpr(base, ctx)
    const stmts: t.Statement[] = [...baseResult.stmts]

    // Bind callback param to base's produced value
    if (cb.params.length > 0 && baseResult.valueExpr) {
      const param = cb.params[0]
      if (t.isIdentifier(param)) {
        const originalName = param.name
        const uniqueName = ctx.uniqueVar(originalName)

        // Rename references in callback body if name was taken
        const bodyStmts = t.isBlockStatement(cb.body)
          ? [...cb.body.body]
          : [t.returnStatement(cb.body as t.Expression)]
        renameInBody(bodyStmts, originalName, uniqueName)

        const init = baseResult.isAsync
          ? t.awaitExpression(baseResult.valueExpr)
          : baseResult.valueExpr
        stmts.push(t.variableDeclaration('const', [
          t.variableDeclarator(t.identifier(uniqueName), init),
        ]))

        const bodyResult = flattenBody(bodyStmts, ctx)
        stmts.push(...bodyResult.stmts)
        return { stmts, valueExpr: bodyResult.valueExpr, isAsync: bodyResult.isAsync ?? false }
      }
    } else if (baseResult.valueExpr && baseResult.isAsync) {
      // No param to bind, but side-effectful async call must be awaited
      stmts.push(t.expressionStatement(t.awaitExpression(baseResult.valueExpr)))
    }

    // No param (or no valueExpr): just process callback body
    const cbBody = t.isBlockStatement(cb.body)
      ? [...cb.body.body]
      : [t.returnStatement(cb.body as t.Expression)]
    const bodyResult = flattenBody(cbBody, ctx)
    stmts.push(...bodyResult.stmts)
    return { stmts, valueExpr: bodyResult.valueExpr, isAsync: bodyResult.isAsync ?? false }
  }

  // ── $browser.get(url) → page.goto(url) ──────────────────────────────────
  if (isBrowserCall(expr, 'get')) {
    const url = (expr as t.CallExpression).arguments[0] as t.Expression
    return {
      stmts: [],
      valueExpr: memberCall('page', 'goto', [url]),
      isAsync: true,
    }
  }

  // ── $browser.findElement(By.xxx) → page.locator(selector) ───────────────
  if (isBrowserCall(expr, 'findElement')) {
    const byArg = (expr as t.CallExpression).arguments[0]
    const selector = byArgToSelector(byArg as t.Node, ctx)
    return {
      stmts: [],
      valueExpr: memberCall('page', 'locator', [t.stringLiteral(selector)]),
      isAsync: false,  // page.locator() is synchronous
    }
  }

  // ── $browser.waitForElement(By.xxx, timeout) ────────────────────────────
  // Same shape as waitForAndFindElement — returns a located element after
  // waiting for it. Playwright equivalent: locator().waitFor() then use the
  // locator as the result.
  if (isBrowserCall(expr, 'waitForElement') || isBrowserCall(expr, 'waitForVisible')) {
    const args = (expr as t.CallExpression).arguments
    const byArg = args[0]
    const timeout = args[1] as t.Expression | undefined
    const selector = byArgToSelector(byArg as t.Node, ctx)
    const locatorExpr = memberCall('page', 'locator', [t.stringLiteral(selector)])
    const waitOpts: t.Expression[] = timeout
      ? [t.objectExpression([t.objectProperty(t.identifier('timeout'), timeout)])]
      : []
    const varName = ctx.uniqueVar('locator')
    const stmts: t.Statement[] = [
      t.variableDeclaration('const', [
        t.variableDeclarator(t.identifier(varName), locatorExpr),
      ]),
      t.expressionStatement(
        t.awaitExpression(
          t.callExpression(
            t.memberExpression(t.identifier(varName), t.identifier('waitFor')),
            waitOpts,
          )
        )
      ),
    ]
    return { stmts, valueExpr: t.identifier(varName), isAsync: false }
  }

  // ── $browser.waitForAndFindElement(By.xxx, timeout) ─────────────────────
  if (isBrowserCall(expr, 'waitForAndFindElement')) {
    const args = (expr as t.CallExpression).arguments
    const byArg = args[0]
    const timeout = args[1] as t.Expression | undefined
    const selector = byArgToSelector(byArg as t.Node, ctx)
    const locatorExpr = memberCall('page', 'locator', [t.stringLiteral(selector)])
    const waitArgs = timeout
      ? [t.objectExpression([t.objectProperty(t.identifier('timeout'), timeout)])]
      : []
    // emit: await page.locator(sel).waitFor(opts)
    const waitCall = t.awaitExpression(
      t.callExpression(t.memberExpression(locatorExpr, t.identifier('waitFor')), waitArgs)
    )
    const varName = ctx.uniqueVar('locator')
    const stmts: t.Statement[] = [
      t.variableDeclaration('const', [
        t.variableDeclarator(t.identifier(varName), locatorExpr),
      ]),
      t.expressionStatement(
        t.awaitExpression(
          t.callExpression(
            t.memberExpression(t.identifier(varName), t.identifier('waitFor')),
            waitArgs,
          )
        )
      ),
    ]
    return { stmts, valueExpr: t.identifier(varName), isAsync: false }
  }

  // ── $browser.sleep(ms) → page.waitForTimeout(ms) ────────────────────────
  if (isBrowserCall(expr, 'sleep')) {
    const args = (expr as t.CallExpression).arguments as t.Expression[]
    ctx.warn('$browser.sleep() converted to page.waitForTimeout() — consider removing it')
    return { stmts: [], valueExpr: memberCall('page', 'waitForTimeout', args), isAsync: true }
  }

  // ── $browser.getCurrentUrl() → page.url() ───────────────────────────────
  if (isBrowserCall(expr, 'getCurrentUrl')) {
    return { stmts: [], valueExpr: memberCall('page', 'url', []), isAsync: false }
  }

  // ── $browser.getTitle() → page.title() ──────────────────────────────────
  if (isBrowserCall(expr, 'getTitle')) {
    return { stmts: [], valueExpr: memberCall('page', 'title', []), isAsync: true }
  }

  // ── $browser.executeScript(fn, ...args) → page.evaluate(fn, ...args) ────
  if (isBrowserCall(expr, 'executeScript')) {
    const args = (expr as t.CallExpression).arguments as t.Expression[]
    // Special-case scrollIntoView: NR scripts commonly do
    //   $browser.executeScript("arguments[0].scrollIntoView(true);", element)
    // Playwright exposes this directly on the locator. We ONLY collapse when
    // the executed string is a pure scrollIntoView call — nothing else — so
    // we don't lose any sibling DOM manipulation hidden in the same string.
    const first = args[0]
    if (
      t.isStringLiteral(first) &&
      isPureScrollIntoView(first.value) &&
      args[1]
    ) {
      return {
        stmts: [],
        valueExpr: t.callExpression(
          t.memberExpression(args[1], t.identifier('scrollIntoViewIfNeeded')),
          [],
        ),
        isAsync: true,
      }
    }
    ctx.warn('$browser.executeScript() → page.evaluate() — verify JS context still applies')
    return { stmts: [], valueExpr: memberCall('page', 'evaluate', args), isAsync: true }
  }

  // ── $browser.actions().xxx → manual ─────────────────────────────────────
  if (isBrowserCall(expr, 'actions')) {
    ctx.warn('$browser.actions() (Actions chain) not auto-converted — manual rewrite needed')
    return { stmts: [todoComment('TODO: convert $browser.actions() chain to Playwright mouse/keyboard API')], isAsync: false }
  }

  // ── element.method() ────────────────────────────────────────────────────
  if (t.isCallExpression(expr) && t.isMemberExpression(expr.callee) && t.isIdentifier(expr.callee.property)) {
    const methodName = expr.callee.property.name
    const info = ELEM_METHODS[methodName]
    if (info) {
      let args = (expr as t.CallExpression).arguments as t.Expression[]
      if (methodName === 'submit') args = [t.stringLiteral('Enter')]
      return {
        stmts: [],
        valueExpr: t.callExpression(
          t.memberExpression(expr.callee.object, t.identifier(info.pwMethod)),
          args,
        ),
        isAsync: info.isAsync,
      }
    }
  }

  // ── Fallback ─────────────────────────────────────────────────────────────
  try {
    const raw = generate(expr as any).code
    ctx.warn(`Could not fully convert: ${raw.slice(0, 80)} — kept as-is`)
  } catch {
    ctx.warn('Unknown expression — kept as-is')
  }
  return { stmts: [], valueExpr: expr, isAsync: false }
}

// ---------------------------------------------------------------------------
// Process a callback body (list of statements)
// ---------------------------------------------------------------------------

function flattenBody(stmts: t.Statement[], ctx: Ctx): { stmts: t.Statement[]; valueExpr?: t.Expression; isAsync?: boolean } {
  const result: t.Statement[] = []
  let lastValueExpr: t.Expression | undefined
  let lastIsAsync = false

  for (const stmt of stmts) {
    // return <promise_chain> → flatten it AND remember the value so that the
    // surrounding .then() chain can propagate it to the next callback's param.
    if (t.isReturnStatement(stmt) && stmt.argument) {
      const ret = flattenExpr(stmt.argument, ctx)
      result.push(...ret.stmts)
      lastValueExpr = ret.valueExpr
      lastIsAsync = ret.isAsync
      // Note: we intentionally do NOT emit an `await` here. The outer .then()
      // handler will either bind the value to a param (and await it during
      // binding) or, if the chain ends, the top-level flush will await it.
      continue
    }

    // assert.equal/ok/notEqual → expect()
    if (
      t.isExpressionStatement(stmt) &&
      t.isCallExpression(stmt.expression) &&
      t.isMemberExpression(stmt.expression.callee) &&
      t.isIdentifier((stmt.expression.callee as t.MemberExpression).object, { name: 'assert' })
    ) {
      result.push(...transformAssert(stmt.expression as t.CallExpression, ctx))
      continue
    }

    // expr.then(...) used as statement (not returned) → flatten
    if (
      t.isExpressionStatement(stmt) &&
      t.isCallExpression(stmt.expression) &&
      t.isMemberExpression(stmt.expression.callee) &&
      t.isIdentifier((stmt.expression.callee as t.MemberExpression).property, { name: 'then' })
    ) {
      const ret = flattenExpr(stmt.expression, ctx)
      result.push(...ret.stmts)
      if (ret.valueExpr && ret.isAsync) {
        result.push(t.expressionStatement(t.awaitExpression(ret.valueExpr)))
      }
      continue
    }

    // element action used as expression statement → add await
    if (t.isExpressionStatement(stmt) && t.isCallExpression(stmt.expression)) {
      const ce = stmt.expression
      if (t.isMemberExpression(ce.callee) && t.isIdentifier(ce.callee.property)) {
        const info = ELEM_METHODS[ce.callee.property.name]
        if (info && info.isAsync) {
          let args = ce.arguments as t.Expression[]
          if (ce.callee.property.name === 'submit') args = [t.stringLiteral('Enter')]
          result.push(t.expressionStatement(
            t.awaitExpression(t.callExpression(
              t.memberExpression(ce.callee.object, t.identifier(info.pwMethod)),
              args,
            ))
          ))
          continue
        }
      }
    }

    // Variable declarations (may contain findElement etc.)
    if (t.isVariableDeclaration(stmt)) {
      result.push(transformVarDecl(stmt, ctx))
      continue
    }

    // Keep everything else as-is (if/while/try blocks, etc.)
    result.push(stmt)
  }

  return { stmts: result, valueExpr: lastValueExpr, isAsync: lastIsAsync }
}

// ---------------------------------------------------------------------------
// assert.* → expect() transformation
// ---------------------------------------------------------------------------

function transformAssert(call: t.CallExpression, ctx: Ctx): t.Statement[] {
  const prop = (call.callee as t.MemberExpression).property
  const method = t.isIdentifier(prop) ? prop.name : ''
  const [a0, a1] = call.arguments as t.Expression[]

  // Heuristic for arg order: NR scripts often write assert.equal(expected, actual)
  // but Node's assert.equal(actual, expected). We detect by checking which arg is
  // a literal — if the first is a literal and the second is an identifier, first = expected.
  function splitActualExpected(
    first: t.Expression, second: t.Expression
  ): [t.Expression, t.Expression] {
    const firstIsLiteral = t.isStringLiteral(first) || t.isNumericLiteral(first) || t.isBooleanLiteral(first) || t.isNullLiteral(first)
    const secondIsIdent = t.isIdentifier(second) || t.isMemberExpression(second)
    if (firstIsLiteral && secondIsIdent) return [second, first]  // [actual, expected]
    return [first, second]  // [actual, expected] — standard Node order
  }

  const expect_call = (actual: t.Expression) =>
    t.callExpression(t.identifier('expect'), [actual])

  const matcher = (actual: t.Expression, matcherName: string, args: t.Expression[]) =>
    t.expressionStatement(
      t.callExpression(t.memberExpression(expect_call(actual), t.identifier(matcherName)), args)
    )

  const not_matcher = (actual: t.Expression, matcherName: string, args: t.Expression[]) =>
    t.expressionStatement(
      t.callExpression(
        t.memberExpression(
          t.memberExpression(expect_call(actual), t.identifier('not')),
          t.identifier(matcherName),
        ),
        args,
      )
    )

  switch (method) {
    case 'equal':
    case 'strictEqual': {
      const [actual, expected] = splitActualExpected(a0, a1)
      return [matcher(actual, 'toBe', [expected])]
    }
    case 'notEqual':
    case 'notStrictEqual': {
      const [actual, expected] = splitActualExpected(a0, a1)
      return [not_matcher(actual, 'toBe', [expected])]
    }
    case 'deepEqual':
    case 'deepStrictEqual': {
      const [actual, expected] = splitActualExpected(a0, a1)
      return [matcher(actual, 'toEqual', [expected])]
    }
    case 'ok':
      return [matcher(a0, 'toBeTruthy', [])]
    case 'fail':
      return [t.expressionStatement(t.callExpression(
        t.memberExpression(t.identifier('expect'), t.identifier('fail')),
        a0 ? [a0] : [],
      ))]
    case 'match':
      return [matcher(a0, 'toMatch', [a1])]
    case 'include':
      return [matcher(a0, 'toContain', [a1])]
    default:
      ctx.warn(`assert.${method}() not converted — manual review needed`)
      return [t.expressionStatement(call)]
  }
}

// ---------------------------------------------------------------------------
// Variable declaration transformation
// ---------------------------------------------------------------------------

function transformVarDecl(decl: t.VariableDeclaration, ctx: Ctx): t.VariableDeclaration {
  const declarations = decl.declarations.map(d => {
    if (!d.init) return d
    if (isBrowserCall(d.init, 'findElement')) {
      const byArg = (d.init as t.CallExpression).arguments[0]
      const selector = byArgToSelector(byArg as t.Node, ctx)
      return t.variableDeclarator(d.id, memberCall('page', 'locator', [t.stringLiteral(selector)]))
    }
    return d
  })
  return t.variableDeclaration(decl.kind === 'var' ? 'const' : decl.kind, declarations)
}

// ---------------------------------------------------------------------------
// Code generation helpers
// ---------------------------------------------------------------------------

function statementsToCode(stmts: t.Statement[]): string {
  return stmts.map(stmt => {
    try {
      const raw = generate(stmt as any).code
      // Indent each line 2 spaces
      return raw.split('\n').map(l => `  ${l}`).join('\n')
    } catch {
      return '  // TODO: statement could not be generated'
    }
  }).join('\n')
}

function todoComment(msg: string): t.Statement {
  const comment: t.InnerCommentBlock = { type: 'CommentBlock', value: ` ${msg} ` }
  const stmt = t.noop()
  ;(stmt as any).innerComments = [comment]
  return stmt
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

/**
 * Returns true only if the JS source `s` does nothing other than call
 * `arguments[0].scrollIntoView(...)` (with optional whitespace, semicolons,
 * and an optional `return` keyword). Anything else — extra statements,
 * other method calls, property reads — disqualifies the string so the
 * caller falls back to a faithful page.evaluate() translation.
 */
function isPureScrollIntoView(s: string): boolean {
  const trimmed = s.trim().replace(/;+\s*$/, '')
  // Allow: `arguments[0].scrollIntoView()`, `...scrollIntoView(true)`,
  // `...scrollIntoView({block: 'center'})`, optionally prefixed by `return `.
  return /^(?:return\s+)?arguments\s*\[\s*0\s*\]\s*\.\s*scrollIntoView\s*\([^()]*\)\s*$/.test(trimmed)
}

function isBrowserCall(node: t.Node, method: string): node is t.CallExpression {
  return (
    t.isCallExpression(node) &&
    t.isMemberExpression(node.callee) &&
    t.isIdentifier((node.callee as t.MemberExpression).object, { name: '$browser' }) &&
    t.isIdentifier((node.callee as t.MemberExpression).property, { name: method })
  )
}

function memberCall(obj: string, method: string, args: t.Expression[]): t.CallExpression {
  return t.callExpression(t.memberExpression(t.identifier(obj), t.identifier(method)), args)
}
