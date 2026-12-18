import type { Messages } from '../en';

export const call: Messages['call'] = {
  start: 'Appeler Claude',
  region: 'Appel vocal avec Claude',
  connecting: 'Appel de Claude…',
  on: (clock) => `En appel, ${clock}`,
  mute: 'Couper le micro',
  unmute: 'Réactiver le micro',
  muted: 'Micro coupé',
  speaker: 'Haut-parleur',
  hangUp: 'Raccrocher',
  noAnswer: 'La machine n’a pas répondu à l’appel',
  dropped: 'Appel terminé : la connexion a été perdue',
};
