import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';

/**
 * Loads a module of the web app (apps/web/src) for a test here: the web app has no test runner of its own, and jest does
 * not transform files outside this service. Its relative imports are compiled the same way; packages are the real ones.
 * For modules of plain functions only: nothing that needs a browser or React.
 */
export const WEB_SRC = join(__dirname, '..', '..', '..', 'apps', 'web', 'src');

export function loadWeb<T>(file: string, loaded: Map<string, { exports: unknown }> = new Map()): T {
  const path = resolve(WEB_SRC, file);
  const known = loaded.get(path);
  if (known) return known.exports as T;
  const { outputText } = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const mod: { exports: unknown } = { exports: {} };
  loaded.set(path, mod);
  const requireFrom = (name: string) => {
    if (!name.startsWith('.')) return require(name);
    const target = resolve(dirname(path), name);
    return loadWeb(existsSync(`${target}.ts`) ? `${target}.ts` : target, loaded);
  };
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, requireFrom);
  return mod.exports as T;
}

export type Locale = 'en' | 'fr' | 'zh' | 'uk' | 'ru';
export const LOCALES: Locale[] = ['en', 'fr', 'zh', 'uk', 'ru'];
export const localeOf = (l: Locale): Record<string, unknown> => JSON.parse(readFileSync(join(WEB_SRC, 'locales', `${l}.json`), 'utf8'));

/** The app's `t`, enough of it: a dotted key and {{values}}. A key that is not there is returned as is, as i18next does. */
export function translator(l: Locale): (key: string, opts?: Record<string, unknown>) => string {
  const all = localeOf(l);
  return (key, opts = {}) => {
    const v = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], all);
    if (typeof v !== 'string') return key;
    return v.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(opts[k] ?? ''));
  };
}
