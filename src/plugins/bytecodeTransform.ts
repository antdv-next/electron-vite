/* eslint-disable @typescript-eslint/no-explicit-any */
import { type Rolldown, parseSync } from 'vite'
import MagicString from 'magic-string'

/**
 * Chunk transforms required by the bytecode plugin, built on Oxc's parser
 * (re-exported by Vite) plus `magic-string`.
 *
 * Two transforms share a single parse and a single `MagicString` instance so
 * that the generated source map stays accurate:
 *
 * - `transformArrowFunctions`: lower arrow functions to function expressions,
 *   because V8 does not emit reusable bytecode for them.
 * - `protectedStrings`: replace literal strings with a `String.fromCharCode`
 *   call so they do not appear verbatim in the emitted bundle.
 */
export interface BytecodeTransformOptions {
  transformArrowFunctions?: boolean
  protectedStrings?: Set<string>
  sourcemap?: boolean
}

export interface BytecodeTransformResult {
  code: string
  map?: Rolldown.SourceMapInput
}

type Node = Record<string, any>

/** Frames that own a dynamic `this` / `arguments` / `new.target` binding. */
type FrameKind = 'program' | 'function' | 'staticBlock' | 'classField' | 'arrow'

interface Frame {
  kind: FrameKind
  node: Node
  /** Only set for `arrow` frames. */
  arrow?: ArrowRecord
}

interface ArrowRecord {
  node: Node
  /** Nearest enclosing non-arrow frame, i.e. where hoisted bindings must go. */
  owner: Frame
  /** Enclosing arrow frames, innermost first, up to (excluding) `owner`. */
  chain: ArrowRecord[]
  /** Contains `super`, so it cannot become a function expression. */
  hasSuper: boolean
  converted: boolean
  /** Needs `.bind(this)` because the owner is a class field initializer. */
  needsBind: boolean
}

interface BindingRef {
  node: Node
  kind: 'this' | 'arguments' | 'newTarget'
  owner: Frame
  chain: ArrowRecord[]
}

/**
 * Pick an identifier that cannot collide with anything already in the chunk.
 * Cheaper and safer than full scope analysis for a whole-chunk transform.
 */
function uniqueName(code: string, base: string): string {
  let name = base
  while (code.includes(name)) {
    name += '$'
  }
  return name
}

/** Offset right after the directive prologue of a statement list. */
function afterDirectives(body: Node[], fallback: number): number {
  let end = fallback
  for (const stmt of body) {
    if (stmt.type === 'ExpressionStatement' && stmt.directive !== undefined && stmt.directive !== null) {
      end = stmt.end
    } else {
      break
    }
  }
  return end
}

/**
 * `arguments` and string literals must not be rewritten when they are really a
 * property name or a non-computed key rather than a reference.
 */
function isNonReferencePosition(parent: Node | null, key: string | null): boolean {
  if (!parent) return false
  if (parent.type === 'MemberExpression' && key === 'property' && !parent.computed) return true
  if ((parent.type === 'Property' || parent.type === 'MethodDefinition') && key === 'key' && !parent.computed) {
    return true
  }
  if (parent.type === 'PropertyDefinition' && key === 'key' && !parent.computed) return true
  return false
}

export function transformBytecodeChunk(
  code: string,
  id: string,
  options: BytecodeTransformOptions = {}
): BytecodeTransformResult | null {
  const { transformArrowFunctions = false, protectedStrings, sourcemap = false } = options
  const protect = protectedStrings && protectedStrings.size > 0

  if (!transformArrowFunctions && !protect) {
    return null
  }

  const { program, errors } = parseSync(id, code)
  if (errors.length > 0) {
    throw new Error(`[bytecode] failed to parse ${id}: ${errors[0].message}`)
  }

  const stack: Frame[] = []
  const arrows: ArrowRecord[] = []
  const bindings: BindingRef[] = []
  const stringReplacements: { start: number; end: number; value: string }[] = []
  /** Start offsets of expression statements, used to decide when to add parens. */
  const statementStarts = new Set<number>()

  const currentArrowChain = (): ArrowRecord[] => {
    const chain: ArrowRecord[] = []
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].kind !== 'arrow') break
      chain.push(stack[i].arrow!)
    }
    return chain
  }

  const currentOwner = (): Frame => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].kind !== 'arrow') return stack[i]
    }
    return stack[0]
  }

  const recordBinding = (node: Node, kind: BindingRef['kind']): void => {
    const chain = currentArrowChain()
    if (chain.length === 0) return
    bindings.push({ node, kind, owner: currentOwner(), chain })
  }

  const withFrame = (kind: FrameKind, node: Node, arrow: ArrowRecord | undefined, fn: () => void): void => {
    stack.push({ kind, node, arrow })
    fn()
    stack.pop()
  }

  const walk = (node: any, parent: Node | null, key: string | null): void => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const child of node) walk(child, parent, key)
      return
    }
    const type: string | undefined = node.type
    if (!type) {
      for (const k of Object.keys(node)) {
        if (k === 'start' || k === 'end') continue
        walk(node[k], parent, key)
      }
      return
    }

    switch (type) {
      case 'ExpressionStatement': {
        statementStarts.add(node.start)
        break
      }
      case 'ArrowFunctionExpression': {
        const record: ArrowRecord = {
          node,
          owner: currentOwner(),
          chain: currentArrowChain(),
          hasSuper: false,
          converted: false,
          needsBind: false
        }
        arrows.push(record)
        withFrame('arrow', node, record, () => {
          walk(node.params, node, 'params')
          walk(node.body, node, 'body')
        })
        return
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression': {
        withFrame('function', node, undefined, () => {
          walk(node.params, node, 'params')
          walk(node.body, node, 'body')
        })
        return
      }
      case 'PropertyDefinition': {
        walk(node.key, node, 'key')
        walk(node.decorators, node, 'decorators')
        withFrame('classField', node, undefined, () => {
          walk(node.value, node, 'value')
        })
        return
      }
      case 'StaticBlock': {
        withFrame('staticBlock', node, undefined, () => {
          walk(node.body, node, 'body')
        })
        return
      }
      case 'ThisExpression': {
        recordBinding(node, 'this')
        return
      }
      case 'Super': {
        // Every arrow between `super` and its method must stay an arrow.
        for (const arrow of currentArrowChain()) {
          arrow.hasSuper = true
        }
        return
      }
      case 'MetaProperty': {
        if (node.meta?.name === 'new' && node.property?.name === 'target') {
          recordBinding(node, 'newTarget')
          return
        }
        break
      }
      case 'Identifier': {
        if (node.name === 'arguments' && !isNonReferencePosition(parent, key)) {
          recordBinding(node, 'arguments')
        }
        return
      }
      case 'Literal': {
        if (
          protect &&
          typeof node.value === 'string' &&
          !isProtectedStringExempt(parent, key) &&
          protectedStrings!.has(node.value)
        ) {
          stringReplacements.push({ start: node.start, end: node.end, value: node.value })
        }
        return
      }
      case 'TemplateLiteral': {
        // Only a fully static template literal can be replaced safely.
        if (protect && node.expressions.length === 0 && node.quasis.length === 1) {
          const value = node.quasis[0].value?.cooked
          if (typeof value === 'string' && protectedStrings!.has(value)) {
            stringReplacements.push({ start: node.start, end: node.end, value })
            return
          }
        }
        break
      }
    }

    for (const k of Object.keys(node)) {
      if (k === 'type' || k === 'start' || k === 'end') continue
      walk(node[k], node, k)
    }
  }

  stack.push({ kind: 'program', node: program })
  walk(program.body, program, 'body')
  stack.pop()

  const s = new MagicString(code)

  if (transformArrowFunctions) {
    emitArrowFunctions(code, s, program, arrows, bindings, statementStarts)
  }

  for (const { start, end, value } of stringReplacements) {
    s.overwrite(start, end, createFromCharCodeCall(value))
  }

  if (!s.hasChanged()) {
    return null
  }

  return {
    code: s.toString(),
    map: sourcemap ? (s.generateMap({ hires: true, source: id }) as unknown as Rolldown.SourceMapInput) : undefined
  }
}

/** Positions where a string literal is not a plain value and must be left alone. */
function isProtectedStringExempt(parent: Node | null, key: string | null): boolean {
  if (!parent) return false
  // "use strict" and friends
  if (parent.type === 'ExpressionStatement' && parent.directive !== undefined && parent.directive !== null) return true
  // obj['property']
  if (parent.type === 'MemberExpression' && key === 'property' && parent.computed) return true
  // { 'key': value }
  if (parent.type === 'Property' && key === 'key' && !parent.computed) return true
  // class { 'key' = value }
  if ((parent.type === 'PropertyDefinition' || parent.type === 'MethodDefinition') && key === 'key') return true
  // require('fs'), import('mod'), import ... from 'mod', export ... from 'mod'
  if (parent.type === 'CallExpression' && key === 'arguments') {
    const callee = parent.callee
    if (callee?.type === 'Identifier' && callee.name === 'require') return true
  }
  if (key === 'source') {
    if (
      parent.type === 'ImportDeclaration' ||
      parent.type === 'ImportExpression' ||
      parent.type === 'ExportNamedDeclaration' ||
      parent.type === 'ExportAllDeclaration'
    ) {
      return true
    }
  }
  return false
}

function createFromCharCodeCall(value: string): string {
  const charCodes = Array.from(value).map(char => char.charCodeAt(0))
  return `(function (arr) { return String.fromCharCode(...arr); })([${charCodes.join(',')}])`
}

function emitArrowFunctions(
  code: string,
  s: MagicString,
  program: Node,
  arrows: ArrowRecord[],
  bindings: BindingRef[],
  statementStarts: Set<number>
): void {
  for (const arrow of arrows) {
    arrow.converted = !arrow.hasSuper
  }

  const names = {
    this: uniqueName(code, '_this'),
    arguments: uniqueName(code, '_arguments'),
    newTarget: uniqueName(code, '_newtarget')
  }

  const hoists = new Map<Frame, Set<BindingRef['kind']>>()

  for (const ref of bindings) {
    // The binding only changes meaning if at least one enclosing arrow became a
    // function expression.
    const converting = ref.chain.filter(arrow => arrow.converted)
    if (converting.length === 0) continue

    if (ref.owner.kind === 'classField') {
      // A class field initializer has no statement list to hoist into, so bind
      // the converted arrows to the surrounding `this` instead.
      if (ref.kind === 'this') {
        for (const arrow of converting) arrow.needsBind = true
      }
      continue
    }

    if (!hoists.has(ref.owner)) hoists.set(ref.owner, new Set())
    hoists.get(ref.owner)!.add(ref.kind)
    s.overwrite(ref.node.start, ref.node.end, names[ref.kind], { contentOnly: true })
  }

  for (const [frame, kinds] of hoists) {
    const decl =
      (kinds.has('this') ? `var ${names.this} = this;` : '') +
      (kinds.has('arguments') ? `var ${names.arguments} = arguments;` : '') +
      (kinds.has('newTarget') ? `var ${names.newTarget} = new.target;` : '')

    if (frame.kind === 'program') {
      s.appendLeft(afterDirectives(program.body, 0), decl)
    } else if (frame.kind === 'staticBlock') {
      // `node.start` points at `static`, so locate the block's opening brace.
      s.appendLeft(afterDirectives(frame.node.body, code.indexOf('{', frame.node.start) + 1), decl)
    } else {
      const body = frame.node.body
      if (body?.type === 'BlockStatement') {
        s.appendLeft(afterDirectives(body.body, body.start + 1), decl)
      }
    }
  }

  for (const arrow of arrows) {
    if (!arrow.converted) continue
    const node = arrow.node
    const needsParens = statementStarts.has(node.start)

    const params = node.params as Node[]
    const paramText = params.length ? code.slice(params[0].start, params[params.length - 1].end) : ''
    const arrowToken = code.lastIndexOf('=>', node.body.start)

    if (needsParens) s.appendLeft(node.start, '(')
    s.overwrite(node.start, arrowToken + 2, `${node.async ? 'async ' : ''}function (${paramText})`)

    if (node.body.type !== 'BlockStatement') {
      s.appendLeft(node.body.start, '{ return ')
      s.appendRight(node.body.end, '; }')
    }

    if (arrow.needsBind) s.appendRight(node.end, '.bind(this)')
    if (needsParens) s.appendRight(node.end, ')')
  }
}
