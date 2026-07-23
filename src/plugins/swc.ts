import type { Plugin, UserConfig, FilterPattern } from 'vite'

export type SwcOptions = {
  include?: FilterPattern
  exclude?: FilterPattern
  /**
   * @deprecated no longer used, see {@link swcPlugin}.
   */
  transformOptions?: Record<string, unknown>
}

/**
 * Enable emitting type metadata for decorators.
 *
 * @deprecated Vite 8 transforms with Oxc, which supports legacy decorators and
 * `emitDecoratorMetadata` natively. Enable `experimentalDecorators` and
 * `emitDecoratorMetadata` in your `tsconfig.json` instead — Oxc picks them up
 * automatically and no plugin is needed.
 *
 * This plugin now only sets the equivalent `oxc` options, so that projects
 * without those `tsconfig.json` fields keep working. `@swc/core` is no longer
 * used, and `include`/`exclude` are forwarded to `oxc`.
 */
export function swcPlugin(options: SwcOptions = {}): Plugin {
  return {
    name: 'vite:swc',
    config(): UserConfig {
      return {
        oxc: {
          include: options.include ?? undefined,
          exclude: options.exclude ?? undefined,
          decorator: {
            legacy: true,
            emitDecoratorMetadata: true
          }
        }
      }
    }
  }
}
