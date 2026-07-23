import { describe, expect, it } from 'vitest'
import { parseSync } from 'vite'
import { transformBytecodeChunk } from '../src/plugins/bytecodeTransform'

function lower(code: string): string {
  const result = transformBytecodeChunk(code, 'chunk.js', { transformArrowFunctions: true })
  return result ? result.code : code
}

function protect(code: string, strings: string[]): string {
  const result = transformBytecodeChunk(code, 'chunk.js', { protectedStrings: new Set(strings) })
  return result ? result.code : code
}

/** Assert the produced source is still valid JavaScript. */
function expectParsable(code: string): void {
  const { errors } = parseSync('out.js', code, { sourceType: 'module' })
  expect(errors.map(e => e.message)).toEqual([])
}

function countArrows(code: string): number {
  let count = 0
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    const n = node as Record<string, unknown>
    if (n.type === 'ArrowFunctionExpression') count++
    for (const key of Object.keys(n)) {
      if (key === 'start' || key === 'end' || key === 'type') continue
      walk(n[key])
    }
  }
  walk(parseSync('out.js', code, { sourceType: 'module' }).program)
  return count
}

/**
 * Run a snippet before and after the transform and compare what it produces.
 * The snippet reports through a `report` function injected into its scope.
 */
function runBoth(source: string): { before: unknown; after: unknown; output: string } {
  const output = lower(source)
  const exec = (code: string): unknown => {
    let captured: unknown
    const fn = new Function('report', `"use strict";${code}`)
    fn((value: unknown) => {
      captured = value
    })
    return captured
  }
  return { before: exec(source), after: exec(output), output }
}

/**
 * Assert the transform preserves behaviour *and* actually did its job — without
 * the arrow-count check a transform that silently does nothing would pass.
 */
function expectEquivalent(source: string, expectedArrowsLeft = 0): string {
  const { before, after, output } = runBoth(source)
  expectParsable(output)
  expect(after).toEqual(before)
  expect(countArrows(output)).toBe(expectedArrowsLeft)
  return output
}

describe('arrow function lowering', () => {
  it('lowers a concise-body arrow', () => {
    expect(lower(`const f = a => a + 1;`)).toBe(`const f = function (a) { return a + 1; };`)
  })

  it('lowers a block-body arrow', () => {
    expect(lower(`const f = (a) => { return a; };`)).toBe(`const f = function (a) { return a; };`)
  })

  it('keeps the async modifier', () => {
    expect(lower(`const f = async a => a;`)).toBe(`const f = async function (a) { return a; };`)
  })

  it('preserves destructuring, defaults and rest params', () => {
    const out = lower(`const f = ({ a, b = 2 }, ...rest) => a + b + rest.length;`)
    expect(out).toBe(`const f = function ({ a, b = 2 }, ...rest) { return a + b + rest.length; };`)
    expectParsable(out)
  })

  it('handles an arrow with no params', () => {
    expect(lower(`const f = () => 1;`)).toBe(`const f = function () { return 1; };`)
  })

  it('parenthesises an arrow in statement position', () => {
    const out = lower(`a => a;`)
    expect(out).toBe(`(function (a) { return a; });`)
    expectParsable(out)
  })

  it('leaves an IIFE working', () => {
    expect(expectEquivalent(`report((() => 7)());`)).toContain('function ()')
  })

  it('converts every arrow in a chunk', () => {
    const source = `
      const a = x => x;
      const b = (y) => { return y };
      [1, 2].forEach(v => a(v));
      const c = { m: () => 1, n: async () => 2 };
    `
    const out = lower(source)
    expect(countArrows(out)).toBe(0)
    expectParsable(out)
  })
})

describe('`this` handling', () => {
  it('hoists `this` in an object method', () => {
    expectEquivalent(`
      const o = { k: 3, m() { return [1, 2].map(v => v * this.k) } };
      report(o.m().join(','));
    `)
  })

  it('hoists `this` in a class method', () => {
    expectEquivalent(`
      class A { constructor() { this.k = 5 } m() { return [1, 2].map(v => v * this.k) } }
      report(new A().m().join(','));
    `)
  })

  it('handles nested arrows sharing one `this`', () => {
    expectEquivalent(`
      const o = { k: 9, m() { return (() => () => this.k)()() } };
      report(o.m());
    `)
  })

  it('gives each function scope its own hoisted binding', () => {
    expectEquivalent(`
      function outer() {
        this.v = 'outer';
        const a = () => this.v;
        function inner() { this.v = 'inner'; const b = () => this.v; return b() }
        return a() + '|' + inner.call({});
      }
      report(outer.call({}));
    `)
  })

  it('binds arrows inside class field initialisers', () => {
    const out = expectEquivalent(`
      class D { constructor() { this.q = 7 } p = () => this.q }
      report(new D().p());
    `)
    expect(out).toContain('.bind(this)')
  })

  it('binds nested arrows inside class field initialisers', () => {
    expectEquivalent(`
      class D { constructor() { this.q = 11 } p = () => () => this.q }
      report(new D().p()());
    `)
  })

  it('does not rewrite `this` inside a nested regular function', () => {
    expectEquivalent(`
      const o = {
        k: 1,
        m() {
          const a = () => this.k;
          const b = function () { return this.k };
          return a() + '|' + b.call({ k: 2 });
        }
      };
      report(o.m());
    `)
  })

  it('handles `this` inside a static block', () => {
    expectEquivalent(`
      class S { static x = 3; static { const f = () => this.x; report(f()) } }
    `)
  })

  it('hoists module-level `this` after the directive prologue', () => {
    const out = lower(`"use strict";\nconst f = () => this;`)
    expect(out.startsWith('"use strict";')).toBe(true)
    expectParsable(out)
  })
})

describe('`arguments` and `new.target` handling', () => {
  it('hoists `arguments`', () => {
    expectEquivalent(`
      function g() { const f = () => arguments[0] + arguments[1]; return f() }
      report(g(4, 5));
    `)
  })

  it('hoists `arguments` in a generator', () => {
    expectEquivalent(`
      function* gen() { const f = () => arguments.length; yield f() }
      report(gen(1, 2, 3).next().value);
    `)
  })

  it('does not touch `arguments` used as a property name', () => {
    const out = lower(`const o = { arguments: 1 }; const f = () => o.arguments;`)
    expect(out).toContain('o.arguments')
    expect(out).toContain('{ arguments: 1 }')
    expectParsable(out)
  })

  it('hoists `new.target`', () => {
    expectEquivalent(`
      function C() { const f = () => new.target; report(f() === C) }
      new C();
    `)
  })

  it('hoists several bindings for the same scope', () => {
    expectEquivalent(`
      function g() { const f = () => [this.v, arguments[0]].join('-'); return f() }
      report(g.call({ v: 'x' }, 'y'));
    `)
  })
})

describe('`super` handling', () => {
  it('leaves an arrow containing `super` alone', () => {
    expectEquivalent(
      `
      class B { m() { return 'B' } }
      class A extends B { m() { const f = () => super.m(); return f() } }
      report(new A().m());
    `,
      1
    )
  })

  it('leaves the whole enclosing arrow chain alone', () => {
    expectEquivalent(
      `
      class B { m() { return 'B' } }
      class A extends B { m() { const f = () => () => super.m(); return f()() } }
      report(new A().m());
    `,
      2
    )
  })

  it('still lowers sibling arrows in the same method', () => {
    expectEquivalent(
      `
      class B { m() { return 'B' } }
      class A extends B {
        m() {
          const withSuper = () => super.m();
          const plain = () => 'plain';
          return withSuper() + plain();
        }
      }
      report(new A().m());
    `,
      1
    )
  })

  it('rewrites `this` inside a retained arrow nested in a converted one', () => {
    expectEquivalent(
      `
      class B { m() { return 'B' } }
      class A extends B {
        constructor() { super(); this.v = 'v' }
        m() {
          const outer = () => { const inner = () => super.m() + this.v; return inner() };
          return outer();
        }
      }
      report(new A().m());
    `,
      2
    )
  })
})

describe('identifier collision safety', () => {
  it('picks a free name when `_this` is already taken', () => {
    const out = expectEquivalent(`
      const _this = 'taken';
      const o = { k: 1, m() { const f = () => this.k; return f() + _this } };
      report(o.m());
    `)
    expect(out).toContain('_this$')
  })
})

describe('protected strings', () => {
  it('replaces a matching string literal', () => {
    const out = protect(`const a = 'secret';`, ['secret'])
    expect(out).not.toContain('secret')
    expect(out).toContain('String.fromCharCode')
    expectParsable(out)
  })

  it('produces the original value at runtime', () => {
    const out = protect(`report('secret');`, ['secret'])
    const exec = (code: string): unknown => {
      let captured: unknown
      new Function('report', code)((v: unknown) => {
        captured = v
      })
      return captured
    }
    expect(exec(out)).toBe('secret')
  })

  it('replaces a fully static template literal', () => {
    const out = protect('const a = `secret`;', ['secret'])
    expect(out).not.toContain('secret')
    expectParsable(out)
  })

  it('leaves an interpolated template literal alone', () => {
    const source = 'const a = `secret${x}`;'
    expect(protect(source, ['secret'])).toBe(source)
  })

  it('leaves a computed member access alone', () => {
    const source = `const v = obj['secret'];`
    expect(protect(source, ['secret'])).toBe(source)
  })

  it('leaves a non-computed object key alone', () => {
    const source = `const o = { 'secret': 1 };`
    expect(protect(source, ['secret'])).toBe(source)
  })

  it('leaves a require specifier alone', () => {
    const source = `const m = require('secret');`
    expect(protect(source, ['secret'])).toBe(source)
  })

  it('leaves import and export specifiers alone', () => {
    const source = `import a from 'secret';\nexport * from 'secret';\nconst b = import('secret');`
    expect(protect(source, ['secret'])).toBe(source)
  })

  it('leaves a directive alone', () => {
    const source = `"use strict";\nreport(1);`
    expect(protect(source, ['use strict'])).toBe(source)
  })

  it('replaces an object value while keeping the key', () => {
    const out = protect(`const o = { secret: 'secret' };`, ['secret'])
    expect(out).toContain('secret:')
    expect(out.match(/'secret'/g)).toBeNull()
    expectParsable(out)
  })
})

describe('transform plumbing', () => {
  it('returns null when nothing is enabled', () => {
    expect(transformBytecodeChunk(`const f = () => 1;`, 'chunk.js', {})).toBeNull()
  })

  it('returns null when there is nothing to change', () => {
    expect(
      transformBytecodeChunk(`const f = function () { return 1 };`, 'chunk.js', { transformArrowFunctions: true })
    ).toBeNull()
  })

  it('emits a source map only when asked', () => {
    const withMap = transformBytecodeChunk(`const f = () => 1;`, 'chunk.js', {
      transformArrowFunctions: true,
      sourcemap: true
    })
    expect(withMap?.map).toBeTruthy()

    const withoutMap = transformBytecodeChunk(`const f = () => 1;`, 'chunk.js', { transformArrowFunctions: true })
    expect(withoutMap?.map).toBeUndefined()
  })

  it('applies both transforms in one pass', () => {
    const out = transformBytecodeChunk(`const f = () => 'secret';`, 'chunk.js', {
      transformArrowFunctions: true,
      protectedStrings: new Set(['secret'])
    })
    expect(out?.code).toContain('function ()')
    expect(out?.code).toContain('String.fromCharCode')
    expect(out?.code).not.toContain(`'secret'`)
    expectParsable(out!.code)
  })

  it('throws with the chunk name on invalid input', () => {
    expect(() => transformBytecodeChunk(`const = ;`, 'broken.js', { transformArrowFunctions: true })).toThrow(
      /broken\.js/
    )
  })
})
