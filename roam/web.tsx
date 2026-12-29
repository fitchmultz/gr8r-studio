import { defineFacet, Translations } from '@earendil-works/pi-roam/v1';
import { TaskAltIcon, thingPage } from '@earendil-works/pi-roam/v1/web';
import { toolCard } from '@earendil-works/pi-roam/v1/web/transcript';
import { gr8rToolCard } from './gr8r-card.tsx';
import { messages, settingsMessages } from './messages.ts';
import { Gr8rSettingsMake, Gr8rSettingsPage } from './settings-ui.tsx';
import { Gr8rSettingsKind, settingsRead } from './settings.ts';

export default defineFacet((_host, self) => {
  self.contribute(Translations, [...messages.translations, ...settingsMessages.translations]);
  thingPage(self, Gr8rSettingsKind, {
    title: settingsMessages.message('title'),
    icon: TaskAltIcon,
    views: [],
    configuration: true,
    hiddenLine: settingsMessages.message('hidden'),
    make: { component: Gr8rSettingsMake },
    settings: { component: Gr8rSettingsPage, read: settingsRead },
  });
  toolCard(self, 'gr8r', gr8rToolCard);
});
