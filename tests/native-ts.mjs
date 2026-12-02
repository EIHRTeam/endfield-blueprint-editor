// Node 22.18+/24: resolve the project's extensionless imports before native type stripping.
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';

export function registerNativeTs() {
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && context.parentURL) {
        for (const suffix of ['.ts', '/index.ts']) {
          const url = new URL(specifier + suffix, context.parentURL);
          if (existsSync(url)) return nextResolve(url.href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });
}
