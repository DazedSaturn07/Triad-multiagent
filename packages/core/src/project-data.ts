import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Resolves app-managed data without following links inside the project. */
export function projectDataPath(projectRoot: string, ...segments: string[]): string {
  const root = realpathSync.native(projectRoot);
  const data = join(root, '.triad');
  const target = resolve(data, ...segments);
  const withinData = relative(data, target);
  if (isAbsolute(withinData) || withinData === '..' || withinData.startsWith('..' + sep)) {
    throw new Error('Triad data must stay inside the project’s .triad directory.');
  }
  let current = root;
  for (const segment of relative(root, target).split(sep)) {
    current = join(current, segment);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Triad data cannot use a symbolic link or junction.');
    }
  }
  return target;
}
