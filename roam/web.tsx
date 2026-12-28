import { defineFacet, Translations } from '@earendil-works/pi-roam/v1';
import { toolCard } from '@earendil-works/pi-roam/v1/web/transcript';
import { gr8rToolCard } from './gr8r-card.tsx';
import { messages } from './messages.ts';

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  toolCard(self, 'gr8r', gr8rToolCard);
});
