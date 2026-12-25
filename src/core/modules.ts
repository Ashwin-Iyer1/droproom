import type { ModuleFactory } from './types';

/** order matters: things that ADD light come before things that only receive it */
export const MODULE_ORDER = ['ledwall', 'lights', 'fx', 'venue', 'booth', 'crowd'] as const;
export type VisualModuleName = (typeof MODULE_ORDER)[number];

/** import.meta.glob only returns files that exist, so a missing module is simply skipped */
const found = import.meta.glob<{ default: ModuleFactory }>([
  '../ledwall/index.ts', '../lights/index.ts', '../fx/index.ts', '../venue/index.ts', '../booth/index.ts', '../crowd/index.ts',
]);

export async function loadFactories(names: readonly string[] = MODULE_ORDER): Promise<Array<{ name: string; factory: ModuleFactory }>> {
  const out: Array<{ name: string; factory: ModuleFactory }> = [];
  for (const name of MODULE_ORDER) {
    if (!names.includes(name)) continue;
    const load = found[`../${name}/index.ts`];
    if (!load) { console.warn(`[stage] module "${name}" does not exist yet`); continue; }
    try {
      out.push({ name, factory: (await load()).default });
    } catch (error) {
      console.error(`[stage] module "${name}" could not be imported`, error);
    }
  }
  return out;
}
