import { isDesktop } from '@/platform/runtime';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';

import zh from './locales/zh.json';
import en from './locales/en.json';

const resources = {
  zh: { translation: zh },
  en: { translation: en },
};

if (isDesktop()) i18n.use(LanguageDetector);

i18n
  .use(initReactI18next)
  .init({
    resources,
    lng: isDesktop() ? undefined : 'zh',
    fallbackLng: 'zh',
    interpolation: {
      escapeValue: false,
    },
    detection: {
      lookupLocalStorage: 'i18nextLng',
      order: ['localStorage', 'navigator'],
      caches: ['localStorage'],
    },
  });

export default i18n;
