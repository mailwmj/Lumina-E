export { supportsCommand } from '@/platform/support';

export const isDesktop = () => import.meta.env.MODE !== 'web';
export const preferenceKey = (name: string) => isDesktop() ? name : 'studio:' + name;
