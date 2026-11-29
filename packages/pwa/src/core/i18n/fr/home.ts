import type { Messages } from '../en';

const plural = (n: number, one: string, many: string) => (n <= 1 ? one : many);

export const home: Messages['home'] = {
  spotlight: (project) => `Mettre en avant ${project}`,
  spotlightGroup: 'Mettre des projets en avant',
  spotlightClear: 'Effacer',
  spotlightClearLabel: 'Effacer la mise en avant',
  agentAddress: 'Adresse par laquelle les autres sessions Claude écrivent à celle-ci',
  copiedId: (id: string) => `${id} copié`,
  tapToCopyId: (id: string) => `Touchez pour copier ${id}`,
  urgent: 'Urgent',
  timeInStatus: 'Temps passé dans ce statut',
  forAge: (age) => `depuis ${age}`,
  testBuild: 'Version de test servie',
  new: 'Nouveau',
  settings: 'Réglages',
  sharedPreview: 'Aperçu partagé',
  sharedReady: '1 fichier prêt — ouvrez une session pour le joindre',
  noMachines: 'Aucune machine pour l’instant',
  noMachinesSub: 'Connectez une machine qui exécute l’agent Tarfa pour commencer.',
  addMachine: '⚙ Ajouter une machine',
  connecting: 'Connexion à vos machines…',
  reconnecting: 'Reconnexion…',
  cantConnect: 'Connexion impossible',
  cantReach: 'Vos machines sont injoignables',
  cantReachSub:
    'Vérifiez que ce téléphone est en ligne et que l’agent de chaque machine tourne, puis reconnectez.',
  localNetworkHint:
    'Si Chrome a demandé à trouver des appareils sur votre réseau local, autorisez-le : Paramètres du site → Accès au réseau local.',
  reconnect: 'Reconnecter',
  noWorkspaces: 'Aucun espace de travail pour l’instant',
  noWorkspacesSub: 'Lancez une session Claude sur l’une de vos machines.',
  createFirst: '＋ Créer votre premier espace de travail',
  hiddenByFilter: (n) => `${n} ${plural(n, 'session masquée', 'sessions masquées')} par votre filtre.`,
  showAll: 'Tout afficher',
  workspaceCount: (shown, total) =>
    `${shown} ${plural(shown, 'affiché', 'affichés')} sur ${total} ${plural(total, 'espace de travail', 'espaces de travail')}`,
  toggleChildren: (expanded, n) =>
    `${expanded ? 'Masquer' : 'Afficher'} ${n} ${plural(n, 'espace de travail enfant', 'espaces de travail enfants')}`,
  parked: (n) => `En veille · ${n}`,
  stageSection: (name, n) => `${name} · ${n}`,
  noStage: 'Sans étape',
  browserSessions: 'Sessions de navigateur',
  projectSection: (project, n) => `${project}, ${n} ${plural(n, 'espace de travail', 'espaces de travail')}`,
  filter: {
    projects: (n) => `${n} projets`,
    all: 'Tous les projets',
    only: (subject) => `Seulement ${subject}`,
    hiding: (subject) => `Masqués : ${subject}`,
    modes: { only: 'Seulement', hide: 'Masquer' },
    label: 'Filtrer par projet',
    close: 'Fermer le filtre de projets',
    group: 'Projets',
    mode: 'Mode de filtre',
    clear: 'Effacer le filtre de projets',
  },
};
