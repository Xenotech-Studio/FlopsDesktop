export { default as FloatBallShell } from "./FloatBallShell.jsx";
export { default as FloatBallOrbVisual } from "../../../deskpet-packs/orb/FloatBallOrbVisual.jsx";
import FloatBallOrbVisual from "../../../deskpet-packs/orb/FloatBallOrbVisual.jsx";
import FloatBallCatMaidVisual from "../../../deskpet-packs/cat-maid/FloatBallCatMaidVisual.jsx";
import orbMeta from "../../../deskpet-packs/orb/pack.meta.json";
import catMaidMeta from "../../../deskpet-packs/cat-maid/pack.meta.json";

export const DESK_PET_VISUALS = [
  { id: orbMeta.id, label: orbMeta.label, Component: FloatBallOrbVisual },
  { id: catMaidMeta.id, label: catMaidMeta.label, Component: FloatBallCatMaidVisual },
];

export function getDeskPetVisualOptions() {
  return DESK_PET_VISUALS.map(({ id, label }) => ({ id, label }));
}

export function getDeskPetVisualComponent(styleId) {
  const hit = DESK_PET_VISUALS.find((v) => v.id === styleId);
  return hit ? hit.Component : FloatBallOrbVisual;
}

export {
  FLOAT_BALL_PHYSICS_DEFAULT,
  mergeFloatBallPhysics,
  createInitialFloatBallInteraction,
  recomputeDerivedInteractionFields,
} from "./floatBallInteractionState.js";
