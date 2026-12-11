// The text of the /about page. Unlike the legal pages it is translated: typing both languages as
// AboutText makes a missing French entry fail the typecheck.
import type { Language } from './i18n/language';

type Item = { title: string; body: string };
type Step = { text: string; command?: string };

export type AboutText = {
  title: string;
  description: string;
  back: string;
  otherLanguage: string;
  headline: string;
  lead: string;
  whyTitle: string;
  why: Item[];
  ladderTitle: string;
  ladder: Item[];
  startTitle: string;
  prerequisites: string;
  steps: Step[];
  setupLink: string;
  moreTitle: string;
  guideLink: string;
  sourceLink: string;
  terms: string;
  privacy: string;
};

const en: AboutText = {
  title: 'What is Tarfa?',
  description:
    'Tarfa keeps your coding agents organized while many of them run at once: one list on your phone, tablet or computer, with the ones that need you on top.',
  back: '‹ Back to Tarfa',
  otherLanguage: 'Français',
  headline: 'Keep many coding agents organized',
  lead: 'Tarfa is an app for running Claude Code and Codex sessions in parallel on computers you own, and keeping up with all of them from your phone, tablet or computer.',
  whyTitle: 'Why Tarfa',
  why: [
    {
      title: 'Agents tell you when they need you',
      body: 'All your agents sit in one list. One that is waiting for you rises to the top; once you answer and it gets back to work, it drops to the bottom. No more checking each terminal in turn to find the one that has been waiting for an hour.',
    },
    {
      title: 'Built for many sessions across many projects',
      body: 'Filter the list by project, and park Claude Code work that waits on someone else or that you will pick up later. You always know what each session is about.',
    },
    {
      title: 'Your agents keep working when you leave',
      body: 'They run on a machine that stays on, at home or on a server, not on your laptop. Close the laptop, go shopping, go on holiday: an agent stops only when it needs you.',
    },
    {
      title: 'The same list everywhere',
      body: 'Phone, tablet or computer, in any modern browser. Every device sees the same workspaces, in the same order.',
    },
  ],
  ladderTitle: 'From simple to advanced',
  ladder: [
    {
      title: 'Start',
      body: 'Set Tarfa up on one machine that stays on. From your phone, open a new workspace in a project folder, tell the agent what to do, and put the phone away. Speak instead of typing: dictation turns your voice into the message.',
    },
    {
      title: 'Run many',
      body: 'Launch several agents on several projects. Answer whichever is on top, filter by project when you focus on one, park what can wait. Have Claude’s replies read aloud when you are away from the screen.',
    },
    {
      title: 'Go further',
      body: 'Connect several machines to the same list. Let one session act as an orchestrator that starts other workspaces, briefs them and follows their reports. Run an agent in an isolated box with its own copy of the project.',
    },
  ],
  startTitle: 'Get started',
  prerequisites:
    'You need a Linux or macOS machine that stays on, with tmux, mise and Claude Code or Codex installed, and a way for your phone to reach it: Tailscale, or a reverse proxy of your own. Dictation needs an ElevenLabs or OpenRouter key; read-aloud can use your device’s own voice.',
  steps: [
    { text: 'Install the agent on the machine', command: 'mise use -g node@24 npm:@tarfa/cli' },
    { text: 'Set it up and pair this device', command: 'tarfa setup --tailscale serve --pair' },
  ],
  setupLink: 'Step-by-step setup guide',
  moreTitle: 'Learn more',
  guideLink: 'Guide: what you can do with Tarfa',
  sourceLink: 'Source code (open source, MIT)',
  terms: 'Terms of use',
  privacy: 'Privacy notice',
};

const fr: AboutText = {
  title: 'Qu’est-ce que Tarfa ?',
  description:
    'Tarfa garde vos agents de code organisés quand beaucoup tournent en même temps : une seule liste sur votre téléphone, tablette ou ordinateur, avec en haut ceux qui ont besoin de vous.',
  back: '‹ Retour à Tarfa',
  otherLanguage: 'English',
  headline: 'Gardez de nombreux agents de code organisés',
  lead: 'Tarfa est une application pour faire tourner des sessions Claude Code et Codex en parallèle sur vos propres ordinateurs, et les suivre toutes depuis votre téléphone, votre tablette ou votre ordinateur.',
  whyTitle: 'Pourquoi Tarfa',
  why: [
    {
      title: 'Les agents vous préviennent quand ils ont besoin de vous',
      body: 'Tous vos agents sont dans une seule liste. Celui qui vous attend remonte en haut ; dès que vous lui répondez et qu’il se remet au travail, il redescend. Fini de passer d’un terminal à l’autre pour trouver celui qui attend depuis une heure.',
    },
    {
      title: 'Pensé pour de nombreuses sessions sur de nombreux projets',
      body: 'Filtrez la liste par projet, et mettez de côté le travail Claude Code qui attend quelqu’un d’autre ou que vous reprendrez plus tard. Vous savez toujours de quoi parle chaque session.',
    },
    {
      title: 'Vos agents continuent quand vous partez',
      body: 'Ils tournent sur une machine toujours allumée, chez vous ou sur un serveur, pas sur votre portable. Fermez le portable, allez faire les courses, partez en vacances : un agent ne s’arrête que quand il a besoin de vous.',
    },
    {
      title: 'La même liste partout',
      body: 'Téléphone, tablette ou ordinateur, dans n’importe quel navigateur récent. Chaque appareil voit les mêmes espaces de travail, dans le même ordre.',
    },
  ],
  ladderTitle: 'Du plus simple au plus avancé',
  ladder: [
    {
      title: 'Commencer',
      body: 'Installez Tarfa sur une machine toujours allumée. Depuis votre téléphone, ouvrez un nouvel espace de travail dans un dossier de projet, dites à l’agent quoi faire, et rangez le téléphone. Parlez au lieu de taper : la dictée transforme votre voix en message.',
    },
    {
      title: 'Passer à plusieurs',
      body: 'Lancez plusieurs agents sur plusieurs projets. Répondez à celui qui est en haut, filtrez par projet quand vous vous concentrez sur un seul, mettez de côté ce qui peut attendre. Faites-vous lire les réponses de Claude à voix haute quand vous êtes loin de l’écran.',
    },
    {
      title: 'Aller plus loin',
      body: 'Reliez plusieurs machines à la même liste. Laissez une session jouer l’orchestrateur : elle lance d’autres espaces de travail, leur donne leurs consignes et suit leurs comptes rendus. Faites tourner un agent dans une boîte isolée, avec sa propre copie du projet.',
    },
  ],
  startTitle: 'Démarrer',
  prerequisites:
    'Il vous faut une machine Linux ou macOS toujours allumée, avec tmux, mise et Claude Code ou Codex installés, et un moyen pour votre téléphone de l’atteindre : Tailscale, ou votre propre proxy inverse. La dictée demande une clé ElevenLabs ou OpenRouter ; la lecture à voix haute peut utiliser la voix de votre appareil.',
  steps: [
    { text: 'Installez l’agent sur la machine', command: 'mise use -g node@24 npm:@tarfa/cli' },
    { text: 'Configurez-le et associez cet appareil', command: 'tarfa setup --tailscale serve --pair' },
  ],
  setupLink: 'Guide d’installation pas à pas (en anglais)',
  moreTitle: 'En savoir plus',
  guideLink: 'Guide : ce que vous pouvez faire avec Tarfa (en anglais)',
  sourceLink: 'Code source (open source, MIT)',
  terms: 'Conditions d’utilisation (en anglais)',
  privacy: 'Politique de confidentialité (en anglais)',
};

export const ABOUT_TEXT: Record<Language, AboutText> = { en, fr };
