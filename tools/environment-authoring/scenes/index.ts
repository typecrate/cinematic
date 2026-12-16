/**
 * Scene registry for the T38 environment pipeline.
 *
 * The build CLI accepts `--scene <id>` or `--all`; this list is the single
 * authority for which recipes exist.
 */

import type { SceneRecipe } from '../lib/scene';
import { forestScene } from './forest';
import { landscapeScene } from './landscape';
import { shoreScene } from './shore';

export const scenes: SceneRecipe[] = [shoreScene, forestScene, landscapeScene];

export function sceneById(id: string): SceneRecipe {
    const scene = scenes.find((candidate) => candidate.id === id);
    if (scene === undefined) throw new Error(`unknown scene ${id}; known: ${scenes.map((candidate) => candidate.id).join(', ')}`);
    return scene;
}

export { forestScene, landscapeScene, shoreScene };
