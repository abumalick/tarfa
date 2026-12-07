import type { Messages } from '../en';

export const errors: Messages['errors'] = {
  media: {
    forbidden: 'Impossible de charger ce fichier : l’agent n’a pas le droit de le lire.',
    'not-found': 'Impossible de charger ce fichier : il est introuvable.',
    error: 'Impossible de charger ce fichier : l’agent n’a pas pu le lire.',
  },
  mediaFailed: 'Impossible de charger ce fichier.',
  fileTooLarge: (maxMb) => `Fichier trop volumineux pour être joint (${maxMb} Mo max)`,
  agent: {
    'park-boxed': 'Un espace en boîte continue de tourner dans sa boîte : fermez-le au lieu de le mettre en veille.',
    'boxes-unavailable': 'Les boîtes de cette machine sont injoignables : sa VM de boîtes tourne-t-elle ?',
    'boxes-need-title-lock': 'Les espaces en boîte demandent tmux 3.5 ou plus récent sur cette machine.',
    'not-restorable': 'Mise en veille impossible pour l’instant : Tarfa n’a pas encore vu de session Claude pour cet espace. Envoyez-lui d’abord un message, puis mettez-le en veille.',
    'box-missing': 'Cet espace en veille ne nomme aucune boîte à rouvrir.',
  },
};
